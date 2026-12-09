import { useState } from 'react';
import type { FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { MAX_UNITS_PER_SCAN, barcodeSchema } from '@stockcounter/shared';
import type { ProductBarcodeDto, ProductDto } from '@stockcounter/shared';
import { isApiError } from '../../api/client';
import { productsApi } from '../../api/products';
import { useErrorMessage } from '../../api/useErrorMessage';
import { Button } from '../../components/ui/Button';
import { Field } from '../../components/ui/Field';
import { Icon } from '../../components/ui/Icon';
import { packLinksApi, useApplyProduct } from './api';
import { ConfirmSheet } from './kit/ConfirmSheet';
import { Badge, Notice } from './kit/states';
import { useClientOp } from './kit/useClientOp';

export interface PackLinksPanelProps {
  product: ProductDto;
  /** False for a past session: the barcodes are listed but cannot be added or removed. */
  writable: boolean;
}

/** Every barcode of a product: its own, and the linked packs (one scan adds N units). Add or remove a pack link here. */
export function PackLinksPanel({ product, writable }: PackLinksPanelProps) {
  const { t } = useTranslation('products');
  const errorMessage = useErrorMessage();
  const applyProduct = useApplyProduct();
  const addOp = useClientOp();
  const removeOp = useClientOp();
  const [adding, setAdding] = useState(false);
  const [barcode, setBarcode] = useState('');
  const [unitsText, setUnitsText] = useState('6');
  const [label, setLabel] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [removing, setRemoving] = useState<ProductBarcodeDto | null>(null);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const [removeBusy, setRemoveBusy] = useState(false);

  const barcodes = [...product.barcodes].sort((a, b) => a.unitsPerScan - b.unitsPerScan || a.barcode.localeCompare(b.barcode));
  const canLink = writable && product.kind === 'UNIT';

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    const next: Record<string, string> = {};
    const code = barcode.trim();
    if (!barcodeSchema.safeParse(code).success) next.barcode = t('packs.errors.barcode');
    const units = Number(unitsText);
    if (!Number.isInteger(units) || units < 2 || units > MAX_UNITS_PER_SCAN) next.units = t('packs.errors.units', { max: MAX_UNITS_PER_SCAN });
    if (label.trim().length > 40) next.label = t('packs.errors.label');
    setErrors(next);
    if (Object.keys(next).length > 0) return;

    const body = { barcode: code, unitsPerScan: units, ...(label.trim() ? { label: label.trim() } : {}) };
    setBusy(true);
    setFormError(null);
    try {
      const result = await productsApi.addPackLink(product.id, { clientOpId: addOp.idFor(JSON.stringify(body)), ...body });
      addOp.settle();
      applyProduct(result.product);
      setBarcode('');
      setLabel('');
      setUnitsText('6');
      setAdding(false);
    } catch (err) {
      if (!isApiError(err, 'NETWORK')) addOp.settle();
      setFormError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const confirmRemove = async (): Promise<void> => {
    if (!removing) return;
    setRemoveBusy(true);
    setRemoveError(null);
    try {
      const result = await packLinksApi.remove(product.id, removing.id, removeOp.idFor(removing.id));
      removeOp.settle();
      applyProduct(result.product);
      setRemoving(null);
    } catch (err) {
      if (!isApiError(err, 'NETWORK')) removeOp.settle();
      setRemoveError(errorMessage(err));
    } finally {
      setRemoveBusy(false);
    }
  };

  return (
    <section aria-labelledby="barcodes-title" className="space-y-3 rounded-2xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
      <div className="flex items-center justify-between gap-3">
        <h2 id="barcodes-title" className="text-lg font-bold">
          {t('packs.title')}
        </h2>
        {canLink && !adding ? (
          <Button variant="secondary" onClick={() => setAdding(true)}>
            <Icon name="plus" className="size-5" />
            {t('packs.add')}
          </Button>
        ) : null}
      </div>

      <ul className="divide-y divide-slate-100 dark:divide-slate-800">
        {barcodes.map((entry) => {
          const isPack = entry.unitsPerScan > 1;
          return (
            <li key={entry.id} className="flex min-h-14 items-center justify-between gap-3 py-2">
              <div className="min-w-0">
                <div className="ltr-isolate break-all text-lg font-semibold tabular">{entry.barcode}</div>
                <div className="mt-0.5 flex flex-wrap items-center gap-2 text-sm text-slate-600 dark:text-slate-300">
                  {isPack ? (
                    <>
                      <Badge tone="amber">{t('packs.unitsPerScan', { count: entry.unitsPerScan })}</Badge>
                      {entry.label ? <span>{entry.label}</span> : null}
                    </>
                  ) : (
                    <Badge tone="neutral">{t('packs.own')}</Badge>
                  )}
                </div>
              </div>
              {isPack && writable ? (
                <Button
                  variant="ghost"
                  onClick={() => {
                    setRemoveError(null);
                    setRemoving(entry);
                  }}
                  aria-label={t('packs.removeAria', { barcode: entry.barcode })}
                  className="text-red-600 dark:text-red-400"
                >
                  {t('packs.remove')}
                </Button>
              ) : null}
            </li>
          );
        })}
      </ul>

      {product.kind === 'PACK' ? <p className="text-sm text-slate-500 dark:text-slate-400">{t('packs.standaloneHint', { count: product.packSize ?? 0 })}</p> : null}

      {adding ? (
        <form onSubmit={(e) => void submit(e)} noValidate className="space-y-3 rounded-2xl bg-slate-50 p-4 dark:bg-slate-800/60">
          <h3 className="font-semibold">{t('packs.addTitle')}</h3>
          <Field
            label={t('packs.barcode')}
            value={barcode}
            onChange={(e) => setBarcode(e.target.value)}
            error={errors.barcode}
            inputMode="numeric"
            dir="ltr"
            autoComplete="off"
            disabled={busy}
          />
          <div className="grid grid-cols-2 gap-3">
            <Field
              label={t('packs.units')}
              value={unitsText}
              onChange={(e) => setUnitsText(e.target.value.replace(/[^\d]/g, ''))}
              error={errors.units}
              hint={t('packs.unitsHint')}
              inputMode="numeric"
              dir="ltr"
              disabled={busy}
            />
            <Field
              label={t('packs.label')}
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              error={errors.label}
              placeholder={t('packs.labelPlaceholder')}
              disabled={busy}
            />
          </div>
          {formError ? (
            <Notice tone="danger" role="alert">
              {formError}
            </Notice>
          ) : null}
          <div className="grid gap-2 sm:grid-cols-2">
            <Button type="submit" size="lg" loading={busy}>
              {t('packs.link')}
            </Button>
            <Button
              size="lg"
              variant="secondary"
              disabled={busy}
              onClick={() => {
                setAdding(false);
                setErrors({});
                setFormError(null);
              }}
            >
              {t('kit.cancel')}
            </Button>
          </div>
        </form>
      ) : null}

      <ConfirmSheet
        open={removing !== null}
        title={t('packs.removeTitle')}
        description={removing ? t('packs.removeBody', { barcode: removing.barcode, count: removing.unitsPerScan }) : null}
        confirmLabel={t('packs.removeConfirm')}
        tone="danger"
        busy={removeBusy}
        error={removeError}
        onConfirm={() => void confirmRemove()}
        onClose={() => setRemoving(null)}
      />
    </section>
  );
}
