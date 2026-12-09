/**
 * Random v4 UUID. `crypto.randomUUID()` only exists in secure contexts (HTTPS / localhost),
 * but `getRandomValues` works everywhere, including plain-HTTP LAN addresses during development.
 */
export function randomId(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const STORAGE_KEY = 'sc.deviceId';
let memoryFallback: string | null = null;

/** Stable per-browser id sent as `X-Device-Id` (informational: shown in audit rows and login sessions). */
export function getDeviceId(): string {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (stored) return stored;
    const created = randomId();
    localStorage.setItem(STORAGE_KEY, created);
    return created;
  } catch {
    memoryFallback ??= randomId();
    return memoryFallback;
  }
}

/** Idempotency key for ONE user action. Reuse it only when retrying that same action. */
export function newClientOpId(): string {
  return randomId();
}
