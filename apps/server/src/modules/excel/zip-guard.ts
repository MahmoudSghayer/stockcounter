import { Errors } from '../../errors.js';

/**
 * An .xlsx file is a ZIP archive. A tiny upload can inflate to gigabytes (a "zip bomb"), so before ExcelJS
 * unpacks anything we read the ZIP's central directory (no inflating) and refuse archives that declare too much.
 */

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const MAX_ENTRIES = 500;
const MAX_ENTRY_BYTES = 60 * 1024 * 1024;
const MAX_TOTAL_BYTES = 120 * 1024 * 1024;

function invalid(reason: string): never {
  throw Errors.badRequest('The file is not a valid .xlsx workbook', { code: 'INVALID_FILE', reason });
}

/** Throws a 400 `BAD_REQUEST` (details.code `INVALID_FILE`) unless the buffer looks like a sane .xlsx archive. */
export function assertSafeXlsx(buffer: Buffer): void {
  if (buffer.length < 22 || buffer.readUInt32LE(0) !== 0x04034b50) invalid('not a ZIP archive (an .xlsx file starts with PK)');

  // The end-of-central-directory record is in the last 22 + 65535 bytes.
  let eocd = -1;
  const lowest = Math.max(0, buffer.length - 22 - 0xffff);
  for (let i = buffer.length - 22; i >= lowest; i -= 1) {
    if (buffer.readUInt32LE(i) === EOCD_SIGNATURE) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) invalid('the ZIP directory is missing or damaged');

  const entryCount = buffer.readUInt16LE(eocd + 10);
  const directoryOffset = buffer.readUInt32LE(eocd + 16);
  if (entryCount === 0xffff || directoryOffset === 0xffffffff) invalid('ZIP64 archives are not accepted');
  if (entryCount === 0 || entryCount > MAX_ENTRIES) invalid(`unexpected number of parts (${entryCount})`);

  let offset = directoryOffset;
  let total = 0;
  for (let i = 0; i < entryCount; i += 1) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== CENTRAL_SIGNATURE) invalid('the ZIP directory is damaged');
    const uncompressed = buffer.readUInt32LE(offset + 24);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    if (uncompressed > MAX_ENTRY_BYTES) invalid('a part of the workbook is far too large');
    total += uncompressed;
    if (total > MAX_TOTAL_BYTES) invalid('the workbook would unpack to far too much data');
    offset += 46 + nameLength + extraLength + commentLength;
  }
}
