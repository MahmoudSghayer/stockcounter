import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { isPlausibleScan, isValidGtin, splitWorkerCounts } from '@stockcounter/shared';
import type { NameSuggestion, NegativeQuantityDetails, ProductDto, ScanFormat, ScanMethod, ScanUnknownResponse, WorkerCountDto } from '@stockcounter/shared';
import { isApiError } from '../../api/client';
import { newClientOpId } from '../../api/deviceId';
import { qk } from '../../api/queryKeys';
import { useActiveSession } from '../../api/sessions';
import { useErrorMessage } from '../../api/useErrorMessage';
import { QuantityActionSheet } from '../../components/QuantityActionSheet';
import type { QueuedQuantityResult } from '../../components/QuantityActionSheet';
import { productsApi } from '../../api/products';
import type { QuantityRequest } from '../../api/products';
import { Spinner } from '../../components/Spinner';
import { Button } from '../../components/ui/Button';
import { Icon } from '../../components/ui/Icon';
import { cn } from '../../components/ui/cn';
import { oppositeBody } from '../../offline/engine';
import { useOfflineEngine, useOfflineState } from '../../offline/OfflineProvider';
import { ManualAddSheet } from '../catalog/ManualAddSheet';
import { scanApi } from './api';
import { AndroidFlagCard } from './AndroidFlagCard';
import { CameraErrorPanel } from './CameraErrorPanel';
import type { DetectedCode } from './detector';
import { beep, unlockAudio, vibrate } from './feedback';
import { NameSearchSheet } from './NameSearchSheet';
import { OfflineUnknownSheet } from './OfflineUnknownSheet';
import { ScanField } from './ScanField';
import type { ScanSource } from './ScanField';
import { canUseLiveCamera, isAndroidChrome } from './platform';
import { ScanGate } from './scanGate';
import { UnknownProductSheet } from './UnknownProductSheet';
import { useCamera } from './useCamera';
import { httpsUrl, useHttpsPort } from './useHttpsInfo';
import { useScanLoop } from './useScanLoop';

interface FoundState {
  product: ProductDto;
  barcode: string;
  method: ScanMethod;
  /** Every worker's own count of the product (the double-count note); undefined = not known, no note. */
  workerCounts?: readonly WorkerCountDto[];
  /** The scan was made offline (resolved from the phone's copy): it is logged on the server together with its count. */
  offlineScan?: { clientOpId: string; barcode: string; method: ScanMethod; format?: ScanFormat; countedAt: string };
}

/** How long the "Undo" button stays on the success banner (it also goes at the next scan or action). */
export const UNDO_WINDOW_MS = 10_000;
/** The success banner without an Undo button clears itself after this long. */
const BANNER_MS = 3500;

/** What the banner needs to take the worker's last count back (an ADD / REMOVE from the quantity panel; never SET / CORRECT). */
interface UndoInfo {
  /** The body that was sent: its `clientOpId` is what the undo points at, its units are what the opposite count repeats. */
  body: QuantityRequest;
  /** The product after the count (its barcodes give the units of a pack). */
  product: ProductDto;
  /** The barcode that was scanned or typed. */
  barcode: string;
  /** Signed units of the count: the undo takes them back. */
  qtyDelta: number;
}

interface Banner {
  tone: 'ok' | 'error';
  text: string;
  undo?: UndoInfo;
}

/** A catalog item or an earlier product picked in the search: the shared new-product form opens with these values. */
interface Prefill {
  initial: { barcode?: string; name: string; unitLabel: string | null; priceAgorot: number | null };
  notice: ReactNode;
}

/**
 * The scanner: a barcode scanner, not a camera app. The phone's own camera app is never opened.
 *  - LIVE: where the page is a secure context (https, localhost, or an origin Android Chrome was told to trust) a large
 *    rear-camera preview reads continuously. Reading PAUSES while a sheet is open or a request runs; the same code is
 *    ignored for 2.5 s.
 *  - PLAIN HTTP: browsers refuse a live camera there. The page says so ("Live scanning needs the secure address; ask your
 *    admin"), keeps the Android Chrome set-up card, and offers manual barcode entry.
 * A read gives feedback at once (beep, vibration, green flash), asks the server, then opens the quantity sheet (known
 * product) or the unknown-product flow. Manual entry is always there.
 */
