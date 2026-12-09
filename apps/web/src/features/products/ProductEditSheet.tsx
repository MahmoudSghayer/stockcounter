import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { agorotToIlsString, isUnitLabel, parseIlsToAgorot, productNameSchema } from '@stockcounter/shared';
import type { ProductDto, VersionConflictDetails } from '@stockcounter/shared';
import { isApiError } from '../../api/client';
import { productsApi } from '../../api/products';
import { useErrorMessage } from '../../api/useErrorMessage';
import { UnitPicker } from '../../components/UnitPicker';
import { Button } from '../../components/ui/Button';
import { Field } from '../../components/ui/Field';
import { Sheet } from '../../components/ui/Sheet';
import { useApplyProduct } from './api';
import { useFormatters } from './kit/format';
import { Notice } from './kit/states';
import { useClientOp } from './kit/useClientOp';
import { useStableCallback } from './kit/useStableCallback';

export interface ProductEditSheetProps {
  open: boolean;
  product: ProductDto;
  onClose: () => void;
  onSaved?: (product: ProductDto) => void;
}

/** Edit a product's name and unit price. The body is mounted only while open, so it always starts from the current product. */
export function ProductEditSheet(props: ProductEditSheetProps) {
  const { t } = useTranslation('products');
  const stableClose = useStableCallback(props.onClose);
  return (
    <Sheet open={props.open} onClose={stableClose} title={t('edit.title')}>
      <EditBody key={props.product.id} {...props} />
    </Sheet>
  );
}

