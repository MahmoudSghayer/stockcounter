import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { formatILS, isPlausibleScan, isValidGtin } from '@stockcounter/shared';
import type { Locale, ReferenceHit, ScanMethod } from '@stockcounter/shared';
import { isApiError } from '../../api/client';
import { useErrorMessage } from '../../api/useErrorMessage';
import { Button } from '../../components/ui/Button';
import { Icon } from '../../components/ui/Icon';
import { cn } from '../../components/ui/cn';
import { CameraErrorPanel } from '../scanner/CameraErrorPanel';
import type { DetectedCode } from '../scanner/detector';
import { beep, unlockAudio, vibrate } from '../scanner/feedback';
import { canUseLiveCamera } from '../scanner/platform';
import { ScanField } from '../scanner/ScanField';
import type { ScanSource } from '../scanner/ScanField';
import { ScanGate } from '../scanner/scanGate';
import { useCamera } from '../scanner/useCamera';
import { useScanLoop } from '../scanner/useScanLoop';
import { catalogApi, useRefreshCatalog } from './api';
import { NewProductSheet } from './NewProductSheet';

interface UnknownState {
  barcode: string;
  method: ScanMethod;
  suggestions: ReferenceHit[];
}

type Message = { tone: 'ok' | 'known' | 'error'; text: string; detail?: string };

/**
 * Catalog scan mode: the scanner engine (live camera, Bluetooth/USB gun, typing) WITHOUT a count. Nothing here changes a
 * quantity. A barcode the catalog (or a count of the past, or the team's learned products) already knows gets a quick green
 * "already in the catalog" and the next scan is ready at once; an unknown one opens the quick-entry form, and saving it
 * goes straight back to scanning.
 */