export default function ScannerPage() {
  const { t } = useTranslation('scanner');
  const { t: tCatalog } = useTranslation('catalog');
  const errorMessage = useErrorMessage();
  const queryClient = useQueryClient();
  const { data: session, isPending: sessionPending } = useActiveSession();
  const engine = useOfflineEngine();
  const offlineState = useOfflineState();
  const offline = offlineState !== null && !offlineState.online;

  const videoRef = useRef<HTMLVideoElement>(null);
  const [gate] = useState(() => new ScanGate());
  const busy = useRef(false);
  const lastCode = useRef<string | null>(null);

  const live = canUseLiveCamera({ isSecureContext: window.isSecureContext, hasGetUserMedia: typeof navigator.mediaDevices?.getUserMedia === 'function' });
  const camera = useCamera(videoRef, Boolean(session) && live);
  // Plain http: where is the secure address? (the server says so on /api/health; null = no HTTPS configured)
  const httpsPort = useHttpsPort(!live);
  const [working, setWorking] = useState(false);
  const [found, setFound] = useState<FoundState | null>(null);
  const [unknown, setUnknown] = useState<{ scan: ScanUnknownResponse; method: ScanMethod } | null>(null);
  // An unknown barcode scanned with no connection: saved with a count for identifying later.
  const [offlineUnknown, setOfflineUnknown] = useState<{ barcode: string; method: ScanMethod; format?: ScanFormat } | null>(null);
  // The "+" button: add a product by hand (no barcode needed); it goes into this count AND the shop's catalog.
  const [manualOpen, setManualOpen] = useState(false);
  // The 🔍 button: find a product by name; picking one that is not in the count opens the shared form (manualOpen) prefilled.
  const [searchOpen, setSearchOpen] = useState(false);
  const [prefill, setPrefill] = useState<Prefill | null>(null);
  const [flash, setFlash] = useState(false);
  const [message, setMessage] = useState<Banner | null>(null);
  const [undoBusy, setUndoBusy] = useState(false);
  /** The ADD/REMOVE body the quantity panel sent last (null after a SET / CORRECT): what "Undo" points at. */
  const lastCountBody = useRef<QuantityRequest | null>(null);

  const sheetOpen = found !== null || unknown !== null || offlineUnknown !== null || manualOpen || searchOpen;

  // The success flash ("+1 · Beer · total 13") is short: it clears itself, and the scanner is simply ready for the next label.
  // With an Undo button it stays longer (10 s). The next scan or action clears it at once (`resolveScan`, the search and "+" buttons).
  useEffect(() => {
    if (message?.tone !== 'ok') return undefined;
    const timer = window.setTimeout(() => setMessage(null), message.undo ? UNDO_WINDOW_MS : BANNER_MS);
    return () => window.clearTimeout(timer);
  }, [message]);

  /** No connection: the barcode is looked up in the phone's own copy of the active session. Unknown ones are still counted. */
  const resolveOffline = useCallback(
    (barcode: string, method: ScanMethod, format?: ScanFormat): void => {
      if (!engine) return;
      const hit = engine.lookup(barcode);
      if (hit) {
        lastCode.current = barcode;
        setFound({
          product: hit.product,
          barcode: hit.matchedBarcode,
          method,
          workerCounts: engine.workerCountsOf(hit.product.id),
          offlineScan: { clientOpId: newClientOpId(), barcode, method, ...(format ? { format } : {}), countedAt: new Date().toISOString() },
        });
      } else if (!engine.hasCache()) {
        gate.forget(barcode);
        beep('error');
        setMessage({ tone: 'error', text: t('offline.noCopy') });
      } else {
        lastCode.current = barcode;
        setOfflineUnknown({ barcode, method, ...(format ? { format } : {}) });
      }
    },
    [engine, gate, t],
  );

  const resolveScan = useCallback(
    async (barcode: string, method: ScanMethod, format?: ScanFormat): Promise<void> => {
      busy.current = true;
      setWorking(true);
      setMessage(null);
      if (engine && !engine.getSnapshot().online) {
        resolveOffline(barcode, method, format);
        busy.current = false;
        setWorking(false);
        return;
      }
      try {
        const result = await scanApi.scan({ clientOpId: newClientOpId(), barcode, method, ...(format ? { format } : {}) });
        lastCode.current = barcode;
        if (result.status === 'FOUND') {
          setFound({ product: result.product, barcode: result.matchedBarcode, method, ...(result.workerCounts ? { workerCounts: result.workerCounts } : {}) });
        }
        else setUnknown({ scan: result, method });
      } catch (err) {
        if (engine && isApiError(err, 'NETWORK')) {
          // The connection is gone (the request failed): carry on from the phone's copy instead of failing the scan.
          resolveOffline(barcode, method, format);
          return;
        }
        gate.forget(barcode); // let the person try the same label again at once
        beep('error');
        if (isApiError(err, 'SESSION_NOT_ACTIVE')) {
          setMessage({ tone: 'error', text: t('scan.noSession') });
          void queryClient.invalidateQueries({ queryKey: qk.sessions.active });
        } else {
          setMessage({ tone: 'error', text: isApiError(err) && err.code !== 'UNKNOWN' ? errorMessage(err) : t('scan.failed') });
        }
      } finally {
        busy.current = false;
        setWorking(false);
      }
    },
    [engine, errorMessage, gate, queryClient, resolveOffline, t],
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
        void resolveScan(code.text, 'CAMERA', code.format);
        return;
      }
    },
    [gate, readFeedback, resolveScan],
  );

  useScanLoop(videoRef, live && camera.status === 'ready' && !working && !sheetOpen, onCodes);


  /**
   * UNDO: take the worker's last ADD / REMOVE back. Still waiting on the phone (never sent): it is removed from the queue. Sent:
   * the exact opposite count (new `clientOpId`, `undoOf` = the first one) goes through the same path as any count. If somebody
   * else changed the quantity so that the reversal would go below zero, the server refuses and nothing changes.
   */
  const undoLast = async (info: UndoInfo): Promise<void> => {
    setUndoBusy(true);
    const name = info.product.name;
    const restored = info.product.quantity - info.qtyDelta; // the total again, if nobody else changed it meanwhile
    try {
      let text: string;
      if (engine) {
        const outcome = await engine.undoQuantity(info.product, info.body, { barcode: info.barcode });
        if (outcome.kind === 'reversed' && !outcome.result.queued) text = t('scan.undone', { name, count: outcome.result.response.product.quantity });
        else if (outcome.kind === 'reversed') text = t('scan.undonePending', { name, count: restored });
        else text = t('scan.undone', { name, count: restored });
      } else {
        const response = await productsApi.applyQuantity(info.product.id, oppositeBody(info.body, new Date()));
        text = t('scan.undone', { name, count: response.product.quantity });
      }
      setMessage({ tone: 'ok', text });
    } catch (err) {
      if (isApiError(err, 'NEGATIVE_QUANTITY')) {
        const current = (err.details as NegativeQuantityDetails | undefined)?.current;
        setMessage({ tone: 'error', text: t('scan.undoNegative', { name, count: current?.quantity ?? info.product.quantity }) });
      } else {
        setMessage({ tone: 'error', text: t('scan.undoFailed') });
      }
    } finally {
      setUndoBusy(false);
    }
  };

  // --- search by name -------------------------------------------------------------------------------------------------
  // A new identity whenever the phone's copy or queue changes (`offlineState`), so an open search shows the fresh totals.
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `offlineState` is not read inside: it is the change signal
  const searchActive = useCallback((text: string): ProductDto[] => (engine ? engine.searchActive(text) : []), [engine, offlineState]);
  const findInCount = useCallback((barcode: string): ProductDto | null => engine?.lookup(barcode)?.product ?? null, [engine]);
  const pendingOf = (productId: string): number => offlineState?.pendingByProduct[productId] ?? 0;

  const openSearch = (): void => {
    setMessage(null);
    setSearchOpen(true);
  };

  /** A product that is already in the count: the quantity panel opens, as after a scan. */
  const pickCounted = (product: ProductDto): void => {
    setSearchOpen(false);
    lastCode.current = null;
    setFound({ product, barcode: product.primaryBarcode, method: 'MANUAL', ...(engine ? { workerCounts: engine.workerCountsOf(product.id) } : {}) });
  };

  /** A product that is only in the catalog or an earlier count: the shared new-product form opens with its values, to be confirmed. */
  const pickOther = (suggestion: NameSuggestion, group: 'catalog' | 'past'): void => {
    setSearchOpen(false);
    setPrefill({
      initial: {
        ...(suggestion.barcode ? { barcode: suggestion.barcode } : {}),
        name: suggestion.name,
        unitLabel: suggestion.unitLabel,
        priceAgorot: suggestion.priceAgorot,
      },
      notice: (
        <p data-testid="search-prefill-note" className="rounded-2xl bg-indigo-50 p-3 text-sm font-medium text-indigo-900 dark:bg-indigo-950/50 dark:text-indigo-100">
          {t(group === 'catalog' ? 'search.prefillCatalog' : 'search.prefillPast')}
        </p>
      ),
    });
    setManualOpen(true);
  };

  const closeSheets = (): void => {
    // The camera usually still looks at the same label: give it a fresh cooldown so it is not re-read at once.
    if (lastCode.current) gate.touch(lastCode.current);
    setFound(null);
    setUnknown(null);
    setOfflineUnknown(null);
  };

  const onFieldScan = (barcode: string, source: ScanSource): void => {
    if (busy.current) return;
    if (source === 'scanner') readFeedback(); // a scanner read gets the same beep and buzz as a camera read
    void resolveScan(barcode, 'MANUAL');
  };

  const status =
    camera.status === 'starting' ? t('camera.starting') : working ? t('camera.working') : camera.status === 'ready' ? t('camera.hint') : '';

  if (sessionPending) {
    return (
      <div className="flex justify-center py-16">
        <Spinner />
      </div>
    );
  }

  if (!session) {
    return (
      <section className="mx-auto max-w-xl space-y-4 px-4 py-10 text-center">
        <h1 className="text-2xl font-bold">{t('noSession.title')}</h1>
        <p className="text-slate-600 dark:text-slate-300">{t('noSession.body')}</p>
        <Link to="/sessions" className="inline-flex min-h-14 items-center rounded-xl bg-indigo-600 px-6 text-lg font-semibold text-white hover:bg-indigo-700">
          {t('noSession.open')}
        </Link>
      </section>
    );
  }

  return (
    <section className="mx-auto w-full max-w-xl space-y-3 px-3 py-3 sm:px-4" onPointerDown={unlockAudio}>
      <h1 className="sr-only">{t('title')}</h1>

      {live ? (
        camera.status === 'error' && camera.error ? (
          <CameraErrorPanel kind={camera.error} onRetry={camera.start} />
        ) : (
          <div className="relative w-full overflow-hidden rounded-3xl bg-black shadow-lg" style={{ height: 'min(64dvh, 34rem)' }}>
            <video
              ref={videoRef}
              className="absolute inset-0 size-full object-cover"
              playsInline
              muted
              autoPlay
              aria-label={t('camera.viewfinder')}
              data-testid="scanner-video"
            />
            {/* the aiming frame */}
            <div className="pointer-events-none absolute inset-x-[8%] top-1/2 h-[38%] -translate-y-1/2 rounded-2xl border-2 border-white/80 shadow-[0_0_0_9999px_rgba(0,0,0,0.35)]">
              <div className="absolute inset-x-3 top-1/2 h-0.5 -translate-y-1/2 bg-red-500/80 motion-safe:animate-pulse" />
            </div>
            <div
              aria-hidden="true"
              data-testid="scan-flash"
              className={cn('pointer-events-none absolute inset-0 bg-emerald-400/60 transition-opacity duration-300', flash ? 'opacity-100' : 'opacity-0')}
            />
            {status ? (
              <p role="status" className="absolute inset-x-0 bottom-3 mx-auto w-fit max-w-[90%] rounded-full bg-black/60 px-4 py-1.5 text-center text-sm font-medium text-white">
                {status}
              </p>
            ) : null}
            {camera.status === 'idle' ? (
              <div className="absolute inset-0 flex items-center justify-center bg-black/60">
                <Button size="lg" onClick={camera.start}>
                  <Icon name="camera" />
                  {t('camera.start')}
                </Button>
              </div>
            ) : null}
          </div>
        )
      ) : null}

      {message ? (
        <div
          role={message.tone === 'error' ? 'alert' : 'status'}
          data-testid={message.tone === 'ok' ? 'add-flash' : undefined}
          className={cn(
            'rounded-2xl p-3 text-sm font-semibold',
            message.tone === 'error'
              ? 'bg-red-50 text-red-700 dark:bg-red-950/60 dark:text-red-300'
              : 'space-y-3 bg-emerald-600 py-5 text-center text-xl font-extrabold text-white shadow-lg',
          )}
        >
          <p className={cn(message.tone === 'ok' && 'flex items-center justify-center gap-3')}>
            {message.tone === 'ok' ? <Icon name="check" className="size-8 shrink-0" /> : null}
            <span>{message.text}</span>
          </p>
          {/* The last count can be taken back for 10 seconds, or until the next scan or action. */}
          {message.undo ? (
            <button
              type="button"
              onClick={() => message.undo && void undoLast(message.undo)}
              disabled={undoBusy}
              data-testid="undo-button"
              className="flex min-h-16 w-full select-none items-center justify-center gap-2 rounded-2xl bg-white px-4 text-2xl font-extrabold text-emerald-800 shadow-md transition-colors hover:bg-emerald-50 active:bg-emerald-100 disabled:cursor-not-allowed disabled:opacity-70"
            >
              <span aria-hidden="true">↩</span>
              <span>{undoBusy ? t('scan.undoing') : t('scan.undo')}</span>
            </button>
          ) : null}
        </div>
      ) : null}

      {offline ? (
        <p role="status" data-testid="scanner-offline-banner" className="rounded-2xl bg-amber-50 p-3 text-sm font-semibold text-amber-900 dark:bg-amber-950/50 dark:text-amber-100">
          {t('offline.banner')}
        </p>
      ) : null}

      {/* Plain http, with HTTPS available: the way to the live camera is ONE big button (the browser warning comes once per phone). */}
      {!live && httpsPort !== null ? (
        <section data-testid="https-card" className="space-y-3 rounded-3xl bg-white p-5 text-center shadow-sm ring-1 ring-slate-200 dark:bg-slate-900 dark:ring-slate-700">
          <a
            href={httpsUrl(httpsPort)}
            data-testid="open-camera-scanner"
            className="flex min-h-24 w-full select-none items-center justify-center gap-3 rounded-3xl bg-indigo-600 px-4 text-3xl font-extrabold text-white shadow-lg transition-colors hover:bg-indigo-700 active:bg-indigo-800"
          >
            <Icon name="camera" className="size-9" />
            <span>{t('https.open')}</span>
          </a>
          <p className="text-sm text-slate-700 dark:text-slate-200">{t('https.hint')}</p>
          <Link to="/help/https" className="inline-flex min-h-12 items-center text-base font-semibold text-indigo-700 hover:underline dark:text-indigo-300" data-testid="scanner-help-link">
            {t('https.help')}
          </Link>
        </section>
      ) : null}

      {/* controls: big targets in the thumb zone below the preview (plain http has no preview: typing is the way in) */}
      {live ? (
        <div className="flex gap-3">
          {live && camera.torchSupported ? (
            <Button size="lg" variant={camera.torchOn ? 'primary' : 'secondary'} className="flex-1" onClick={camera.toggleTorch} aria-pressed={camera.torchOn}>
              <Icon name="flashlight" />
              <span className="sr-only">{camera.torchOn ? t('camera.torchOn') : t('camera.torchOff')}</span>
            </Button>
          ) : null}
          {live && camera.devices.length > 1 ? (
            <Button size="lg" variant="secondary" className="flex-1" onClick={camera.switchCamera}>
              <Icon name="switchCamera" />
              <span className="sr-only">{camera.devices.length > 1 ? t('camera.switch') : ''}</span>
            </Button>
          ) : null}
        </div>
      ) : null}

      <div className="grid grid-cols-2 gap-3">
        <Button size="lg" variant="secondary" onClick={openSearch} data-testid="scanner-search-button">
          <Icon name="search" />
          {t('search.open')}
        </Button>
        <Button
          size="lg"
          variant="secondary"
          onClick={() => {
            setMessage(null);
            setPrefill(null);
            setManualOpen(true);
          }}
          disabled={offline}
          data-testid="scanner-add-button"
        >
          <Icon name="plus" />
          {tCatalog('add')}
        </Button>
      </div>

      {/* The scanner-gun field: always focused (also on plain http, where there is no live camera), a Bluetooth/USB scanner types into it. */}
      <ScanField onScan={onFieldScan} holdFocus={sheetOpen} focusSignal={message} />

      {/* Android Chrome without an https address: the old 1-minute switch is still the way to a live camera. */}
      {!live && httpsPort === null && isAndroidChrome() ? <AndroidFlagCard /> : null}

      {live ? (
        <Link to="/help/https" className="flex min-h-12 items-center justify-center rounded-xl px-3 text-center text-sm font-semibold text-indigo-700 hover:underline dark:text-indigo-300" data-testid="scanner-help-link">
          {t('https.helpLink')}
        </Link>
      ) : null}

      {/* Opens by itself the moment a scan resolves to a product (or a new product was just created): the huge +1, a custom number,
          and "More options" (set / correct). Nothing is added without a tap. */}
      <QuantityActionSheet
        quick
        open={found !== null}
        product={found?.product ?? null}
        scannedBarcode={found?.barcode}
        workerNote={found?.workerCounts ? splitWorkerCounts(found.workerCounts, engine?.userId) : undefined}
        method={found?.method ?? 'CAMERA'}
        onClose={closeSheets}
        onApplied={(result) => {
          // Only an ADD / REMOVE can be taken back: `lastCountBody` is null after a SET or CORRECT (they have their own flow).
          const body = lastCountBody.current;
          setMessage({
            tone: 'ok',
            text: t('scan.addedFlash', { delta: result.qtyDelta, name: result.product.name, count: result.product.quantity }),
            ...(body ? { undo: { body, product: result.product, barcode: found?.barcode ?? result.product.primaryBarcode, qtyDelta: result.qtyDelta } } : {}),
          });
        }}
        submit={(productId: string, body: QuantityRequest) => {
          lastCountBody.current = body.op === 'ADD' || body.op === 'REMOVE' ? body : null;
          if (!engine || !found) return productsApi.applyQuantity(productId, body);
          // Counts go through the offline engine: straight to the server when online (as before), kept on the phone otherwise.
          return engine.submitQuantity(found.product, body, { barcode: found.barcode, ...(found.offlineScan ? { scan: found.offlineScan } : {}) }).then((r) => (r.queued ? r : r.response));
        }}
        {...(engine && found
          ? {
              queue: { offline, pendingDelta: offlineState?.pendingByProduct[found.product.id] ?? 0 },
              onQueued: (result: QueuedQuantityResult) => {
                const body = lastCountBody.current;
                setMessage({
                  tone: 'ok',
                  text: t('offline.addedFlash', { delta: result.qtyDelta, name: result.product.name, count: result.product.quantity }),
                  ...(body ? { undo: { body, product: result.product, barcode: found.barcode, qtyDelta: result.qtyDelta } } : {}),
                });
              },
            }
          : {})}
      />

      {offlineUnknown && engine ? (
        <OfflineUnknownSheet
          barcode={offlineUnknown.barcode}
          alreadyWaiting={(offlineState?.ops ?? []).reduce((sum, op) => (op.kind === 'IDENTIFY' && op.barcode === offlineUnknown.barcode ? sum + op.amount : sum), 0)}
          onClose={closeSheets}
          onSave={async (amount) => {
            await engine.enqueueUnknown({ barcode: offlineUnknown.barcode, method: offlineUnknown.method, ...(offlineUnknown.format ? { format: offlineUnknown.format } : {}), amount });
            setMessage({ tone: 'ok', text: t('offline.unknown.saved', { count: amount, barcode: offlineUnknown.barcode }) });
            closeSheets();
          }}
        />
      ) : null}

      <NameSearchSheet
        open={searchOpen}
        onClose={() => setSearchOpen(false)}
        searchActive={searchActive}
        findInCount={findInCount}
        pendingOf={pendingOf}
        offline={offline}
        onPickProduct={pickCounted}
        onPickOther={pickOther}
        onBarcode={(barcode) => {
          if (!busy.current) void resolveScan(barcode, 'MANUAL');
        }}
      />

      <ManualAddSheet
        open={manualOpen}
        onClose={() => {
          setManualOpen(false);
          setPrefill(null);
        }}
        context="count"
        {...(prefill ? { initial: prefill.initial, notice: prefill.notice } : {})}
        onSaved={({ item, product }) => {
          setManualOpen(false);
          setPrefill(null);
          // Straight to the quantity panel of the product that was just created in the count.
          if (product) setFound({ product, barcode: item.barcode, method: 'MANUAL' });
        }}
        onOpenProduct={(product) => setFound({ product, barcode: product.primaryBarcode, method: 'MANUAL' })}
      />

      {unknown ? (
        <UnknownProductSheet
          scan={unknown.scan}
          method={unknown.method}
          onClose={closeSheets}
          onCreated={({ product, barcode }) => {
            const method = unknown.method;
            setUnknown(null);
            setFound({ product, barcode, method });
          }}
        />
      ) : null}
    </section>
  );
}