function EditBody({ product, onClose, onSaved }: ProductEditSheetProps) {
  const { t } = useTranslation('products');
  const fmt = useFormatters();
  const errorMessage = useErrorMessage();
  const applyProduct = useApplyProduct();
  const op = useClientOp();
  // The product the user STARTED from: changes are measured against it, so a retry after a conflict
  // never overwrites a field the other person changed and this user did not touch.
  const [original] = useState(product);
  const [expectedVersion, setExpectedVersion] = useState(product.version);
  const [name, setName] = useState(product.name);
  const [priceText, setPriceText] = useState(agorotToIlsString(product.unitPriceAgorot));
  // An older label (יחידה / מארז / קרטון / free text) is not offered as a choice: the editor must pick a new 1/N.
  const legacyUnit = product.unitLabel !== null && !isUnitLabel(product.unitLabel);
  const [unitLabel, setUnitLabel] = useState<string | null>(isUnitLabel(product.unitLabel) ? product.unitLabel : null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<VersionConflictDetails | null>(null);

  const trimmedName = name.trim();
  const nameValid = productNameSchema.safeParse(trimmedName).success;
  const price = parseIlsToAgorot(priceText);
  const nameChanged = trimmedName !== original.name;
  const priceChanged = price !== null && price !== original.unitPriceAgorot;
  // The unit can be set or changed, never cleared. A product with an older label must get a new 1/N before anything is saved.
  const unitChanged = unitLabel !== null && unitLabel !== original.unitLabel;
  const unitMissing = legacyUnit && unitLabel === null;
  const canSave = nameValid && price !== null && !unitMissing && (nameChanged || priceChanged || unitChanged) && !busy;

  const save = async (version: number): Promise<void> => {
    if (!nameValid || price === null) return;
    const body = {
      expectedVersion: version,
      ...(nameChanged ? { name: trimmedName } : {}),
      ...(priceChanged ? { unitPriceAgorot: price } : {}),
      ...(unitChanged && unitLabel !== null ? { unitLabel } : {}),
    };
    setBusy(true);
    setError(null);
    try {
      const result = await productsApi.update(product.id, { clientOpId: op.idFor(JSON.stringify(body)), ...body });
      op.settle();
      applyProduct(result.product);
      onSaved?.(result.product);
      onClose();
    } catch (err) {
      if (isApiError(err, 'VERSION_CONFLICT')) {
        op.settle();
        const details = err.details as VersionConflictDetails;
        applyProduct(details.current);
        setConflict(details);
      } else {
        if (!isApiError(err, 'NETWORK')) op.settle();
        setError(errorMessage(err));
      }
    } finally {
      setBusy(false);
    }
  };

  const retryOnLatest = () => {
    if (!conflict) return;
    const latest = conflict.current;
    setExpectedVersion(latest.version);
    setConflict(null);
    void save(latest.version);
  };

  if (conflict) {
    const latest = conflict.current;
    return (
      <div role="alertdialog" aria-labelledby="edit-conflict-title" className="space-y-4">
        <h3 id="edit-conflict-title" className="text-lg font-bold text-amber-900 dark:text-amber-200">
          {t('edit.conflict.title')}
        </h3>
        <p className="text-slate-700 dark:text-slate-200">
          {conflict.lastChange
            ? t('edit.conflict.message', { name: conflict.lastChange.displayName, time: fmt.time(conflict.lastChange.at) })
            : t('edit.conflict.messageUnknown')}
        </p>
        <dl className="space-y-1.5 rounded-2xl bg-slate-50 p-4 text-sm dark:bg-slate-800/60">
          <div className="flex justify-between gap-3">
            <dt className="text-slate-500 dark:text-slate-400">{t('edit.conflict.latestName')}</dt>
            <dd className="font-semibold">{latest.name}</dd>
          </div>
          <div className="flex justify-between gap-3">
            <dt className="text-slate-500 dark:text-slate-400">{t('edit.conflict.latestPrice')}</dt>
            <dd className="ltr-isolate font-semibold tabular">{fmt.money(latest.unitPriceAgorot)}</dd>
          </div>
          {nameChanged ? (
            <div className="flex justify-between gap-3 text-indigo-800 dark:text-indigo-200">
              <dt>{t('edit.conflict.yourName')}</dt>
              <dd className="font-semibold">{trimmedName}</dd>
            </div>
          ) : null}
          {priceChanged && price !== null ? (
            <div className="flex justify-between gap-3 text-indigo-800 dark:text-indigo-200">
              <dt>{t('edit.conflict.yourPrice')}</dt>
              <dd className="ltr-isolate font-semibold tabular">{fmt.money(price)}</dd>
            </div>
          ) : null}
        </dl>
        <div className="grid gap-2">
          <Button size="lg" onClick={retryOnLatest} loading={busy}>
            {t('edit.conflict.refreshRetry')}
          </Button>
          <Button size="lg" variant="secondary" disabled={busy} onClick={onClose}>
            {t('edit.conflict.keepLatest')}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <form
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        if (canSave) void save(expectedVersion);
      }}
      className="space-y-4"
    >
      <Field
        label={t('edit.name')}
        value={name}
        onChange={(e) => setName(e.target.value)}
        error={!nameValid ? t('edit.errors.name') : undefined}
        disabled={busy}
        autoComplete="off"
      />
      <Field
        label={t('edit.price')}
        value={priceText}
        onChange={(e) => setPriceText(e.target.value)}
        error={price === null ? t('edit.errors.price') : undefined}
        hint={t('edit.priceHint')}
        inputMode="decimal"
        dir="ltr"
        disabled={busy}
        autoComplete="off"
      />
      {legacyUnit ? (
        <Notice tone="warning" role="status">
          {t('edit.legacyUnit', { unit: product.unitLabel })}
        </Notice>
      ) : null}
      <UnitPicker value={unitLabel} onChange={setUnitLabel} error={unitMissing ? t('edit.errors.unit') : undefined} disabled={busy} />
      {error ? (
        <Notice tone="danger" role="alert">
          {error}
        </Notice>
      ) : null}
      <div className="grid gap-2 sm:grid-cols-2">
        <Button type="submit" size="lg" loading={busy} disabled={!canSave}>
          {t('edit.save')}
        </Button>
        <Button size="lg" variant="secondary" disabled={busy} onClick={onClose}>
          {t('kit.cancel')}
        </Button>
      </div>
    </form>
  );
}
