import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { newClientOpId } from '../api/deviceId';
import { Button } from '../components/ui/Button';
import { Sheet } from '../components/ui/Sheet';
import { useAuth } from '../features/auth/AuthContext';
import { scanApi } from '../features/scanner/api';
import { UnknownProductSheet } from '../features/scanner/UnknownProductSheet';
import type { ScanUnknownResponse } from '@stockcounter/shared';
import type { ScanMethod } from '@stockcounter/shared';
import { useOfflineEngine, useOfflineState } from './OfflineProvider';
import type { IdentifyOp, OfflineOp, QuantityOp } from './types';

const KNOWN_ERRORS = ['SESSION_NOT_ACTIVE', 'FORBIDDEN', 'NOT_FOUND', 'NEGATIVE_QUANTITY'] as const;

function timeOf(iso: string, locale: string): string {
  return new Date(iso).toLocaleTimeString(locale === 'he' ? 'he-IL' : 'en-GB', { hour: '2-digit', minute: '2-digit' });
}

/**
 * What is waiting on this phone: counts to send, unknown barcodes to identify ("לזיהוי"), and items the server refused (kept,
 * with the reason, until retried or deleted by an admin). Opens from the connection badge.
 */
export function SyncPanel({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { t, i18n } = useTranslation('scanner');
  const engine = useOfflineEngine();
  const state = useOfflineState();
  const { user } = useAuth();
  const isAdmin = user?.role === 'ADMIN';
  const locale = i18n.resolvedLanguage === 'en' ? 'en' : 'he';

  const [identifying, setIdentifying] = useState<{ scan: ScanUnknownResponse; method: ScanMethod } | null>(null);
  const [identifyBusy, setIdentifyBusy] = useState<string | null>(null);
  const [identifyFailed, setIdentifyFailed] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState<string | null>(null);

  const groups = useMemo(() => {
    const byBarcode = new Map<string, { barcode: string; count: number; first: IdentifyOp }>();
    for (const op of state?.ops ?? []) {
      if (op.kind !== 'IDENTIFY' || op.state === 'error') continue;
      const group = byBarcode.get(op.barcode);
      if (group) group.count += op.amount;
      else byBarcode.set(op.barcode, { barcode: op.barcode, count: op.amount, first: op });
    }
    return [...byBarcode.values()];
  }, [state?.ops]);

  if (!engine || !state) return null;
  const waiting = state.ops.filter((op): op is QuantityOp => op.kind === 'QTY' && op.state !== 'error');
  const errors = state.ops.filter((op) => op.state === 'error');

  const startIdentify = async (group: { barcode: string; first: IdentifyOp }): Promise<void> => {
    setIdentifyBusy(group.barcode);
    setIdentifyFailed(false);
    try {
      // The normal unknown-product flow starts from the server's answer for the barcode (suggestions), exactly like a live scan.
      const answer = await scanApi.scan({
        clientOpId: newClientOpId(),
        barcode: group.barcode,
        method: group.first.method,
        countedAt: group.first.countedAt,
        ...(group.first.format ? { format: group.first.format } : {}),
      });
      if (answer.status === 'FOUND') {
        await engine.resolveIdentify(group.barcode, { product: answer.product, unitsPerScan: answer.unitsPerScan, matchedBarcode: answer.matchedBarcode });
      } else {
        setIdentifying({ scan: answer, method: group.first.method });
      }
    } catch {
      setIdentifyFailed(true);
    } finally {
      setIdentifyBusy(null);
    }
  };

  const describeError = (op: OfflineOp): string => {
    const code = op.error?.code ?? 'other';
    return (KNOWN_ERRORS as readonly string[]).includes(code)
      ? t(`offline.panel.errors.${code as (typeof KNOWN_ERRORS)[number]}`)
      : t('offline.panel.errors.other');
  };
  const label = (op: OfflineOp): string =>
    op.kind === 'QTY' ? `${op.delta > 0 ? '+' : ''}${op.delta} · ${op.productName}` : t('offline.panel.identifyItem', { barcode: op.barcode, count: op.amount });

  if (identifying) {
    return (
      <UnknownProductSheet
        scan={identifying.scan}
        method={identifying.method}
        onClose={() => setIdentifying(null)}
        onCreated={({ product, barcode }) => {
          const link = product.barcodes.find((b) => b.barcode === barcode);
          setIdentifying(null);
          void engine.resolveIdentify(barcode, { product, unitsPerScan: link?.unitsPerScan ?? 1, matchedBarcode: barcode });
        }}
      />
    );
  }

  return (
    <Sheet open={open} onClose={onClose} title={t('offline.panel.title')}>
      <div className="space-y-6" data-testid="sync-panel">
        <div className="space-y-1 text-sm">
          <p className={state.online ? 'font-semibold text-emerald-700 dark:text-emerald-300' : 'font-semibold text-red-700 dark:text-red-300'} role="status">
            {state.online ? t('offline.panel.online') : t('offline.panel.offline')}
          </p>
          {state.lastSyncAt ? <p className="text-slate-600 dark:text-slate-300">{t('offline.panel.lastSync', { time: timeOf(new Date(state.lastSyncAt).toISOString(), locale) })}</p> : null}
          <p className="text-slate-600 dark:text-slate-300">
            {state.cache.productCount > 0 ? t('offline.panel.cache', { count: state.cache.productCount }) : t('offline.panel.noCache')}
          </p>
          {!state.persistent ? <p className="font-semibold text-amber-700 dark:text-amber-300">{t('offline.panel.notPersistent')}</p> : null}
        </div>

        <section aria-labelledby="sync-waiting" className="space-y-2">
          <div className="flex items-center justify-between gap-3">
            <h3 id="sync-waiting" className="text-base font-bold">
              {t('offline.panel.waitingTitle')} ({waiting.length})
            </h3>
            <Button size="md" variant="secondary" onClick={() => void engine.checkNow()} disabled={state.syncing} data-testid="sync-now">
              {t('offline.panel.sendNow')}
            </Button>
          </div>
          {waiting.length === 0 ? (
            <p className="text-sm text-slate-600 dark:text-slate-300">{t('offline.panel.nothing')}</p>
          ) : (
            <ul className="divide-y divide-slate-200 rounded-2xl bg-slate-50 dark:divide-slate-700 dark:bg-slate-800/60" data-testid="sync-waiting-list">
              {waiting.slice(0, 50).map((op) => (
                <li key={op.clientOpId} className="flex items-baseline justify-between gap-3 px-3 py-2">
                  <span className="font-semibold">{label(op)}</span>
                  <span className="text-xs text-slate-500 dark:text-slate-400">{t('offline.panel.countedAt', { time: timeOf(op.countedAt, locale) })}</span>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section aria-labelledby="sync-identify" className="space-y-2">
          <h3 id="sync-identify" className="text-base font-bold">
            {t('offline.panel.identifyTitle')} ({groups.length})
          </h3>
          {groups.length > 0 ? <p className="text-sm text-slate-600 dark:text-slate-300">{t('offline.panel.identifyHint')}</p> : null}
          <ul className="space-y-2" data-testid="sync-identify-list">
            {groups.map((group) => (
              <li key={group.barcode} className="flex items-center justify-between gap-3 rounded-2xl bg-amber-50 p-3 dark:bg-amber-950/40">
                <span className="font-semibold">{t('offline.panel.identifyItem', { barcode: group.barcode, count: group.count })}</span>
                <Button size="md" onClick={() => void startIdentify(group)} loading={identifyBusy === group.barcode} disabled={!state.online} data-testid="identify-start">
                  {t('offline.panel.identify')}
                </Button>
              </li>
            ))}
          </ul>
          {groups.length > 0 && !state.online ? <p className="text-sm text-slate-600 dark:text-slate-300">{t('offline.panel.identifyNeedsConnection')}</p> : null}
          {identifyFailed ? (
            <p role="alert" className="text-sm font-medium text-red-700 dark:text-red-300">
              {t('offline.panel.identifyFailed')}
            </p>
          ) : null}
        </section>

        {errors.length > 0 ? (
          <section aria-labelledby="sync-errors" className="space-y-2" data-testid="sync-errors">
            <div className="flex items-center justify-between gap-3">
              <h3 id="sync-errors" className="text-base font-bold text-red-700 dark:text-red-300">
                {t('offline.panel.errorsTitle')} ({errors.length})
              </h3>
              <Button size="md" variant="secondary" onClick={() => void engine.retryAllErrors()}>
                {t('offline.panel.retryAll')}
              </Button>
            </div>
            <p className="text-sm text-slate-600 dark:text-slate-300">{t('offline.panel.errorsHint')}</p>
            <ul className="space-y-2">
              {errors.map((op) => (
                <li key={op.clientOpId} className="space-y-2 rounded-2xl bg-red-50 p-3 dark:bg-red-950/40" data-testid="sync-error-item">
                  <div className="flex items-baseline justify-between gap-3">
                    <span className="font-semibold">{label(op)}</span>
                    <span className="text-xs text-slate-500 dark:text-slate-400">{t('offline.panel.countedAt', { time: timeOf(op.countedAt, locale) })}</span>
                  </div>
                  <p className="text-sm font-medium text-red-800 dark:text-red-200">{describeError(op)}</p>
                  {confirmDiscard === op.clientOpId ? (
                    <div className="space-y-2">
                      <p className="text-sm font-semibold">{t('offline.panel.discardConfirm')}</p>
                      <div className="flex gap-2">
                        <Button
                          size="md"
                          variant="danger"
                          onClick={() => {
                            setConfirmDiscard(null);
                            void engine.discard(op.clientOpId);
                          }}
                        >
                          {t('offline.panel.discardYes')}
                        </Button>
                        <Button size="md" variant="secondary" onClick={() => setConfirmDiscard(null)}>
                          {t('offline.panel.discardNo')}
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <div className="flex flex-wrap items-center gap-2">
                      <Button size="md" variant="secondary" onClick={() => void engine.retry(op.clientOpId)}>
                        {t('offline.panel.retry')}
                      </Button>
                      {isAdmin ? (
                        <Button size="md" variant="ghost" onClick={() => setConfirmDiscard(op.clientOpId)}>
                          {t('offline.panel.discard')}
                        </Button>
                      ) : (
                        <span className="text-xs text-slate-500 dark:text-slate-400">{t('offline.panel.adminOnly')}</span>
                      )}
                    </div>
                  )}
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        <Button variant="ghost" fullWidth onClick={onClose}>
          {t('offline.panel.close')}
        </Button>
      </div>
    </Sheet>
  );
}
