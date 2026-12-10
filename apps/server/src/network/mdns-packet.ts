/**
 * The few bytes of multicast DNS (RFC 6762) the name responder needs: read the questions and the A / AAAA answers of a
 * packet, and write the answer for `<name>.local` (an A record per LAN address, plus an NSEC record that says "no AAAA", so a
 * phone that asks for both does not wait for an IPv6 answer that will never come).
 */

export const TYPE_A = 1;
export const TYPE_AAAA = 28;
export const TYPE_NSEC = 47;
export const TYPE_ANY = 255;
/** Class IN with the "cache flush" bit (the record is the ONLY truth for this name: replaces what phones remember). */
const CLASS_IN_FLUSH = 0x8001;

export interface MdnsQuestion {
  name: string;
  type: number;
  /** The class without the top "unicast response requested" bit. */
  cls: number;
  /** The querier asked for a unicast answer (QU bit). */
  unicast: boolean;
}

export interface MdnsRecord {
  name: string;
  type: number;
  ttl: number;
  /** Dotted address for A records, else null. */
  address: string | null;
}

export interface MdnsMessage {
  id: number;
  response: boolean;
  questions: MdnsQuestion[];
  /** Answer, authority and additional records together (a conflicting answer may be in any of them). */
  records: MdnsRecord[];
}

/** `Foo.Local.` → `foo.local` (names are case-insensitive). */
export function normalizeName(name: string): string {
  return name.toLowerCase().replace(/\.$/, '');
}

function readName(buf: Buffer, start: number): { name: string; next: number } {
  const labels: string[] = [];
  let offset = start;
  let next = -1;
  for (let hops = 0; hops < 64; hops++) {
    if (offset >= buf.length) throw new RangeError('name runs past the packet');
    const length = buf[offset]!;
    if (length === 0) {
      return { name: labels.join('.'), next: next === -1 ? offset + 1 : next };
    }
    if ((length & 0xc0) === 0xc0) {
      if (offset + 1 >= buf.length) throw new RangeError('bad name pointer');
      if (next === -1) next = offset + 2;
      offset = ((length & 0x3f) << 8) | buf[offset + 1]!;
      continue;
    }
    if ((length & 0xc0) !== 0 || offset + 1 + length > buf.length) throw new RangeError('bad label');
    labels.push(buf.toString('latin1', offset + 1, offset + 1 + length));
    offset += 1 + length;
  }
  throw new RangeError('name pointer loop');
}

/** Parse a packet. Returns null for anything that is not well-formed DNS (such packets are simply ignored). */
export function parseMessage(buf: Buffer): MdnsMessage | null {
  try {
    if (buf.length < 12) return null;
    const flags = buf.readUInt16BE(2);
    const counts = [buf.readUInt16BE(4), buf.readUInt16BE(6), buf.readUInt16BE(8), buf.readUInt16BE(10)] as const;
    // A real packet is far smaller; this only stops a forged count from looping.
    if (counts.some((c) => c > 200)) return null;
    let offset = 12;
    const questions: MdnsQuestion[] = [];
    for (let i = 0; i < counts[0]; i++) {
      const { name, next } = readName(buf, offset);
      if (next + 4 > buf.length) return null;
      const type = buf.readUInt16BE(next);
      const cls = buf.readUInt16BE(next + 2);
      questions.push({ name: normalizeName(name), type, cls: cls & 0x7fff, unicast: (cls & 0x8000) !== 0 });
      offset = next + 4;
    }
    const records: MdnsRecord[] = [];
    const recordCount = counts[1] + counts[2] + counts[3];
    for (let i = 0; i < recordCount; i++) {
      const { name, next } = readName(buf, offset);
      if (next + 10 > buf.length) return null;
      const type = buf.readUInt16BE(next);
      const ttl = buf.readUInt32BE(next + 4);
      const rdLength = buf.readUInt16BE(next + 8);
      const dataStart = next + 10;
      if (dataStart + rdLength > buf.length) return null;
      const address = type === TYPE_A && rdLength === 4 ? `${buf[dataStart]}.${buf[dataStart + 1]}.${buf[dataStart + 2]}.${buf[dataStart + 3]}` : null;
      records.push({ name: normalizeName(name), type, ttl, address });
      offset = dataStart + rdLength;
    }
    return { id: buf.readUInt16BE(0), response: (flags & 0x8000) !== 0, questions, records };
  } catch {
    return null;
  }
}

