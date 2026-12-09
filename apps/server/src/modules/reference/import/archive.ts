import { createReadStream } from 'node:fs';
import { open, readFile, stat } from 'node:fs/promises';
import { basename } from 'node:path';
import { Readable, pipeline } from 'node:stream';
import { createGunzip, createInflateRaw } from 'node:zlib';

/**
 * Opens a downloaded price file whatever its container is: gzip (the usual `.gz`), zip (some portals),
 * or a bare XML file. The container is decided by the first bytes, not by the file name (portals are not
 * consistent). Everything is streamed except the zip central directory, and a decompression cap stops a
 * decompression bomb from filling the disk or memory.
 */

export interface ArchiveEntry {
  /** The inner file name (or the downloaded file's name for gzip/raw). */
  name: string;
  stream: AsyncIterable<Uint8Array>;
}

export interface ArchiveOptions {
  /** Maximum decompressed bytes read from one entry. */
  maxUncompressedBytes?: number;
  /** Maximum size of a zip file read into memory. */
  maxZipBytes?: number;
}

const DEFAULT_MAX_UNCOMPRESSED = 600 * 1024 * 1024;
const DEFAULT_MAX_ZIP = 128 * 1024 * 1024;

export type ContainerKind = 'gzip' | 'zip' | 'raw';

export function detectContainer(head: Uint8Array): ContainerKind {
  if (head[0] === 0x1f && head[1] === 0x8b) return 'gzip';
  if (head[0] === 0x50 && head[1] === 0x4b && (head[2] === 0x03 || head[2] === 0x05)) return 'zip';
  return 'raw';
}

async function readHead(filePath: string): Promise<Buffer> {
  const handle = await open(filePath, 'r');
  try {
    const buffer = Buffer.alloc(8);
    const { bytesRead } = await handle.read(buffer, 0, 8, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

/** Fail the iteration (instead of reading on) once `max` bytes have gone by. */
export async function* capBytes(source: AsyncIterable<Uint8Array>, max: number): AsyncGenerator<Uint8Array> {
  let total = 0;
  for await (const chunk of source) {
    total += chunk.byteLength;
    if (total > max) throw new Error(`Decompressed data is larger than ${max} bytes; refusing to read on`);
    yield chunk;
  }
}

// --- zip -------------------------------------------------------------------

export interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;

/** Entries of a (non-zip64, unencrypted) zip from its central directory. */
export function readZipEntries(zip: Buffer): ZipEntry[] {
  let eocd = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 0xffff); i -= 1) {
    if (zip.readUInt32LE(i) === EOCD_SIGNATURE) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('Not a zip file (no end-of-central-directory record)');
  const count = zip.readUInt16LE(eocd + 10);
  const directoryOffset = zip.readUInt32LE(eocd + 16);
  if (count === 0xffff || directoryOffset === 0xffffffff) throw new Error('Zip64 archives are not supported');

  const entries: ZipEntry[] = [];
  let pos = directoryOffset;
  for (let i = 0; i < count; i += 1) {
    if (pos + 46 > zip.length || zip.readUInt32LE(pos) !== CENTRAL_SIGNATURE) throw new Error('Corrupt zip central directory');
    const flags = zip.readUInt16LE(pos + 8);
    if ((flags & 1) !== 0) throw new Error('Encrypted zip entries are not supported');
    const nameLength = zip.readUInt16LE(pos + 28);
    const extraLength = zip.readUInt16LE(pos + 30);
    const commentLength = zip.readUInt16LE(pos + 32);
    entries.push({
      name: zip.toString('utf8', pos + 46, pos + 46 + nameLength),
      method: zip.readUInt16LE(pos + 10),
      compressedSize: zip.readUInt32LE(pos + 20),
      uncompressedSize: zip.readUInt32LE(pos + 24),
      localHeaderOffset: zip.readUInt32LE(pos + 42),
    });
    pos += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

/** The (still compressed) bytes of one entry. */
export function zipEntryData(zip: Buffer, entry: ZipEntry): Buffer {
  const offset = entry.localHeaderOffset;
  if (offset + 30 > zip.length || zip.readUInt32LE(offset) !== LOCAL_SIGNATURE) throw new Error('Corrupt zip local header');
  const start = offset + 30 + zip.readUInt16LE(offset + 26) + zip.readUInt16LE(offset + 28);
  const end = start + entry.compressedSize;
  if (end > zip.length) throw new Error('Corrupt zip entry (data runs past the end of the file)');
  return zip.subarray(start, end);
}

function zipEntryStream(zip: Buffer, entry: ZipEntry): AsyncIterable<Uint8Array> {
  const data = zipEntryData(zip, entry);
  if (entry.method === 0) return Readable.from([data]);
  if (entry.method === 8) {
    const inflate = createInflateRaw();
    return pipeline(Readable.from([data]), inflate, () => undefined);
  }
  throw new Error(`Unsupported zip compression method ${entry.method}`);
}

// --- public ----------------------------------------------------------------

/** Every XML payload inside a downloaded file, as streams of decompressed bytes. */
export async function* openPriceFile(filePath: string, options: ArchiveOptions = {}): AsyncGenerator<ArchiveEntry> {
  const maxOut = options.maxUncompressedBytes ?? DEFAULT_MAX_UNCOMPRESSED;
  const baseName = basename(filePath);
  const kind = detectContainer(await readHead(filePath));

  if (kind === 'gzip') {
    const out = pipeline(createReadStream(filePath), createGunzip(), () => undefined);
    yield { name: baseName.replace(/\.gz$/i, ''), stream: capBytes(out, maxOut) };
    return;
  }

  if (kind === 'zip') {
    const size = (await stat(filePath)).size;
    if (size > (options.maxZipBytes ?? DEFAULT_MAX_ZIP)) throw new Error('Zip file is too large to read');
    const zip = await readFile(filePath);
    for (const entry of readZipEntries(zip)) {
      if (entry.name.endsWith('/') || entry.uncompressedSize === 0) continue;
      yield { name: entry.name, stream: capBytes(zipEntryStream(zip, entry), maxOut) };
    }
    return;
  }

  yield { name: baseName, stream: capBytes(createReadStream(filePath), maxOut) };
}
