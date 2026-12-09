import { useEffect, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { MAX_UNITS_PER_SCAN, defaultUnitLabel, parseIlsToAgorot, unitLabelSchema } from '@stockcounter/shared';
import type { ProductDto } from '@stockcounter/shared';
import { productsApi } from '../api/products';
import { Button } from './ui/Button';
import { UnitPicker } from './UnitPicker';
import { Field } from './ui/Field';
import { cn } from './ui/cn';

export type ProductFormMode = 'single' | 'standalonePack' | 'packOfExisting';

/** What the form hands to `onSubmit`, by mode. Prices are integer agorot; the barcode is trimmed. */
export type ProductFormValue =
  | { mode: 'single'; barcode: string; name: string; unitPriceAgorot: number; unitLabel: string }
  | { mode: 'standalonePack'; barcode: string; name: string; unitPriceAgorot: number; packSize: number; unitLabel: string }
  | { mode: 'packOfExisting'; barcode: string; productId: string; unitsPerScan: number; label?: string };

export interface ProductFormProps {
  /** Prefill (e.g. the scanned barcode, or a name suggested from history or AI). */
  initial?: {
    barcode?: string;
    name?: string;
    /** Leave it out to keep the price field EMPTY (reference and AI suggestions never prefill a price). */
    unitPriceAgorot?: number;
    mode?: ProductFormMode;
    /** Unit of measure already known (e.g. an edit); otherwise the worker must choose it. */
    unitLabel?: string;
    /** Standalone pack size, or the units of a pack link (defaults: 6). */
    packSize?: number;
    unitsPerScan?: number;
    label?: string;
    /** "Pack of existing product": the product to link to, already chosen. */
    existingProduct?: ProductDto;
  };
  /** Small text under the price field, e.g. a shelf-price hint from reference data (never a value). */
  priceHint?: string | undefined;
  /** A banner above the form (where the suggestion came from, how sure it is). */
  notice?: ReactNode;
  onSubmit: (value: ProductFormValue) => Promise<void> | void;
  onCancel?: () => void;
  submitting?: boolean;
  /** Server error to show under the form (already translated). */
  error?: string | null;
  /** Finds existing products for "Pack of existing product". Default: GET /api/products?q=. */
  searchProducts?: (query: string) => Promise<ProductDto[]>;
}

const defaultSearch = (q: string) => productsApi.search({ q, pageSize: 8 }).then((r) => r.items);

function priceToText(agorot: number | undefined): string {
  return agorot === undefined ? '' : (agorot / 100).toFixed(2);
}

/**
 * Create a product from an unknown barcode. Three kinds:
 * - Single product: counted and priced per unit.
 * - Standalone pack (with size): a pack counted and priced as ONE product.
 * - Pack of an existing product: search the product, enter units per pack; creates a pack link.
 */
export function ProductForm({
  initial,
  priceHint,
  notice,
  onSubmit,
  onCancel,
  submitting = false,
  error,
  searchProducts = defaultSearch,
}: ProductFormProps) {
  const { t } = useTranslation('components');
  const [mode, setMode] = useState<ProductFormMode>(initial?.mode ?? 'single');
  const [barcode, setBarcode] = useState(initial?.barcode ?? '');
  const [name, setName] = useState(initial?.name ?? '');
  const [priceText, setPriceText] = useState(priceToText(initial?.unitPriceAgorot));
  // null = not confirmed yet: the worker must tap a unit (the kind of product only suggests one).
  const [unitLabel, setUnitLabel] = useState<string | null>(initial?.unitLabel ?? null);
  const [packSizeText, setPackSizeText] = useState(String(initial?.packSize ?? 6));
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<ProductDto[]>([]);
  const [searching, setSearching] = useState(false);
  const [selected, setSelected] = useState<ProductDto | null>(initial?.existingProduct ?? null);
  const [unitsText, setUnitsText] = useState(String(initial?.unitsPerScan ?? 6));
  const [label, setLabel] = useState(initial?.label ?? '');
  const [errors, setErrors] = useState<Record<string, string>>({});

  const searchActive = mode === 'packOfExisting' && query.trim().length > 0;
  const visibleResults = searchActive ? results : [];

  // Debounced search of existing products (pack-of-existing mode). State is only set from async callbacks.
  useEffect(() => {
    if (!searchActive) return undefined;
    let cancelled = false;
    const timer = setTimeout(() => {
      setSearching(true);
      searchProducts(query.trim())
        .then((items) => {
          if (!cancelled) setResults(items);
        })
        .catch(() => {
          if (!cancelled) setResults([]);
        })
        .finally(() => {
          if (!cancelled) setSearching(false);
        });
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [searchActive, query, searchProducts]);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const next: Record<string, string> = {};
    const code = barcode.trim();
    if (!code) next.barcode = t('productForm.errors.barcode');

    if (mode === 'packOfExisting') {
      const units = Number(unitsText);
      if (!selected) next.product = t('productForm.errors.product');
      if (!Number.isInteger(units) || units < 2 || units > MAX_UNITS_PER_SCAN) {
        next.unitsPerScan = t('productForm.errors.unitsPerScan');
      }
      setErrors(next);
      if (Object.keys(next).length > 0 || !selected) return;
      await onSubmit({
        mode,
        barcode: code,
        productId: selected.id,
        unitsPerScan: units,
        ...(label.trim() ? { label: label.trim() } : {}),
      });
      return;
    }

    const trimmedName = name.trim();
    const price = parseIlsToAgorot(priceText);
    const unit = unitLabelSchema.safeParse(unitLabel ?? '');
    if (!trimmedName) next.name = t('productForm.errors.name');
    if (!unit.success) next.unit = t('productForm.errors.unit');
    if (price === null) next.price = t('productForm.errors.price');
    if (mode === 'standalonePack') {
      const size = Number(packSizeText);
      if (!Number.isInteger(size) || size < 2) next.packSize = t('productForm.errors.packSize');
    }
    setErrors(next);
    if (Object.keys(next).length > 0 || price === null || !unit.success) return;

    if (mode === 'single') {
      await onSubmit({ mode, barcode: code, name: trimmedName, unitPriceAgorot: price, unitLabel: unit.data });
    } else {
      await onSubmit({ mode, barcode: code, name: trimmedName, unitPriceAgorot: price, packSize: Number(packSizeText), unitLabel: unit.data });
    }
  };

  const modes: ProductFormMode[] = ['single', 'standalonePack', 'packOfExisting'];

  return (
    <form onSubmit={(e) => void handleSubmit(e)} noValidate className="space-y-5">
      {notice}
      <fieldset>
        <legend className="mb-2 text-sm font-medium text-slate-700 dark:text-slate-200">{t('productForm.modes.label')}</legend>
        <div className="grid gap-2 sm:grid-cols-3">
          {modes.map((m) => (
            <label
              key={m}
              className={cn(
                'flex min-h-14 cursor-pointer items-center justify-center rounded-xl border-2 px-3 py-2 text-center text-base font-semibold transition-colors',
                mode === m
                  ? 'border-indigo-600 bg-indigo-50 text-indigo-800 dark:bg-indigo-950 dark:text-indigo-200'
                  : 'border-slate-200 text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800',
              )}
            >
              <input
                type="radio"
                name="product-mode"
                value={m}
                checked={mode === m}
                onChange={() => {
                  setMode(m);
                  setErrors({});
                }}
                className="sr-only"
              />
              {t(`productForm.modes.${m}`)}
            </label>
          ))}
        </div>
        <p className="mt-2 text-sm text-slate-500 dark:text-slate-400">{t(`productForm.hints.${mode}`)}</p>
      </fieldset>

      <Field
        label={t('productForm.barcode')}
        value={barcode}
        onChange={(e) => setBarcode(e.target.value)}
        error={errors.barcode}
        inputMode="numeric"
        autoComplete="off"
        dir="ltr"
        disabled={submitting}
      />

      {mode === 'packOfExisting' ? (
        <div className="space-y-4">
          <div>
            <Field
              label={t('productForm.searchExisting')}
              type="search"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setSelected(null);
              }}
              placeholder={t('productForm.searchPlaceholder')}
              error={errors.product}
              disabled={submitting}
            />
            <div aria-live="polite" className="mt-2">
              {searchActive && searching ? <p className="text-sm text-slate-500">{t('productForm.searching')}</p> : null}
              {searchActive && !searching && visibleResults.length === 0 && !selected ? (
                <p className="text-sm text-slate-500">{t('productForm.noResults')}</p>
              ) : null}
              {selected ? (
                <p className="rounded-xl bg-emerald-50 px-3 py-2 font-semibold text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200">
                  {t('productForm.selected', { name: selected.name })}
                </p>
              ) : (
                <ul className="divide-y divide-slate-200 overflow-hidden rounded-xl border border-slate-200 dark:divide-slate-800 dark:border-slate-700">
                  {visibleResults.map((p) => (
                    <li key={p.id}>
                      <button
                        type="button"
                        onClick={() => setSelected(p)}
                        className="flex min-h-14 w-full items-center justify-between gap-3 px-4 text-start hover:bg-slate-50 dark:hover:bg-slate-800"
                      >
                        <span className="font-medium">{p.name}</span>
                        <span className="ltr-isolate text-sm text-slate-500">{p.primaryBarcode}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <Field
              label={t('productForm.unitsPerScan')}
              value={unitsText}
              onChange={(e) => setUnitsText(e.target.value.replace(/[^\d]/g, ''))}
              error={errors.unitsPerScan}
              inputMode="numeric"
              dir="ltr"
              disabled={submitting}
            />
            <Field
              label={t('productForm.label')}
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              placeholder={t('productForm.labelPlaceholder')}
              disabled={submitting}
            />
          </div>
        </div>
      ) : (
        <div className="space-y-4">
          <Field label={t('productForm.name')} value={name} onChange={(e) => setName(e.target.value)} error={errors.name} disabled={submitting} />
          <UnitPicker
            value={unitLabel}
            onChange={setUnitLabel}
            suggested={defaultUnitLabel(mode === 'standalonePack' ? 'PACK' : 'UNIT')}
            error={errors.unit}
            disabled={submitting}
          />
          <div className={cn('grid gap-3', mode === 'standalonePack' ? 'grid-cols-2' : 'grid-cols-1')}>
            <Field
              label={mode === 'standalonePack' ? t('productForm.priceStandalone') : t('productForm.price')}
              value={priceText}
              onChange={(e) => setPriceText(e.target.value)}
              error={errors.price}
              hint={priceHint}
              inputMode="decimal"
              dir="ltr"
              disabled={submitting}
            />
            {mode === 'standalonePack' ? (
              <Field
                label={t('productForm.packSize')}
                value={packSizeText}
                onChange={(e) => setPackSizeText(e.target.value.replace(/[^\d]/g, ''))}
                error={errors.packSize}
                inputMode="numeric"
                dir="ltr"
                disabled={submitting}
              />
            ) : null}
          </div>
        </div>
      )}

      {error ? (
        <p role="alert" className="rounded-xl bg-red-50 p-3 text-sm font-medium text-red-700 dark:bg-red-950/60 dark:text-red-300">
          {error}
        </p>
      ) : null}

      <div className="grid gap-2 sm:grid-cols-2">
        <Button type="submit" size="lg" loading={submitting}>
          {submitting ? t('productForm.submitting') : mode === 'packOfExisting' ? t('productForm.submitLink') : t('productForm.submit')}
        </Button>
        {onCancel ? (
          <Button size="lg" variant="secondary" onClick={onCancel} disabled={submitting}>
            {t('productForm.cancel')}
          </Button>
        ) : null}
      </div>
    </form>
  );
}
