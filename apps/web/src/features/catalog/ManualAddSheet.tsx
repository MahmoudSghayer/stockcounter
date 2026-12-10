import { useState } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { formatILS } from '@stockcounter/shared';
import type { CatalogCreateResponse, CatalogDuplicateDetails, Locale, ProductDto } from '@stockcounter/shared';
import { isApiError } from '../../api/client';
import { useErrorMessage } from '../../api/useErrorMessage';
import { Button } from '../../components/ui/Button';
import { Sheet } from '../../components/ui/Sheet';
import { useClientOp } from '../products/kit/useClientOp';
import { catalogApi, duplicateDetails, useRefreshInventoryAndCatalog } from './api';
import { CatalogItemForm } from './CatalogItemForm';
import type { CatalogItemFormValue } from './CatalogItemForm';

export interface ManualAddSheetProps {
  open: boolean;
  onClose: () => void;
  /**
   * `catalog`: the product goes into the shop's catalog only (the Catalog page).
   * `count`: an inventory count is ACTIVE: the product is created in that count too, and the quantity panel opens next.
   */
  context: 'catalog' | 'count';
  /** The barcode to start with (a scanned one); the box can still be changed or emptied. */
  initialBarcode?: string;
  /** More to start with (the scanner's name search: a catalog item or an earlier product, to be confirmed). Every field can still be changed. */
  initial?: { barcode?: string; name?: string; unitLabel?: string | null; priceAgorot?: number | null };
  /** A note above the form (where the prefilled values come from). */
  notice?: ReactNode;
  /** Saved: the catalog item and, in `count`, the product that was created in the count. */
  onSaved: (result: CatalogCreateResponse) => void;
  /** `count` only: the barcode is already a product of this count; the person chose to open it. */
  onOpenProduct?: (product: ProductDto) => void;
}

/**
 * The "+" button: add a product by hand, with or without a barcode. Name, unit of measure and consumer price are required.
 * No barcode: the app makes an internal code (SC-…) so the product can be found and counted by name. A barcode that already
 * exists is never created twice: the existing item is shown instead.
 */
export function ManualAddSheet({ open, onClose, context, initialBarcode, initial, notice, onSaved, onOpenProduct }: ManualAddSheetProps) {
  const { t, i18n } = useTranslation('catalog');
  const locale: Locale = i18n.resolvedLanguage === 'en' ? 'en' : 'he';
  const errorMessage = useErrorMessage();
  const refresh = useRefreshInventoryAndCatalog();
  const op = useClientOp();
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [duplicate, setDuplicate] = useState<CatalogDuplicateDetails | null>(null);

  const close = (): void => {
    setError(null);
    setDuplicate(null);
    onClose();
  };

  const submit = async (value: CatalogItemFormValue): Promise<void> => {
    setSubmitting(true);
    setError(null);
    setDuplicate(null);
    const clientOpId = op.idFor(JSON.stringify({ ...value, context }));
    try {
      const result = await catalogApi.create({
        clientOpId,
        ...(value.barcode ? { barcode: value.barcode } : {}),
        name: value.name,
        unitLabel: value.unitLabel,
        priceAgorot: value.priceAgorot,
        addToCount: context === 'count',
        source: 'MANUAL',
        method: 'MANUAL',
      });
      op.settle();
      refresh();
      onSaved(result);
    } catch (err) {
      // A network failure keeps the same key: tapping again retries the SAME request and can never add the product twice.
      if (!isApiError(err, 'NETWORK')) op.settle();
      const details = duplicateDetails(err);
      if (details) setDuplicate(details);
      else setError(errorMessage(err));
    } finally {
      setSubmitting(false);
    }
  };

  const existing = duplicate?.existing ?? null;
  const unitText = (unit: string | null): string => unit ?? '—';
  const priceText = (agorot: number | null): string => (agorot === null ? '—' : formatILS(agorot, locale));

  return (
    <Sheet open={open} onClose={close} title={context === 'count' ? t('manual.titleCount') : t('manual.title')}>
      {open ? (
        <div className="space-y-4">
          {context === 'count' ? <p className="rounded-2xl bg-indigo-50 p-3 text-sm font-medium text-indigo-900 dark:bg-indigo-950/50 dark:text-indigo-100">{t('manual.alsoInCount')}</p> : null}

          {duplicate ? (
            <div role="alert" data-testid="catalog-duplicate" className="space-y-2 rounded-2xl bg-amber-50 p-4 text-amber-900 dark:bg-amber-950/50 dark:text-amber-100">
              <p className="font-bold">{duplicate.product ? t('manual.duplicateInCount') : t('manual.duplicateInCatalog')}</p>
              <p className="text-lg font-semibold">{duplicate.product?.name ?? existing?.name ?? duplicate.barcode}</p>
              {existing ? (
                <p className="text-sm">
                  <bdi className="ltr-isolate">{unitText(existing.unitLabel)}</bdi> · {priceText(existing.priceAgorot)}
                </p>
              ) : null}
              <p className="text-sm">
                {t('form.barcode')}: <span className="ltr-isolate font-mono">{duplicate.barcode}</span>
              </p>
              <div className="flex flex-wrap gap-2 pt-1">
                {duplicate.product && onOpenProduct ? (
                  <Button
                    onClick={() => {
                      const product = duplicate.product;
                      if (product) {
                        close();
                        onOpenProduct(product);
                      }
                    }}
                  >
                    {t('manual.openExisting')}
                  </Button>
                ) : null}
                <Button variant="secondary" onClick={() => setDuplicate(null)}>
                  {t('manual.changeBarcode')}
                </Button>
              </div>
            </div>
          ) : null}

          <CatalogItemForm
            barcodeMode="optional"
            {...(initialBarcode || initial ? { initial: { ...(initialBarcode ? { barcode: initialBarcode } : {}), ...initial } } : {})}
            notice={notice}
            submitLabel={context === 'count' ? t('manual.submitCount') : t('manual.submit')}
            onSubmit={submit}
            onCancel={close}
            submitting={submitting}
            error={error}
          />
        </div>
      ) : null}
    </Sheet>
  );
}
