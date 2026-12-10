import { useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { parseIlsToAgorot, unitLabelSchema } from '@stockcounter/shared';
import { Button } from './ui/Button';
import { UnitPicker } from './UnitPicker';
import { Field } from './ui/Field';

/** What the form hands to `onSubmit`. Prices are integer agorot; the barcode is trimmed; the unit is exactly "1/N". */
export interface ProductFormValue {
  barcode: string;
  name: string;
  unitPriceAgorot: number;
  unitLabel: string;
}

export interface ProductFormProps {
  /** Prefill (e.g. the scanned barcode, or a name suggested from history or AI). */
  initial?: {
    barcode?: string;
    name?: string;
    /** Leave it out to keep the price field EMPTY (reference and AI suggestions never prefill a price). */
    unitPriceAgorot?: number;
    /** A unit "1/N" that is already known (the shop's catalog): preselected. Leave it out and the worker has to tap one. */
    unitLabel?: string | null;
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
}

function priceToText(agorot: number | undefined): string {
  return agorot === undefined ? '' : (agorot / 100).toFixed(2);
}

/**
 * Create a plain product: barcode, name, unit price and unit of measure (1/N). There is no product type any more.
 * The unit is NOT preselected: the worker has to tap it (1/1 is only highlighted as the default).
 */
export function ProductForm({ initial, priceHint, notice, onSubmit, onCancel, submitting = false, error }: ProductFormProps) {
  const { t } = useTranslation('components');
  const [barcode, setBarcode] = useState(initial?.barcode ?? '');
  const [name, setName] = useState(initial?.name ?? '');
  const [priceText, setPriceText] = useState(priceToText(initial?.unitPriceAgorot));
  const [unitLabel, setUnitLabel] = useState<string | null>(initial?.unitLabel ?? null);
  const [errors, setErrors] = useState<Record<string, string>>({});

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const next: Record<string, string> = {};
    const code = barcode.trim();
    const trimmedName = name.trim();
    const price = parseIlsToAgorot(priceText);
    const unit = unitLabelSchema.safeParse(unitLabel ?? '');
    if (!code) next.barcode = t('productForm.errors.barcode');
    if (!trimmedName) next.name = t('productForm.errors.name');
    if (!unit.success) next.unit = t('productForm.errors.unit');
    if (price === null) next.price = t('productForm.errors.price');
    setErrors(next);
    if (Object.keys(next).length > 0 || price === null || !unit.success) return;
    await onSubmit({ barcode: code, name: trimmedName, unitPriceAgorot: price, unitLabel: unit.data });
  };

  return (
    <form onSubmit={(e) => void handleSubmit(e)} noValidate className="space-y-5">
      {notice}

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

      <div className="space-y-4">
        <Field label={t('productForm.name')} value={name} onChange={(e) => setName(e.target.value)} error={errors.name} disabled={submitting} />
        <UnitPicker value={unitLabel} onChange={setUnitLabel} error={errors.unit} disabled={submitting} />
        <Field
          label={t('productForm.price')}
          value={priceText}
          onChange={(e) => setPriceText(e.target.value)}
          error={errors.price}
          hint={priceHint}
          inputMode="decimal"
          dir="ltr"
          disabled={submitting}
        />
      </div>

      {error ? (
        <p role="alert" className="rounded-xl bg-red-50 p-3 text-sm font-medium text-red-700 dark:bg-red-950/60 dark:text-red-300">
          {error}
        </p>
      ) : null}

      <div className="grid gap-2 sm:grid-cols-2">
        <Button type="submit" size="lg" loading={submitting}>
          {submitting ? t('productForm.submitting') : t('productForm.submit')}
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
