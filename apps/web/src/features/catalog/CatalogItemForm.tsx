import { useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { barcodeSchema, formatILS, parseIlsToAgorot, unitLabelSchema } from '@stockcounter/shared';
import type { Locale, NameSuggestion } from '@stockcounter/shared';
import { Button } from '../../components/ui/Button';
import { Field } from '../../components/ui/Field';
import { UnitPicker } from '../../components/UnitPicker';
import { cn } from '../../components/ui/cn';
import { useNameSuggestions } from './useNameSuggestions';

/** What the form hands over: the barcode is `undefined` when the field was left empty (the server then makes an internal SC- code). */
export interface CatalogItemFormValue {
  barcode: string | undefined;
  name: string;
  unitLabel: string;
  priceAgorot: number;
}

export interface CatalogItemFormProps {
  initial?: { barcode?: string; name?: string; unitLabel?: string | null; priceAgorot?: number | null };
  /**
   * `fixed`: the barcode was scanned/known and is only shown. `optional`: a box the person may type in or leave empty
   * (an internal code is made). `none`: no barcode row at all (editing an item whose code never changes).
   */
  barcodeMode: 'fixed' | 'optional' | 'none';
  submitLabel: string;
  onSubmit: (value: CatalogItemFormValue) => Promise<void> | void;
  onCancel?: () => void;
  submitting?: boolean;
  /** Server error, already translated. */
  error?: string | null;
  /** A banner above the fields (where a prefilled name came from). */
  notice?: ReactNode;
  /** Small text under the price: a shelf-price hint from reference data (never put in the box). */
  priceHint?: string | undefined;
  /** Extra content between the fields and the buttons (suggestion chips). */
  children?: ReactNode;
  /** Name autocomplete from the catalog, earlier counts and reference data (default on). */
  autocomplete?: boolean;
}

const priceText = (agorot: number | null | undefined): string => (agorot === null || agorot === undefined ? '' : (agorot / 100).toFixed(2));

/**
 * The quick-entry form of the catalog: name, unit of measure (1/1 · 1/6 · 1/24 · 1/N) and consumer price are ALL required;
 * the barcode is optional where the person types it. Nothing is guessed: the same checks run again on the server.
 */
export function CatalogItemForm({
  initial,
  barcodeMode,
  submitLabel,
  onSubmit,
  onCancel,
  submitting = false,
  error,
  notice,
  priceHint,
  children,
  autocomplete = true,
}: CatalogItemFormProps) {
  const { t, i18n } = useTranslation('catalog');
  const locale: Locale = i18n.resolvedLanguage === 'en' ? 'en' : 'he';
  const [barcode, setBarcode] = useState(initial?.barcode ?? '');
  const [name, setName] = useState(initial?.name ?? '');
  const [price, setPrice] = useState(priceText(initial?.priceAgorot));
  const [unit, setUnit] = useState<string | null>(initial?.unitLabel ?? null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  // The suggestion list shows while the person TYPES the name; choosing one (or leaving the field) closes it until the next key.
  const [typing, setTyping] = useState(false);
  const [unitKey, setUnitKey] = useState(0);
  const [suggestedPriceHint, setSuggestedPriceHint] = useState<string | undefined>(undefined);
  const suggestions = useNameSuggestions(name, autocomplete && typing && !submitting);

  /**
   * A tap on a suggestion fills the NAME and, only when still empty, the unit and the price. The shop's own price (catalog or an
   * earlier count) goes into the box; a reference price is only a hint under it. Everything stays editable, and the barcode is
   * never taken from a suggestion.
   */
  const pick = (suggestion: NameSuggestion): void => {
    setName(suggestion.name);
    setTyping(false);
    setErrors((current) => ({ ...current, name: '' }));
    if (unit === null && suggestion.unitLabel) {
      setUnit(suggestion.unitLabel);
      setUnitKey((k) => k + 1);
    }
    if (price.trim() === '' && suggestion.priceAgorot !== null) {
      if (suggestion.source === 'REFERENCE') setSuggestedPriceHint(t('form.suggest.priceHint', { price: formatILS(suggestion.priceAgorot, locale) }));
      else setPrice(priceText(suggestion.priceAgorot));
    }
  };

  const handleSubmit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    const next: Record<string, string> = {};
    const trimmedName = name.trim();
    const code = barcode.trim();
    const agorot = parseIlsToAgorot(price);
    const unitResult = unitLabelSchema.safeParse(unit ?? '');
    if (!trimmedName) next.name = t('form.errors.name');
    if (!unitResult.success) next.unit = t('form.errors.unit');
    if (agorot === null) next.price = t('form.errors.price');
    if (barcodeMode === 'optional' && code !== '' && !barcodeSchema.safeParse(code).success) next.barcode = t('form.errors.barcode');
    setErrors(next);
    if (Object.keys(next).length > 0 || agorot === null || !unitResult.success) return;
    await onSubmit({ barcode: barcodeMode === 'none' ? undefined : code === '' ? undefined : code, name: trimmedName, unitLabel: unitResult.data, priceAgorot: agorot });
  };

  return (
    <form onSubmit={(e) => void handleSubmit(e)} noValidate className="space-y-5" data-testid="catalog-form">
      {notice}

      {barcodeMode === 'fixed' ? (
        <p className="text-sm text-slate-500 dark:text-slate-400">
          {t('form.barcode')}: <span className="ltr-isolate font-mono text-base font-semibold text-slate-900 dark:text-slate-100">{initial?.barcode}</span>
        </p>
      ) : null}
      {barcodeMode === 'optional' ? (
        <Field
          label={t('form.barcodeOptional')}
          hint={t('form.barcodeHint')}
          value={barcode}
          onChange={(e) => setBarcode(e.target.value)}
          error={errors.barcode}
          inputMode="numeric"
          autoComplete="off"
          dir="ltr"
          disabled={submitting}
          data-testid="catalog-barcode"
        />
      ) : null}

      <div className="space-y-4">
        <div>
          <Field
            label={t('form.name')}
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              setTyping(true);
            }}
            error={errors.name}
            disabled={submitting}
            autoComplete="off"
            data-testid="catalog-name"
          />
          {suggestions.length > 0 ? (
            <ul role="listbox" aria-label={t('form.suggest.label')} data-testid="name-suggestions" className="mt-2 divide-y divide-slate-100 overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm dark:divide-slate-800 dark:border-slate-700 dark:bg-slate-900">
              {suggestions.map((s) => (
                <li key={`${s.source}-${s.barcode ?? s.name}`} role="presentation">
                  <button type="button" role="option" aria-selected="false" onClick={() => pick(s)} data-testid="name-suggestion" data-source={s.source} data-match={s.match} className="flex min-h-12 w-full flex-col items-start gap-0.5 px-4 py-2 text-start hover:bg-slate-50 dark:hover:bg-slate-800">
                    <span className="flex w-full items-center justify-between gap-2">
                      <span className="font-semibold text-slate-900 dark:text-slate-100">{s.name}</span>
                      <span className={cn('shrink-0 rounded-full px-2 py-0.5 text-xs font-bold', s.source === 'CATALOG' ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200' : s.source === 'COUNT' ? 'bg-indigo-100 text-indigo-800 dark:bg-indigo-950 dark:text-indigo-200' : 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-200')}>
                        {t(`form.suggest.source.${s.source}`)}
                      </span>
                    </span>
                    <span className="flex flex-wrap gap-x-3 text-xs text-slate-500 dark:text-slate-400">
                      {s.barcode ? <bdi className="ltr-isolate font-mono">{s.barcode}</bdi> : null}
                      {s.unitLabel ? <bdi className="ltr-isolate">{s.unitLabel}</bdi> : null}
                      {s.priceAgorot !== null ? <span>{formatILS(s.priceAgorot, locale)}</span> : null}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
        <UnitPicker key={unitKey} value={unit} onChange={setUnit} error={errors.unit} disabled={submitting} />
        <Field
          label={t('form.price')}
          value={price}
          onChange={(e) => setPrice(e.target.value)}
          error={errors.price}
          hint={priceHint ?? suggestedPriceHint}
          inputMode="decimal"
          dir="ltr"
          disabled={submitting}
          data-testid="catalog-price"
        />
      </div>

      {children}

      {error ? (
        <p role="alert" className="rounded-xl bg-red-50 p-3 text-sm font-medium text-red-700 dark:bg-red-950/60 dark:text-red-300">
          {error}
        </p>
      ) : null}

      <div className="grid gap-2 sm:grid-cols-2">
        <Button type="submit" size="lg" loading={submitting} data-testid="catalog-save">
          {submitting ? t('form.saving') : submitLabel}
        </Button>
        {onCancel ? (
          <Button size="lg" variant="secondary" onClick={onCancel} disabled={submitting}>
            {t('form.cancel')}
          </Button>
        ) : null}
      </div>
    </form>
  );
}