/** The name in DNS wire form. Throws for a label that is empty or longer than 63 bytes. */
export function encodeName(name: string): Buffer {
  const parts: Buffer[] = [];
  for (const label of normalizeName(name).split('.')) {
    const bytes = Buffer.from(label, 'latin1');
    if (bytes.length === 0 || bytes.length > 63) throw new RangeError(`bad DNS label "${label}"`);
    parts.push(Buffer.from([bytes.length]), bytes);
  }
  parts.push(Buffer.from([0]));
  return Buffer.concat(parts);
}

function header(id: number, flags: number, questions: number, answers: number, additional: number): Buffer {
  const buf = Buffer.alloc(12);
  buf.writeUInt16BE(id, 0);
  buf.writeUInt16BE(flags, 2);
  buf.writeUInt16BE(questions, 4);
  buf.writeUInt16BE(answers, 6);
  buf.writeUInt16BE(0, 8);
  buf.writeUInt16BE(additional, 10);
  return buf;
}

function resourceRecord(name: Buffer, type: number, cls: number, ttl: number, data: Buffer): Buffer {
  const fixed = Buffer.alloc(10);
  fixed.writeUInt16BE(type, 0);
  fixed.writeUInt16BE(cls, 2);
  fixed.writeUInt32BE(ttl, 4);
  fixed.writeUInt16BE(data.length, 8);
  return Buffer.concat([name, fixed, data]);
}

function aRecord(name: Buffer, address: string, ttl: number, cls: number): Buffer {
  return resourceRecord(name, TYPE_A, cls, ttl, Buffer.from(address.split('.').map(Number)));
}

/** NSEC "this name has an A record and nothing else": the negative answer for AAAA. */
function nsecRecord(name: Buffer, ttl: number, cls: number): Buffer {
  // next domain name = the name itself; type bitmap: window 0, 1 byte long, only bit 1 (A) set.
  return resourceRecord(name, TYPE_NSEC, cls, ttl, Buffer.concat([name, Buffer.from([0x00, 0x01, 0x40])]));
}

export interface AnswerOptions {
  hostname: string;
  /** The A records to give (one per address of the interface). */
  addresses: readonly string[];
  /** 120 s is the mDNS default for host records; 0 is a "goodbye". */
  ttl: number;
  /**
   * `a`: A records for the name, plus the NSEC for AAAA in the additional section.
   * `aaaa`: the question was for AAAA: only the NSEC, in the answer section.
   */
  kind?: 'a' | 'aaaa';
  /** A plain unicast DNS resolver (not mDNS) asked from another port: echo its id and question, no cache-flush bit, short TTL. */
  legacy?: { id: number; question: MdnsQuestion };
}

/** One response packet for `<name>.local`. */
export function buildAnswer(options: AnswerOptions): Buffer {
  const name = encodeName(options.hostname);
  const kind = options.kind ?? 'a';
  const legacy = options.legacy;
  const cls = legacy ? 1 : CLASS_IN_FLUSH;
  const ttl = legacy ? Math.min(options.ttl, 10) : options.ttl;
  const flags = 0x8400; // response + authoritative
  const answers: Buffer[] = [];
  const additional: Buffer[] = [];
  if (kind === 'aaaa') {
    answers.push(nsecRecord(name, ttl, cls));
  } else {
    for (const address of options.addresses) answers.push(aRecord(name, address, ttl, cls));
    if (!legacy && options.addresses.length > 0) additional.push(nsecRecord(name, ttl, cls));
  }
  const parts: Buffer[] = [header(legacy?.id ?? 0, flags, legacy ? 1 : 0, answers.length, additional.length)];
  if (legacy) {
    const q = Buffer.alloc(4);
    q.writeUInt16BE(legacy.question.type, 0);
    q.writeUInt16BE(legacy.question.cls, 2);
    parts.push(encodeName(legacy.question.name), q);
  }
  return Buffer.concat([...parts, ...answers, ...additional]);
}

/** A probe: "does anybody have this name?" (type ANY, with the unicast-response bit, as RFC 6762 section 8.1 asks). */
export function buildProbe(hostname: string): Buffer {
  const q = Buffer.alloc(4);
  q.writeUInt16BE(TYPE_ANY, 0);
  q.writeUInt16BE(0x8001, 2);
  return Buffer.concat([header(0, 0, 1, 0, 0), encodeName(hostname), q]);
}
