import { networkInterfaces } from 'node:os';
import { mdnsHostname } from '@stockcounter/shared';
import type { HealthNetworkInfo, MdnsState } from '@stockcounter/shared';
import { listLanInterfaces } from '../certs/lan.js';
import type { InterfaceMap, LanAddress } from '../certs/lan.js';
import { getSetting } from '../db/app-settings.js';
import type { Db } from '../db/types.js';
import { MdnsResponder } from './mdns-responder.js';
import type { MdnsResponderOptions, MdnsStatus } from './mdns-responder.js';

/** How often the settings and the PC's addresses are looked at. */
export const NETWORK_TICK_MS = 10_000;

export interface NetworkNameOptions {
  db: Db;
  httpsPort: number;
  log: (message: string) => void;
  /** Called after the NAME changed (the certificate must name the new one). */
  onNameChanged?: (hostname: string) => void;
  interfaces?: () => InterfaceMap;
  responder?: Pick<MdnsResponder, 'configure' | 'refresh' | 'stop' | 'status' | 'addresses'>;
  responderOptions?: Partial<MdnsResponderOptions>;
}

/**
 * The fixed phone address `http://<name>.local`: reads the two settings (`network.name`, `network.mdnsEnabled`), keeps the mDNS
 * responder in line with them and with the PC's addresses, and tells the rest of the server what the name is (certificate, origin
 * check, CSP, "PHONES open" log, the Settings status).
 */
export class NetworkNameService {
  private name = 'extramarket';
  private enabled = true;
  private phonePort: number | null = null;
  private timer: NodeJS.Timeout | null = null;
  private readonly responder: NonNullable<NetworkNameOptions['responder']>;
  private readonly interfaces: () => InterfaceMap;

  constructor(private readonly options: NetworkNameOptions) {
    this.interfaces = options.interfaces ?? (() => networkInterfaces());
    this.responder =
      options.responder ?? new MdnsResponder({ log: options.log, interfaces: this.interfaces, ...options.responderOptions });
  }

  /** Read the settings (before the certificate is checked: it must name the right host). Never throws. */
  async load(): Promise<void> {
    try {
      this.name = await getSetting(this.options.db, 'network.name');
      this.enabled = await getSetting(this.options.db, 'network.mdnsEnabled');
    } catch (error) {
      this.options.log(`[network] cannot read the network settings, using the defaults: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** `extramarket.local` (the certificate names it whether or not it is being answered). */
  hostname(): string {
    return mdnsHostname(this.name);
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  /** The plain-HTTP port phones use, once it is bound (80 → no `:port` in the address). */
  setPhonePort(port: number | null): void {
    this.phonePort = port;
  }

  getPhonePort(): number | null {
    return this.phonePort;
  }

  /** The browser origins of the name: for the Socket.IO origin check and the CSP. */
  origins(): string[] {
    const host = this.hostname();
    const out = [`https://${host}:${this.options.httpsPort}`, `http://${host}`];
    if (this.phonePort !== null && this.phonePort !== 80) out.push(`http://${host}:${this.phonePort}`);
    return out;
  }

  mdnsStatus(): MdnsStatus {
    return this.responder.status();
  }

  /** LAN addresses right now (adapter name + address). */
  lanAddresses(): LanAddress[] {
    return listLanInterfaces(this.interfaces()).map(({ name, address }) => ({ name, address }));
  }

  /** What the phones open: the name first (only while it is answered), then the IP addresses. */
  phoneUrls(): { name: string | null; ips: string[] } {
    const suffix = this.phonePort === null || this.phonePort === 80 ? '' : `:${this.phonePort}`;
    const state: MdnsState = this.mdnsStatus().state;
    return {
      name: this.enabled && (state === 'running' || state === 'starting') ? `http://${this.hostname()}${suffix}` : null,
      ips: this.lanAddresses().map((a) => `http://${a.address}${suffix}`),
    };
  }

  /** For the public `/api/health` (the first-time help screen). */
  healthInfo(): HealthNetworkInfo {
    const state = this.mdnsStatus().state;
    return {
      host: this.enabled && (state === 'running' || state === 'starting') ? this.hostname() : null,
      ips: this.lanAddresses().map((a) => a.address),
      httpPort: this.phonePort,
    };
  }

  /** Start answering (after the listeners are up) and keep following the settings and the PC's addresses. */
  async start(): Promise<void> {
    await this.refresh();
    this.timer = setInterval(() => void this.refresh(), NETWORK_TICK_MS);
    this.timer.unref();
  }

  /** Re-read the settings and apply them. Called after a settings change and by the timer. Never throws. */
  async refresh(): Promise<void> {
    try {
      const before = this.hostname();
      await this.load();
      if (this.hostname() !== before) {
        this.options.log(`[network] the network name is now ${this.hostname()}`);
        this.options.onNameChanged?.(this.hostname());
      }
      await this.responder.configure(this.enabled ? this.hostname() : null);
      await this.responder.refresh();
    } catch (error) {
      this.options.log(`[network] ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.responder.stop();
  }
}
