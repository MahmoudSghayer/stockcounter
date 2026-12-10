/**
 * The fixed phone address. The server answers `<name>.local` over multicast DNS (mDNS) with the PC's current LAN address, so
 * phones open `http://<name>.local` whatever IP the router hands out today. Settings: `network.name`, `network.mdnsEnabled`.
 */

/** `extramarket` → `extramarket.local`. */
export function mdnsHostname(name: string): string {
  return `${name.trim().toLowerCase()}.local`;
}

/**
 * - `off`      the switch is off (phones use the IP address)
 * - `starting` probing the name on the network (about a second)
 * - `running`  the name is answered
 * - `conflict` another device on the network already answers this name: nothing is answered until it goes away
 * - `error`    the responder could not start (see `detail`)
 * - `no-network` no Wi-Fi / Ethernet address at the moment
 */
export type MdnsState = 'off' | 'starting' | 'running' | 'conflict' | 'error' | 'no-network';

/** `GET /api/settings/network` (admin only). */
export interface NetworkStatusResponse {
  /** The label (`extramarket`) and the full name (`extramarket.local`). */
  name: string;
  hostname: string;
  enabled: boolean;
  mdns: {
    state: MdnsState;
    /** A human-readable reason for `conflict` / `error`; otherwise null. */
    detail: string | null;
    /** The other device's address when `state` is `conflict`. */
    conflictWith: string | null;
  };
  /** The PC's current LAN addresses (Wi-Fi / Ethernet). */
  ips: Array<{ name: string; address: string }>;
  /** What phones open: the name first (null when the name is not being answered), then the IP fallbacks. */
  phoneUrls: { name: string | null; ips: string[] };
  /** Whether the server certificate names the host (null: no HTTPS configured or the certificate could not be read). */
  certificateNamesHost: boolean | null;
  httpsPort: number | null;
}

/** What the public `/api/health` adds when the network name is configured, for the first-time help screen. */
export interface HealthNetworkInfo {
  /** `extramarket.local` while it is answered, else null. */
  host: string | null;
  /** The PC's current LAN addresses (the fallback to type when the name does not open). */
  ips: string[];
  /** The plain-HTTP phone port (80 → the address needs no `:port`). */
  httpPort: number | null;
}
