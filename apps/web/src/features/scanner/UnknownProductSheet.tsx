import type { ProductDto, ScanMethod, ScanUnknownResponse } from '@stockcounter/shared';
import { NewProductSheet } from '../catalog/NewProductSheet';

export interface UnknownProductSheetProps {
  scan: ScanUnknownResponse;
  method: ScanMethod;
  onClose: () => void;
  /** The product (new, or the one the barcode was linked to) and the barcode that identifies it: next comes the quantity step. */
  onCreated: (result: { product: ProductDto; barcode: string }) => void;
}

/**
 * The unknown-barcode step of the count scanner. It is the SAME new-product form as in Catalog mode and behind the "+" button
 * (`NewProductSheet`): name, unit of measure and consumer price are required, suggestions (the shop's catalog, an earlier count,
 * reference data) fill the name, and nothing is saved until all three fields are filled. Saving creates the product in the
 * active count AND in the shop's catalog, then hands over to the quantity step.
 */
export function UnknownProductSheet({ scan, method, onClose, onCreated }: UnknownProductSheetProps) {
  return (
    <NewProductSheet
      barcode={scan.barcode}
      method={method}
      context="count"
      suggestions={scan.suggestions}
      onClose={onClose}
      onSaved={({ item, product }) => {
        if (product) onCreated({ product, barcode: item.barcode });
      }}
      onOpenExisting={(product, barcode) => onCreated({ product, barcode })}
    />
  );
}
