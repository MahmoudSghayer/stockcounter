import { useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { composeProductName, formatILS } from '@stockcounter/shared';
import type { CatalogCreateResponse, CatalogSuggestion, HistorySuggestion, Locale, ProductDto, ReferenceHit, ReferenceStatus, ScanMethod } from '@stockcounter/shared';
import { isApiError } from '../../api/client';
import { newClientOpId } from '../../api/deviceId';
import { useErrorMessage } from '../../api/useErrorMessage';
import { Sheet } from '../../components/ui/Sheet';
import { cn } from '../../components/ui/cn';
import { catalogApi, duplicateDetails, useRefreshInventoryAndCatalog } from './api';
import { CatalogItemForm } from './CatalogItemForm';
import type { CatalogItemFormValue } from './CatalogItemForm';

/** What the other sources know about the scanned barcode (the same shape the count scanner receives on an unknown scan). */
export interface NewProductSuggestions {
  catalog?: CatalogSuggestion | null | undefined;
  history?: HistorySuggestion | null | undefined;
  reference: ReferenceHit[];
  referenceStatus?: ReferenceStatus | undefined;
}

export interface NewProductSheetProps {
  /** The scanned barcode: shown, and saved as it is (it cannot be changed here). */
  barcode: string;
  method: ScanMethod;
  /**
   * `catalog`: the product goes into the shop's catalog only (Catalog mode).
   * `count`: an inventory count is ACTIVE: the product is created in that count too, and the quantity step comes next.
   */
  context: 'catalog' | 'count';
  suggestions: NewProductSuggestions;
  onClose: () => void;
  /** Saved: the catalog item and, in `count`, the product created in the count. */
  onSaved: (result: CatalogCreateResponse) => void;
  /** `count` only: somebody added this barcode to the count a moment ago; open that product. */
  onOpenExisting?: (product: ProductDto, barcode: string) => void;
}

type Pick = { kind: 'catalog' } | { kind: 'history' } | { kind: 'reference'; index: number } | null;

const refName = (hit: ReferenceHit): string => composeProductName({ name: hit.name, brand: hit.brand, size: hit.sizeText });

/**
 * THE new-product form for an unknown barcode, the same everywhere: the Catalog scanner and the count scanner open it by
 * themselves when a scanned barcode is not known. Name, unit of measure (1/1 · 1/6 · 1/24 · 1/N) and consumer price are all
 * required, and nothing is saved until all three are filled. Suggestions (the shop's catalog, an earlier count, reference
 * data) fill the name; only the shop's own data fills a unit or a price, a reference price is a hint. The "+" button opens the
 * same form with an empty, optional barcode (see `ManualAddSheet`).
 */
export function NewProductSheet({ barcode, method, context, suggestions, onClose, onSaved, onOpenExisting }: NewProductSheetProps) {
  const { t, i18n } = useTranslation('catalog');
  const { t: ts } = useTranslation('scanner');
  const locale: Locale = i18n.resolvedLanguage === 'en' ? 'en' : 'he';
  const errorMessage = useErrorMessage();
  const refresh = useRefreshInventoryAndCatalog();
  const opId = useRef(newClientOpId());
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const money = (agorot: number): string => formatILS(agorot, locale);

  const { catalog, history, reference, referenceStatus } = suggestions;
  const [pick, setPick] = useState<Pick>(() => (catalog ? { kind: 'catalog' } : history ? { kind: 'history' } : reference.length > 0 ? { kind: 'reference', index: 0 } : null));

  // What the chosen suggestion puts in the form (a new choice starts a new form).
  let initial: { barcode: string; name?: string; unitLabel?: string; priceAgorot?: number } = { barcode };
  let priceHint: string | undefined;
  let notice: ReactNode;
  if (pick?.kind === 'catalog' && catalog) {
    initial = {
      barcode,
      name: catalog.name,
      ...(catalog.unitLabel ? { unitLabel: catalog.unitLabel } : {}),
      ...(catalog.priceAgorot === null ? {} : { priceAgorot: catalog.priceAgorot }),
    };
    notice = <Notice tone="good">{t('newProduct.catalogNotice')}</Notice>;
  } else if (pick?.kind === 'history' && history) {
    if (history.unitsPerScan > 1) {
      // It used to be a pack barcode of another product: that price is the unit price of THAT product, so it is only a hint.
      initial = { barcode, name: history.name };
      priceHint = ts('unknown.history.price', { price: money(history.unitPriceAgorot) });
      notice = <Notice tone="info">{ts('unknown.history.packNote', { units: history.unitsPerScan, label: history.packLabel ?? '', name: history.name })}</Notice>;
    } else {
      initial = { barcode, name: history.name, priceAgorot: history.unitPriceAgorot }; // the shop's own earlier price: fine to prefill
      notice = (
        <Notice tone="info">
          {t('newProduct.source', { source: `${history.sessionName} · ${new Date(history.sessionDate).toLocaleDateString(locale === 'he' ? 'he-IL' : 'en-GB')}` })}
        </Notice>
      );
    }
  } else if (pick?.kind === 'reference') {
    const hit = reference[pick.index];
    if (hit) {
      initial = { barcode, name: refName(hit), ...(hit.unitLabel ? { unitLabel: hit.unitLabel } : {}) };
      priceHint = hit.retailPriceAgorot === undefined ? undefined : ts('unknown.reference.retailHint', { price: money(hit.retailPriceAgorot) });
      notice = (
        <Notice tone="info">
          {hit.attribution.url ? (
            <a href={hit.attribution.url} target="_blank" rel="noreferrer noopener" className="underline">
              {hit.attribution.label}
            </a>
          ) : (
            hit.attribution.label
          )}
        </Notice>
      );
    }
  }

  const submit = async (value: CatalogItemFormValue): Promise<void> => {
    setSubmitting(true);
    setError(null);
    try {
      const result = await catalogApi.create({
        clientOpId: opId.current,
        barcode,
        name: value.name,
        unitLabel: value.unitLabel,
        priceAgorot: value.priceAgorot,
        addToCount: context === 'count',
        source: 'SCAN',
        method: method === 'CAMERA' ? 'CAMERA' : 'MANUAL',
      });
      refresh();
      onSaved(result);
    } catch (err) {
      if (!isApiError(err, 'NETWORK')) opId.current = newClientOpId(); // a retry after a network error keeps the key
      const duplicate = duplicateDetails(err);
      if (duplicate?.product && onOpenExisting) {
        setError(t('newProduct.duplicate'));
        onOpenExisting(duplicate.product, barcode);
        return;
      }
      if (duplicate?.existing && context === 'catalog') {
        // Somebody added it a moment ago: it is in the catalog now, which is what the person wanted.
        refresh();
        onSaved({ item: duplicate.existing });
        return;
      }
      setError(errorMessage(err));
    } finally {
      setSubmitting(false);
    }
  };

  const chips: Array<{ key: string; label: string; target: Exclude<Pick, null> }> = [];
  if (history) chips.push({ key: 'history', label: t('newProduct.history', { name: history.name }), target: { kind: 'history' } });
  reference.forEach((hit, index) => chips.push({ key: `${hit.source}-${hit.gtin}`, label: refName(hit), target: { kind: 'reference', index } }));
  const isPicked = (target: Exclude<Pick, null>): boolean => pick?.kind === target.kind && (target.kind !== 'reference' || (pick.kind === 'reference' && pick.index === target.index));

  return (
    <Sheet open onClose={onClose} title={t('newProduct.title')}>
      <div className="space-y-4">
        <p className="text-slate-600 dark:text-slate-300">{t('newProduct.body')}</p>
        {context === 'count' ? <Notice tone="info">{t('manual.alsoInCount')}</Notice> : null}
        <CatalogItemForm
          key={pick === null ? 'blank' : pick.kind === 'reference' ? `ref-${pick.index}` : pick.kind}
          barcodeMode="fixed"
          initial={initial}
          priceHint={priceHint}
          notice={notice}
          submitLabel={context === 'count' ? t('manual.submitCount') : t('scan.save')}
          onSubmit={submit}
          onCancel={onClose}
          submitting={submitting}
          error={error}
        >
          {chips.length > 1 || (chips.length === 1 && catalog) ? (
            <div className="space-y-2" data-testid="catalog-suggestions">
              <p className="text-sm font-semibold text-slate-600 dark:text-slate-300">{t('newProduct.suggestions')}</p>
              <div className="flex flex-wrap gap-2">
                {chips.map((chip) => (
                  <button
                    key={chip.key}
                    type="button"
                    aria-pressed={isPicked(chip.target)}
                    onClick={() => setPick(chip.target)}
                    className={cn(
                      'min-h-12 rounded-full px-4 text-sm font-semibold ring-1 transition-colors',
                      isPicked(chip.target) ? 'bg-indigo-600 text-white ring-indigo-600' : 'bg-white text-slate-800 ring-slate-300 hover:bg-slate-50 dark:bg-slate-800 dark:text-slate-100 dark:ring-slate-600',
                    )}
                  >
                    {chip.label}
                  </button>
                ))}
              </div>
            </div>
          ) : null}
          {referenceStatus === 'TIMEOUT' ? <p className="text-sm text-slate-500 dark:text-slate-400">{t('newProduct.timeout')}</p> : null}
          {referenceStatus === 'ERROR' ? <p className="text-sm text-slate-500 dark:text-slate-400">{t('newProduct.error')}</p> : null}
        </CatalogItemForm>
      </div>
    </Sheet>
  );
}

const TONES = {
  good: 'bg-emerald-50 text-emerald-900 dark:bg-emerald-950/50 dark:text-emerald-100',
  info: 'bg-indigo-50 text-indigo-900 dark:bg-indigo-950/50 dark:text-indigo-100',
} as const;

function Notice({ tone, children }: { tone: keyof typeof TONES; children: ReactNode }) {
  return (
    <p role="status" className={cn('rounded-2xl p-3 text-sm font-medium', TONES[tone])}>
      {children}
    </p>
  );
}