export function CatalogScan({ paused = false }: { paused?: boolean }) {
  const { t, i18n } = useTranslation('catalog');
  const locale: Locale = i18n.resolvedLanguage === 'en' ? 'en' : 'he';
  const errorMessage = useErrorMessage();
  const refresh = useRefreshCatalog();

  const videoRef = useRef<HTMLVideoElement>(null);
  const [gate] = useState(() => new ScanGate());
  const busy = useRef(false);
  const lastCode = useRef<string | null>(null);

  const live = canUseLiveCamera({ isSecureContext: window.isSecureContext, hasGetUserMedia: typeof navigator.mediaDevices?.getUserMedia === 'function' });
  const camera = useCamera(videoRef, live);
  const [working, setWorking] = useState(false);
  const [unknown, setUnknown] = useState<UnknownState | null>(null);
  const [flash, setFlash] = useState(false);
  const [message, setMessage] = useState<Message | null>(null);

  // A success message is short: it clears itself and the scanner is simply ready for the next label.
  useEffect(() => {
    if (message === null || message.tone === 'error') return undefined;
    const timer = window.setTimeout(() => setMessage(null), 3500);
    return () => window.clearTimeout(timer);
  }, [message]);

  const resolveScan = useCallback(
    async (barcode: string, method: ScanMethod): Promise<void> => {
      busy.current = true;
      setWorking(true);
      setMessage(null);
      try {
        const result = await catalogApi.lookup(barcode);
        lastCode.current = barcode;
        if (result.status === 'KNOWN') {
          const detail = [result.unitLabel, result.priceAgorot === null ? null : formatILS(result.priceAgorot, locale)].filter(Boolean).join(' · ');
          setMessage({ tone: 'known', text: t('scan.known', { name: result.name }), ...(detail ? { detail } : {}) });
        } else {
          setUnknown({ barcode: result.barcode, method, suggestions: result.suggestions });
        }
      } catch (err) {
        gate.forget(barcode); // let the person try the same label again at once
        beep('error');
        setMessage({ tone: 'error', text: isApiError(err) && err.code !== 'UNKNOWN' ? errorMessage(err) : t('scan.failed') });
      } finally {
        busy.current = false;
        setWorking(false);
      }
    },
    [errorMessage, gate, locale, t],
  );

  const readFeedback = useCallback((): void => {
    beep('ok');
    vibrate(60);
    setFlash(true);
    window.setTimeout(() => setFlash(false), 320);
  }, []);

  const onCodes = useCallback(
    (codes: DetectedCode[]): void => {
      if (busy.current) return;
      for (const code of codes) {
        // A read EAN/UPC with a wrong check digit is a misread: ignore it and keep looking.
        if (!isPlausibleScan(code.format, code.text, isValidGtin)) continue;
        if (!gate.accept(code.text)) continue;
        busy.current = true; // synchronous: the next frame must not start a second request
        readFeedback();
        void resolveScan(code.text, 'CAMERA');
        return;
      }
    },
    [gate, readFeedback, resolveScan],
  );

  useScanLoop(videoRef, live && camera.status === 'ready' && !working && unknown === null && !paused, onCodes);

  const closeSheet = (): void => {
    // The camera usually still looks at the same label: give it a fresh cooldown so it is not re-read at once.
    if (lastCode.current) gate.touch(lastCode.current);
    setUnknown(null);
  };

  const onFieldScan = (barcode: string, source: ScanSource): void => {
    if (busy.current) return;
    if (source === 'scanner') readFeedback();
    void resolveScan(barcode, 'MANUAL');
  };

  const onSaved = (name: string): void => {
    refresh();
    closeSheet();
    setMessage({ tone: 'ok', text: t('scan.added', { name }) });
  };

  const status = camera.status === 'starting' ? t('scan.cameraStarting') : working ? t('scan.looking') : camera.status === 'ready' ? t('scan.hint') : '';

  return (
    <div className="space-y-3" onPointerDown={unlockAudio} data-testid="catalog-scan">
      {live ? (
        camera.status === 'error' && camera.error ? (
          <CameraErrorPanel kind={camera.error} onRetry={camera.start} />
        ) : (
          <div className="relative w-full overflow-hidden rounded-3xl bg-black shadow-lg" style={{ height: 'min(52dvh, 28rem)' }}>
            <video ref={videoRef} className="absolute inset-0 size-full object-cover" playsInline muted autoPlay aria-label={t('scan.viewfinder')} data-testid="catalog-video" />
            <div className="pointer-events-none absolute inset-x-[8%] top-1/2 h-[38%] -translate-y-1/2 rounded-2xl border-2 border-white/80 shadow-[0_0_0_9999px_rgba(0,0,0,0.35)]">
              <div className="absolute inset-x-3 top-1/2 h-0.5 -translate-y-1/2 bg-red-500/80 motion-safe:animate-pulse" />
            </div>
            <div aria-hidden="true" className={cn('pointer-events-none absolute inset-0 bg-emerald-400/60 transition-opacity duration-300', flash ? 'opacity-100' : 'opacity-0')} />
            {status ? (
              <p role="status" className="absolute inset-x-0 bottom-3 mx-auto w-fit max-w-[90%] rounded-full bg-black/60 px-4 py-1.5 text-center text-sm font-medium text-white">
                {status}
              </p>
            ) : null}
            {camera.status === 'idle' ? (
              <div className="absolute inset-0 flex items-center justify-center bg-black/60">
                <Button size="lg" onClick={camera.start}>
                  <Icon name="camera" />
                  {t('scan.startCamera')}
                </Button>
              </div>
            ) : null}
          </div>
        )
      ) : (
        <p className="rounded-2xl bg-slate-100 p-4 text-sm text-slate-700 dark:bg-slate-800 dark:text-slate-200" data-testid="catalog-no-camera">
          {t('scan.noCamera')}{' '}
          <Link to="/help/https" className="font-semibold text-indigo-700 underline dark:text-indigo-300">
            {t('scan.noCameraHelp')}
          </Link>
        </p>
      )}

      {message ? (
        <div
          role={message.tone === 'error' ? 'alert' : 'status'}
          data-testid="catalog-flash"
          data-tone={message.tone}
          className={cn(
            'rounded-2xl p-3 text-sm font-semibold',
            message.tone === 'error'
              ? 'bg-red-50 text-red-700 dark:bg-red-950/60 dark:text-red-300'
              : 'flex items-center justify-center gap-3 bg-emerald-600 py-5 text-center text-xl font-extrabold text-white shadow-lg',
          )}
        >
          {message.tone === 'error' ? null : <Icon name="check" className="size-8 shrink-0" />}
          <div>
            <p>{message.text}</p>
            {message.detail ? <p className="text-base font-semibold opacity-90">{message.detail}</p> : null}
          </div>
        </div>
      ) : null}

      {live && (camera.torchSupported || camera.devices.length > 1) ? (
        <div className="flex gap-3">
          {camera.torchSupported ? (
            <Button size="lg" variant={camera.torchOn ? 'primary' : 'secondary'} className="flex-1" onClick={camera.toggleTorch} aria-pressed={camera.torchOn}>
              <Icon name="flashlight" />
              <span className="sr-only">{camera.torchOn ? t('scan.torchOn') : t('scan.torchOff')}</span>
            </Button>
          ) : null}
          {camera.devices.length > 1 ? (
            <Button size="lg" variant="secondary" className="flex-1" onClick={camera.switchCamera}>
              <Icon name="switchCamera" />
              <span className="sr-only">{t('scan.switchCamera')}</span>
            </Button>
          ) : null}
        </div>
      ) : null}

      {/* The scanner-gun field: always focused, a Bluetooth/USB scanner types into it; typing a barcode works too. */}
      <ScanField onScan={onFieldScan} holdFocus={unknown !== null || paused} focusSignal={message} />

      {unknown ? (
        <NewProductSheet
          barcode={unknown.barcode}
          method={unknown.method}
          context="catalog"
          suggestions={{ reference: unknown.suggestions }}
          onClose={closeSheet}
          onSaved={({ item }) => onSaved(item.name)}
        />
      ) : null}
    </div>
  );
}
