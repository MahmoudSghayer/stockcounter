import { normalizeGtin } from '@stockcounter/shared';
import { HttpStatusError, httpGet, readTextLimited, withRetry } from '../net/http.js';
import type { ReferenceRecord } from '../store.js';
import { upsertRecords } from '../store.js';
import type { ImportContext, ImportResult, SourceImporter } from '../sync/types.js';
import { ImportError } from '../sync/types.js';
import { parseCsvObjects } from './csv.js';
import { createRobotsGuard } from './robots.js';

/**
 * BarcodeOfIsrael community export (free, no key): one CSV of the community layer, which is a mirror of
 * Open Food Facts records sold in Israel. The site's "sources and rights" page (read 2026-12-07) states that
 * the data is open under ODbL 1.0 with images under CC BY-SA 3.0, offers it for download ("הורדת הנתונים
 * הפתוחים") and keeps supplier data and commercial media OUT of this export. Attribution is shown in the app.
 * Columns: barcode,name,brand,category,quantity,source_url,license,image_url,image_license,original_source,...
 * The records overlap Open Food Facts; lookups drop a BarcodeOfIsrael hit that repeats an Open Food Facts name.
 */

export const BOI_EXPORT_URL = 'https://barcodeofisrael.co.il/api/export?layer=community';
const MAX_EXPORT_BYTES = 40 * 1024 * 1024;
const BATCH_SIZE = 1000;
const HEBREW_LETTER = /[א-ת]/u;

/** One CSV row → a reference row, or null (invalid barcode, no name, a record that is not open data). */
export function boiRowToRecord(row: Record<string, string>, now: Date): ReferenceRecord | null {
  const license = (row.license ?? '').trim();
  if (license !== '' && !/odbl/i.test(license)) return null; // only open (ODbL) records belong in the local table
  const gtin = normalizeGtin(row.barcode ?? '');
  if (gtin === null) return null;
  const name = (row.name ?? '').replace(/\s+/g, ' ').trim();
  if (name === '') return null;
  const brand = (row.brand ?? '').trim();
  const size = (row.quantity ?? '').trim();
  return {
    gtin,
    nameHe: HEBREW_LETTER.test(name) ? name : null,
    nameEn: HEBREW_LETTER.test(name) ? null : name,
    brand: brand === '' ? null : brand,
    sizeText: size === '' ? null : size,
    sourceUpdatedAt: now,
  };
}

export function createBoiExportImporter(options: { url?: string } = {}): SourceImporter {
  const url = options.url ?? BOI_EXPORT_URL;
  return {
    id: 'BARCODE_OF_ISRAEL',
    minIntervalHours: 24,
    isConfigured: () => true,

    async run(ctx: ImportContext): Promise<ImportResult> {
      ctx.progress({ phase: 'LISTING', message: 'robots.txt' });
      await createRobotsGuard(ctx.fetchImpl, ctx.signal).assertAllowed(url);

      ctx.progress({ phase: 'DOWNLOADING', message: 'BarcodeOfIsrael community export' });
      const csv = await withRetry(
        async () => {
          const response = await httpGet(ctx.fetchImpl, url, {
            timeoutMs: 90_000,
            headers: { Accept: 'text/csv' },
            signal: ctx.signal,
          });
          if (!response.ok) {
            await response.body?.cancel().catch(() => undefined);
            throw new HttpStatusError(response.status, url);
          }
          return readTextLimited(response, MAX_EXPORT_BYTES);
        },
        { attempts: 3, delayMs: ctx.pauseMs * 2, signal: ctx.signal },
      );
      const rows = parseCsvObjects(csv);
      if (rows.length === 0 || !('barcode' in (rows[0] ?? {}))) {
        throw new ImportError('The BarcodeOfIsrael export has no barcode column: the export format changed');
      }

      ctx.progress({ phase: 'IMPORTING', total: rows.length, processed: 0, imported: 0 });
      const now = ctx.now();
      const records: ReferenceRecord[] = [];
      let skipped = 0;
      for (const row of rows) {
        const record = boiRowToRecord(row, now);
        if (record === null) skipped += 1;
        else records.push(record);
      }
      let written = 0;
      for (let i = 0; i < records.length; i += BATCH_SIZE) {
        if (ctx.signal.aborted) throw new Error('Sync cancelled');
        written += await upsertRecords(ctx.prisma, 'BARCODE_OF_ISRAEL', records.slice(i, i + BATCH_SIZE), ctx.stamp);
        ctx.progress({ processed: Math.min(rows.length, i + BATCH_SIZE), imported: written });
      }
      if (written === 0) {
        throw new ImportError('The BarcodeOfIsrael export held no usable rows: refusing to replace the table with nothing');
      }
      return {
        complete: true,
        meta: { url, rows: rows.length, written, skippedInvalid: skipped, license: 'ODbL-1.0', downloadedBytes: Buffer.byteLength(csv) },
      };
    },
  };
}
