import { useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { composeProductName, formatILS } from '@stockcounter/shared';
import type { HistorySuggestion, Locale, ProductDto, ReferenceHit, ScanMethod, ScanUnknownResponse } from '@stockcounter/shared';
import { isApiError } from '../../api/client';
import { newClientOpId } from '../../api/deviceId';
import { productsApi } from '../../api/products';
import { useErrorMessage } from '../../api/useErrorMessage';
import { ProductForm } from '../../components/ProductForm';
import type { ProductFormProps, ProductFormValue } from '../../components/ProductForm';
import { Button } from '../../components/ui/Button';
import { Sheet } from '../../components/ui/Sheet';
import { cn } from '../../components/ui/cn';
import { scanApi } from './api';

type Tone = 'good' | 'warn' | 'info';

interface Prefill {
  initial: NonNullable<ProductFormProps['initial']>;
  /** Shelf price from reference data: shown as a HINT under the price field, never put in it. */
  priceHint?: string | undefined;
  notice?: { tone: Tone; lines: string[] } | undefined;
}

export interface UnknownProductSheetProps {
  scan: ScanUnknownResponse;
  method: ScanMethod;
  onClose: () => void;
  /** The product (new, or the one the barcode was linked to) and the barcode that identifies it: next comes the quantity step. */
  onCreated: (result: { product: ProductDto; barcode: string }) => void;
}

const TONES: Record<Tone, string> = {
  good: 'bg-emerald-50 text-emerald-900 dark:bg-emerald-950/50 dark:text-emerald-100',
  warn: 'bg-amber-50 text-amber-900 dark:bg-amber-950/50 dark:text-amber-100',
  info: 'bg-indigo-50 text-indigo-900 dark:bg-indigo-950/50 dark:text-indigo-100',
};

function Notice({ tone, lines }: { tone: Tone; lines: string[] }) {
  return (
    <div role="status" className={cn('space-y-1 rounded-2xl p-3 text-sm font-medium', TONES[tone])}>
      {lines.map((line) => (
        <p key={line}>{line}</p>
      ))}
    </div>
  );
}

/**
 * The unknown-barcode flow. Order of help: earlier sessions (the owner's own data), reference data (suggestions with
 * their source shown), then a photo for the local AI, and always manual entry. Whatever fills the form, the person
 * confirms it; a reference price is only ever a hint. Finishing creates the product (single / standalone pack /
 * pack of an existing product) and hands over to the quantity step.
 */
export function UnknownProductSheet({ scan, method, onClose, onCreated }: UnknownProductSheetProps) {
  const { t, i18n } = useTranslation('scanner');
  const errorMessage = useErrorMessage();
  const locale: Locale = i18n.resolvedLanguage === 'en' ? 'en' : 'he';
  const money = (agorot: number): string => formatILS(agorot, locale);

  const [prefill, setPrefill] = useState<Prefill | null>(null);
  const [formKey, setFormKey] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const opId = useRef(newClientOpId());

  const { history, reference, referenceStatus } = scan.suggestions;

  const openForm = (next: Prefill): void => {
    setError(null);
    setFormKey((k) => k + 1);
    setPrefill(next);
  };

  const fromHistory = (h: HistorySuggestion, linkToCurrent: boolean): Prefill => {
    if (h.unitsPerScan > 1) {
      if (linkToCurrent && h.currentSessionProduct) {
        return { initial: { barcode: scan.barcode, mode: 'packOfExisting', existingProduct: h.currentSessionProduct, unitsPerScan: h.unitsPerScan, label: h.packLabel ?? '' } };
      }
      // The unit product is not in this count: the scanned code becomes a pack product of its own.
      return {
        initial: { barcode: scan.barcode, name: h.name, mode: 'standalonePack', packSize: h.unitsPerScan },
        priceHint: t('unknown.history.price', { price: money(h.unitPriceAgorot) }),
        notice: { tone: 'info', lines: [t('unknown.history.packNote', { units: h.unitsPerScan, label: h.packLabel ?? '', name: h.name })] },
      };
    }
    return {
      initial: {
        barcode: scan.barcode,
        name: h.name,
        unitPriceAgorot: h.unitPriceAgorot, // the owner's own earlier price: fine to prefill
        mode: h.kind === 'PACK' ? 'standalonePack' : 'single',
        ...(h.packSize ? { packSize: h.packSize } : {}),
      },
    };
  };

  const fromReference = (hit: ReferenceHit): Prefill => ({
    // Name only. The price field stays EMPTY: the shelf price is a hint (and not the shop's cost price).
    initial: { barcode: scan.barcode, name: composeProductName({ name: hit.name, brand: hit.brand, size: hit.sizeText }) },
    priceHint: hit.retailPriceAgorot === undefined ? undefined : t('unknown.reference.retailHint', { price: money(hit.retailPriceAgorot) }),
    notice: { tone: 'info', lines: [hit.attribution.label] },
  });

  const submit = async (value: ProductFormValue): Promise<void> => {
    setSubmitting(true);
    setError(null);
    try {
      if (value.mode === 'packOfExisting') {
        const result = await productsApi.addPackLink(value.productId, {
          clientOpId: opId.current,
          barcode: value.barcode,
          unitsPerScan: value.unitsPerScan,
          ...(value.label ? { label: value.label } : {}),
        });
        onCreated({ product: result.product, barcode: value.barcode });
        return;
      }
      const result = await productsApi.create({
        clientOpId: opId.current,
        barcode: value.barcode,
        name: value.name,
        unitPriceAgorot: value.unitPriceAgorot,
        kind: value.mode === 'standalonePack' ? 'PACK' : 'UNIT',
        unitLabel: value.unitLabel,
        ...(value.mode === 'standalonePack' ? { packSize: value.packSize } : {}),
        source: 'SCAN',
        method,
      });
      onCreated({ product: result.product, barcode: value.barcode });
    } catch (err) {
      if (!isApiError(err, 'NETWORK')) opId.current = newClientOpId(); // a retry after a network error keeps the key
      if (isApiError(err, 'DUPLICATE_BARCODE')) {
        // Someone else added it a moment ago: open that product instead of failing.
        try {
          const existing = await scanApi.findByBarcode(value.barcode);
          setError(t('unknown.duplicate'));
          onCreated({ product: existing.product, barcode: existing.matchedBarcode });
          return;
        } catch {
          // fall through to the plain error
        }
      }
      setError(errorMessage(err));
    } finally {
      setSubmitting(false);
    }
  };

  let body: ReactNode;
  if (prefill) {
    body = (
      <ProductForm
        key={formKey}
        initial={prefill.initial}
        priceHint={prefill.priceHint}
        notice={prefill.notice ? <Notice tone={prefill.notice.tone} lines={prefill.notice.lines} /> : undefined}
        onSubmit={submit}
        onCancel={() => setPrefill(null)}
        submitting={submitting}
        error={error}
      />
    );
  } else {
    body = (
      <div className="space-y-5">
        <div>
          <p className="text-slate-600 dark:text-slate-300">{t('unknown.notFound')}</p>
          <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
            {t('unknown.barcodeLabel')}: <span className="ltr-isolate font-mono text-base font-semibold text-slate-900 dark:text-slate-100">{scan.barcode}</span>
          </p>
        </div>

        {history ? (
          <section className="space-y-2 rounded-2xl bg-slate-50 p-4 dark:bg-slate-800/60">
            <h3 className="text-sm font-bold uppercase tracking-wide text-slate-500 dark:text-slate-400">{t('unknown.history.title')}</h3>
            <p className="text-lg font-semibold">{history.name}</p>
            <p className="text-sm text-slate-600 dark:text-slate-300">
              {money(history.unitPriceAgorot)}
              {history.kind === 'PACK' && history.packSize ? ` · ${t('unknown.history.packKind', { count: history.packSize })}` : ''}
            </p>
            <p className="text-sm text-slate-500 dark:text-slate-400">
              {t('unknown.history.from', {
                session: history.sessionName,
                date: new Date(history.sessionDate).toLocaleDateString(locale === 'he' ? 'he-IL' : 'en-GB'),
              })}
            </p>
            {history.unitsPerScan > 1 ? (
              <p className="text-sm font-medium">{t('unknown.history.packNote', { units: history.unitsPerScan, label: history.packLabel ?? '', name: history.name })}</p>
            ) : null}
            <div className="grid gap-2 pt-1">
              {history.unitsPerScan > 1 && history.currentSessionProduct ? (
                <Button size="lg" onClick={() => openForm(fromHistory(history, true))}>
                  {t('unknown.history.linkExisting', { name: history.currentSessionProduct.name, units: history.unitsPerScan })}
                </Button>
              ) : null}
              <Button size="lg" variant={history.unitsPerScan > 1 && history.currentSessionProduct ? 'secondary' : 'primary'} onClick={() => openForm(fromHistory(history, false))}>
                {t('unknown.history.use')}
              </Button>
            </div>
          </section>
        ) : null}

        {reference.length > 0 ? (
          <section className="space-y-2">
            <h3 className="text-sm font-bold uppercase tracking-wide text-slate-500 dark:text-slate-400">{t('unknown.reference.title')}</h3>
            <ul className="space-y-2">
              {reference.map((hit) => (
                <li key={`${hit.source}-${hit.gtin}`} className="space-y-1 rounded-2xl bg-slate-50 p-4 dark:bg-slate-800/60">
                  <p className="text-lg font-semibold">{hit.name}</p>
                  <p className="text-sm text-slate-600 dark:text-slate-300">{[hit.brand, hit.sizeText].filter(Boolean).join(' · ')}</p>
                  {hit.retailPriceAgorot === undefined ? null : (
                    <p className="text-sm text-slate-500 dark:text-slate-400">
                      {t('unknown.reference.retailHint', { price: money(hit.retailPriceAgorot) })}
                      {hit.chainName ? ` ${t('unknown.reference.chain', { chain: hit.chainName })}` : ''}
                    </p>
                  )}
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    {hit.attribution.url ? (
                      <a href={hit.attribution.url} target="_blank" rel="noreferrer noopener" className="underline">
                        {hit.attribution.label}
                      </a>
                    ) : (
                      hit.attribution.label
                    )}
                  </p>
                  <Button size="md" variant="secondary" onClick={() => openForm(fromReference(hit))}>
                    {t('unknown.reference.use')}
                  </Button>
                </li>
              ))}
            </ul>
          </section>
        ) : null}
        {referenceStatus === 'TIMEOUT' ? <p className="text-sm text-slate-500 dark:text-slate-400">{t('unknown.reference.timeout')}</p> : null}
        {referenceStatus === 'ERROR' ? <p className="text-sm text-slate-500 dark:text-slate-400">{t('unknown.reference.error')}</p> : null}

        <div className="grid gap-2">
          <Button size="lg" variant="secondary" onClick={() => openForm({ initial: { barcode: scan.barcode } })}>
            {t('unknown.manual')}
          </Button>
          <Button variant="ghost" onClick={onClose}>
            {t('unknown.cancel')}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <Sheet open onClose={onClose} title={t('unknown.title')}>
      {body}
    </Sheet>
  );
}
