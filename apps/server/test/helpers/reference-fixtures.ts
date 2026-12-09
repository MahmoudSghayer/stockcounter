import { deflateRawSync, gzipSync } from 'node:zlib';
import type { FetchLike } from '../../src/modules/reference/net/http.js';

/** Small builders for the reference-data tests: price-file XML, containers, and an offline `fetch`. */

export interface FixtureItem {
  code: string;
  name?: string;
  manufacturer?: string;
  quantity?: string;
  unit?: string;
  price?: string;
  weighted?: string;
  updated?: string;
}

export function itemXml(item: FixtureItem): string {
  return [
    '<Item>',
    `<PriceUpdateTime>${item.updated ?? '2026-12-01T06:00:00'}</PriceUpdateTime>`,
    `<ItemCode>${item.code}</ItemCode>`,
    '<ItemType>1</ItemType>',
    `<ItemName>${item.name ?? ''}</ItemName>`,
    `<ManufactureName>${item.manufacturer ?? ''}</ManufactureName>`,
    `<UnitQty>${item.unit ?? ''}</UnitQty>`,
    `<Quantity>${item.quantity ?? ''}</Quantity>`,
    `<bIsWeighted>${item.weighted ?? '0'}</bIsWeighted>`,
    `<ItemPrice>${item.price ?? ''}</ItemPrice>`,
    '<ItemStatus />',
    '</Item>',
  ].join('');
}

export function priceFullXml(items: FixtureItem[], declaration = ''): string {
  return `${declaration}<Root><ChainID>7290000000000</ChainID><StoreID>001</StoreID><Items>${items.map(itemXml).join('')}</Items></Root>`;
}

export const gz = (data: string | Buffer): Buffer => gzipSync(typeof data === 'string' ? Buffer.from(data, 'utf8') : data);

export function utf16le(text: string, bom = true): Buffer {
  const body = Buffer.from(text, 'utf16le');
  return bom ? Buffer.concat([Buffer.from([0xff, 0xfe]), body]) : body;
}

export function utf16be(text: string, bom = true): Buffer {
  const le = Buffer.from(text, 'utf16le');
  const be = Buffer.alloc(le.length);
  for (let i = 0; i + 1 < le.length; i += 2) {
    be[i] = le[i + 1] ?? 0;
    be[i + 1] = le[i] ?? 0;
  }
  return bom ? Buffer.concat([Buffer.from([0xfe, 0xff]), be]) : be;
}

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buf) {
    crc ^= byte;
    for (let i = 0; i < 8; i += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** A minimal zip writer (stored or deflated entries): enough for the reader's tests. */
export function makeZip(entries: Array<{ name: string; data: Buffer; method?: 0 | 8 }>): Buffer {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const method = entry.method ?? 8;
    const name = Buffer.from(entry.name, 'utf8');
    const payload = method === 8 ? deflateRawSync(entry.data) : entry.data;
    const crc = crc32(entry.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, payload);
    const head = Buffer.alloc(46);
    head.writeUInt32LE(0x02014b50, 0);
    head.writeUInt16LE(20, 4);
    head.writeUInt16LE(20, 6);
    head.writeUInt16LE(0x0800, 8);
    head.writeUInt16LE(method, 10);
    head.writeUInt32LE(crc, 16);
    head.writeUInt32LE(payload.length, 20);
    head.writeUInt32LE(entry.data.length, 24);
    head.writeUInt16LE(name.length, 28);
    head.writeUInt32LE(offset, 42);
    central.push(head, name);
    offset += 30 + name.length + payload.length;
  }
  const centralBuffer = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuffer.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuffer, end]);
}

/** A valid EAN-13 from its first 12 digits (GS1 check digit appended). */
export function gtin13(first12: string): string {
  if (!/^\d{12}$/.test(first12)) throw new Error('need 12 digits');
  let sum = 0;
  for (let i = 0; i < 12; i += 1) sum += Number(first12[i]) * (i % 2 === 0 ? 1 : 3);
  return `${first12}${(10 - (sum % 10)) % 10}`;
}

/** A clock the tests control: `sleep` advances it instead of waiting. */
export interface TestClock {
  now(): number;
  sleep(ms: number): Promise<void>;
  advance(ms: number): void;
}

export function createTestClock(startIso: string): TestClock {
  let current = Date.parse(startIso);
  return {
    now: () => current,
    sleep: (ms) => {
      current += ms;
      return Promise.resolve();
    },
    advance: (ms) => {
      current += ms;
    },
  };
}

export interface RecordedCall {
  url: string;
  headers: Record<string, string>;
}

export interface FakeFetch {
  fetch: FetchLike;
  calls: RecordedCall[];
}

/**
 * An offline `fetch`. The handler gets the parsed URL and returns a Response, or throws to simulate a network
 * failure. Every call is recorded (URL + lower-cased request headers), so tests can assert the User-Agent,
 * the API key header, the number of requests and that a host was never contacted.
 */
export function createFakeFetch(handler: (url: URL, init: RequestInit) => Response | Promise<Response>): FakeFetch {
  const calls: RecordedCall[] = [];
  const fetchImpl: FetchLike = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.href);
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries((init.headers ?? {}) as Record<string, string>)) headers[key.toLowerCase()] = value;
    calls.push({ url: url.href, headers });
    return handler(url, init);
  };
  return { fetch: fetchImpl, calls };
}

export function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

export function bytesResponse(body: Buffer, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(new Uint8Array(body), { status, headers });
}

/** The error `fetch` throws when the machine is offline. */
export function offlineError(): TypeError {
  const error = new TypeError('fetch failed');
  (error as TypeError & { cause?: unknown }).cause = Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' });
  return error;
}
