import dgram from 'node:dgram';
import { networkInterfaces } from 'node:os';
import type { MdnsState } from '@stockcounter/shared';
import { listLanInterfaces, sameSubnet } from '../certs/lan.js';
import type { InterfaceMap, LanInterface } from '../certs/lan.js';
import { TYPE_A, TYPE_AAAA, TYPE_ANY, buildAnswer, buildProbe, normalizeName, parseMessage } from './mdns-packet.js';
import type { MdnsQuestion, MdnsRecord } from './mdns-packet.js';

export const MDNS_PORT = 5353;
export const MDNS_GROUP = '224.0.0.251';
/** TTL of the host records (RFC 6762 default for host names). */
const RECORD_TTL = 120;
/** The same answer is not multicast twice on one interface within this time: the first one reached everybody. */
const MULTICAST_SPACING_MS = 200;

/** The part of a UDP socket the responder uses (a real `dgram.Socket` fits; tests pass a fake). */
export interface MdnsSocket {
  on(event: 'message', listener: (msg: Buffer, rinfo: { address: string; port: number }) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  bind(port: number, address: string, callback: () => void): unknown;
  addMembership(group: string, iface: string): void;
  dropMembership(group: string, iface: string): void;
  setMulticastInterface(iface: string): void;
  setMulticastTTL(ttl: number): void;
  setMulticastLoopback(flag: boolean): void;
  send(msg: Buffer, port: number, address: string, callback: (error: Error | null) => void): void;
  close(callback?: () => void): void;
}

export interface MdnsStatus {
  state: MdnsState;
  /** The name being answered (`extramarket.local`), null while off. */
  hostname: string | null;
  detail: string | null;
  conflictWith: string | null;
}

export interface MdnsTiming {
  /** How many probes before the name is claimed, and the gap between them (RFC 6762: 3 probes, 250 ms). */
  probeCount: number;
  probeIntervalMs: number;
  /** Gap between the two announcements after the name is claimed or the address changed. */
  announceGapMs: number;
  /** After a conflict, look again this often (the other device may have gone). */
  conflictRetryMs: number;
}

export const DEFAULT_TIMING: MdnsTiming = { probeCount: 3, probeIntervalMs: 250, announceGapMs: 1000, conflictRetryMs: 60_000 };

export interface MdnsResponderOptions {
  log: (message: string) => void;
  /** The PC's network adapters. Default: the real ones. */
  interfaces?: () => InterfaceMap;
  createSocket?: () => MdnsSocket;
  platform?: NodeJS.Platform;
  timing?: Partial<MdnsTiming>;
  now?: () => number;
}

/**
 * Port 5353 is shared with the operating system's own mDNS service (Windows' DNS client, Apple's mDNSResponder, avahi), so the
 * socket is bound with SO_REUSEADDR (and SO_REUSEPORT where it exists: macOS and Linux need it for sharing; Windows has no such flag
 * and refuses the option).
 */
function defaultSocket(platform: NodeJS.Platform): MdnsSocket {
  const options: dgram.SocketOptions & { reusePort?: boolean } = { type: 'udp4', reuseAddr: true };
  if (platform !== 'win32') options.reusePort = true;
  return dgram.createSocket(options);
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms).unref();
  });

/**
 * Answers multicast DNS questions for ONE name (`extramarket.local`) with this PC's current LAN IPv4 address(es): the phone
 * asks "who is extramarket.local?" on the Wi-Fi, and gets the address of the adapter the question came in on.
 *
 * - Before claiming the name it PROBES for it (3 questions, 250 ms apart). A device that already answers it is a conflict: nothing is
 *   answered, the state says so, and the name is probed again every minute in case that device has gone.
 * - A rival answer that shows up later does the same.
 * - `refresh()` (called every few seconds) joins/leaves the multicast group per adapter and ANNOUNCES the new address when the PC's
 *   addresses changed (the cache-flush bit makes phones forget the old one).
 * - It never touches what the operating system answers: it shares port 5353 and answers only its own name.
 */
export class MdnsResponder {
  private readonly log: (message: string) => void;
  private readonly interfaces: () => InterfaceMap;
  private readonly createSocket: () => MdnsSocket;
  private readonly timing: MdnsTiming;
  private readonly now: () => number;

  private desired: string | null = null;
  private socket: MdnsSocket | null = null;
  /** Bumped by every teardown: a probe/announce loop that sees another value stops. */
  private generation = 0;
  private lan: LanInterface[] = [];
  private signature = '';
  private joined = new Set<string>();
  private sendQueue: Promise<void> = Promise.resolve();
  private lastMulticast = new Map<string, number>();
  private conflictTimer: NodeJS.Timeout | null = null;
  private retrying = false;
  private retryRival: string | null = null;
  private current: MdnsStatus = { state: 'off', hostname: null, detail: null, conflictWith: null };

  constructor(options: MdnsResponderOptions) {
    this.log = options.log;
    this.interfaces = options.interfaces ?? (() => networkInterfaces());
    const platform = options.platform ?? process.platform;
    this.createSocket = options.createSocket ?? (() => defaultSocket(platform));
    this.timing = { ...DEFAULT_TIMING, ...options.timing };
    this.now = options.now ?? (() => Date.now());
  }

  status(): MdnsStatus {
    return { ...this.current };
  }

  /** The addresses being answered with right now. */
  addresses(): string[] {
    return this.lan.map((i) => i.address);
  }

  /** Answer `hostname` (e.g. `extramarket.local`), or nothing for null. Changing the name says goodbye to the old one first. */
  async configure(hostname: string | null): Promise<void> {
    const wanted = hostname ? normalizeName(hostname) : null;
    if (wanted === this.desired) return;
    await this.teardown(true);
    this.desired = wanted;
    if (wanted === null) {
      this.set({ state: 'off', hostname: null, detail: null, conflictWith: null });
      return;
    }
    await this.start();
  }

  /** Call every few seconds: retry a failed start, follow the PC's addresses. */
  async refresh(): Promise<void> {
    if (this.desired === null) return;
    if (this.socket === null) {
      if (this.current.state === 'error' || this.current.state === 'no-network') await this.start();
      return;
    }
    const lan = listLanInterfaces(this.interfaces());
    const signature = signatureOf(lan);
    if (signature === this.signature) return;
    this.signature = signature;
    this.lan = lan;
    if (lan.length === 0) {
      this.log(`[mdns] no network address any more: ${this.desired} is not answered until there is one`);
      this.set({ state: 'no-network', detail: 'This PC has no Wi-Fi or Ethernet address at the moment.' });
      return;
    }
    this.syncMemberships();
    if (this.current.state === 'no-network') {
      // A different network: look for the name again before answering it.
      await this.probeThenRun(this.generation, false);
    } else if (this.current.state === 'running') {
      this.log(`[mdns] addresses changed: announcing ${this.desired} = ${lan.map((i) => i.address).join(', ')}`);
      void this.announce(this.generation);
    }
  }

  async stop(): Promise<void> {
    await this.configure(null);
  }

  // --- start / stop ---------------------------------------------------------------------------------------------

  private set(patch: Partial<MdnsStatus>): void {
    this.current = { ...this.current, hostname: this.desired, detail: null, conflictWith: null, ...patch };
  }

  private async start(): Promise<void> {
    const hostname = this.desired;
    if (hostname === null) return;
    const lan = listLanInterfaces(this.interfaces());
    this.lan = lan;
    this.signature = signatureOf(lan);
    if (lan.length === 0) {
      this.set({ state: 'no-network', detail: 'This PC has no Wi-Fi or Ethernet address at the moment.', conflictWith: null });
      return;
    }
    this.set({ state: 'starting', detail: null, conflictWith: null });
    const generation = this.generation;

    let socket: MdnsSocket;
    try {
      socket = this.createSocket();
    } catch (error) {
      this.fail(`cannot create the UDP socket: ${messageOf(error)}`);
      return;
    }
    this.socket = socket;
    socket.on('error', (error) => {
      this.log(`[mdns] socket error: ${error.message}`);
      if (generation === this.generation && this.current.state !== 'running') this.fail(error.message);
    });
    socket.on('message', (msg, rinfo) => this.onMessage(msg, rinfo));

    const bound = await new Promise<Error | null>((resolve) => {
      const onError = (error: Error): void => resolve(error);
      socket.on('error', onError);
      try {
        socket.bind(MDNS_PORT, '0.0.0.0', () => resolve(null));
      } catch (error) {
        resolve(error instanceof Error ? error : new Error(String(error)));
      }
    });
    if (generation !== this.generation) return;
    if (bound) {
      const busy = (bound as NodeJS.ErrnoException).code === 'EADDRINUSE';
      this.fail(busy ? 'UDP port 5353 is held by another program that does not share it.' : `cannot listen on UDP port 5353: ${bound.message}`);
      return;
    }
    try {
      socket.setMulticastTTL(255);
      socket.setMulticastLoopback(true);
    } catch (error) {
      this.log(`[mdns] multicast options: ${messageOf(error)}`);
    }
    this.syncMemberships();
    if (this.joined.size === 0) {
      this.fail('cannot join the multicast group on any network adapter.');
      return;
    }
    await this.probeThenRun(generation, true);
  }

  private fail(detail: string): void {
    this.log(`[mdns] cannot answer ${this.desired ?? ''}: ${detail}`);
    this.set({ state: 'error', detail, conflictWith: null });
    const socket = this.socket;
    this.socket = null;
    this.joined.clear();
    this.generation += 1;
    try {
      socket?.close();
    } catch {
      // already closed
    }
  }

  private async teardown(goodbye: boolean): Promise<void> {
    this.generation += 1;
    if (this.conflictTimer) clearTimeout(this.conflictTimer);
    this.conflictTimer = null;
    const socket = this.socket;
    this.socket = null;
    if (!socket) return;
    const hostname = this.desired;
    if (goodbye && hostname && this.current.state === 'running') {
      // Tell the phones to forget the name now (TTL 0) instead of after two minutes.
      for (const group of this.interfaceGroups()) {
        this.queueMulticast(socket, group.ip, buildAnswer({ hostname, addresses: group.addresses, ttl: 0 }));
      }
      await this.sendQueue;
    }
    this.joined.clear();
    await new Promise<void>((resolve) => {
      try {
        socket.close(() => resolve());
      } catch {
        resolve();
      }
    });
  }

  // --- claiming the name ----------------------------------------------------------------------------------------

  private async probeThenRun(generation: number, firstTime: boolean): Promise<void> {
    const hostname = this.desired;
    const socket = this.socket;
    if (!hostname || !socket) return;
    if (firstTime || this.current.state === 'no-network') this.set({ state: 'starting', detail: null, conflictWith: null });
    for (let i = 0; i < this.timing.probeCount; i++) {
      for (const group of this.interfaceGroups()) this.queueMulticast(socket, group.ip, buildProbe(hostname));
      await sleep(this.timing.probeIntervalMs);
      if (generation !== this.generation) return;
      if (this.current.state === 'conflict') return;
    }
    if (this.current.state === 'conflict') return;
    this.set({ state: 'running', detail: null, conflictWith: null });
    this.log(`[mdns] ${hostname} -> ${this.addresses().join(', ')}`);
    void this.announce(generation); // the second announcement follows a second later; nobody waits for it
  }

  private async announce(generation: number): Promise<void> {
    const hostname = this.desired;
    const socket = this.socket;
    if (!hostname || !socket) return;
    for (let i = 0; i < 2; i++) {
      for (const group of this.interfaceGroups()) {
        this.queueMulticast(socket, group.ip, buildAnswer({ hostname, addresses: group.addresses, ttl: RECORD_TTL }));
      }
      if (i === 0) await sleep(this.timing.announceGapMs);
      if (generation !== this.generation || this.current.state !== 'running') return;
    }
  }

  private conflict(other: string): void {
    if (this.retrying) {
      this.retryRival = other;
      return;
    }
    if (this.current.state === 'conflict') return;
    const hostname = this.desired ?? '';
    this.set({
      state: 'conflict',
      detail: `Another device on the network (${other}) already answers ${hostname}. Nothing is answered until it is gone; pick another name in Settings.`,
      conflictWith: other,
    });
    this.log(`[mdns] NAME CONFLICT: ${other} also answers ${hostname}. Not answering it. Change the network name in Settings, or switch the other device off.`);
    this.scheduleConflictRetry();
  }

  private scheduleConflictRetry(): void {
    if (this.conflictTimer) clearTimeout(this.conflictTimer);
    this.conflictTimer = setTimeout(() => {
      this.conflictTimer = null;
      void this.retryAfterConflict();
    }, this.timing.conflictRetryMs);
    this.conflictTimer.unref();
  }

  /** Probe again WITHOUT leaving the conflict state: a rival answer keeps it, silence ends it. */
  private async retryAfterConflict(): Promise<void> {
    const hostname = this.desired;
    const socket = this.socket;
    if (this.current.state !== 'conflict' || !socket || !hostname) return;
    const generation = this.generation;
    this.retrying = true;
    this.retryRival = null;
    try {
      for (let i = 0; i < this.timing.probeCount && this.retryRival === null; i++) {
        for (const group of this.interfaceGroups()) this.queueMulticast(socket, group.ip, buildProbe(hostname));
        await sleep(this.timing.probeIntervalMs);
        if (generation !== this.generation) return;
      }
    } finally {
      this.retrying = false;
    }
    if (this.retryRival !== null) {
      this.set({ state: 'conflict', detail: this.current.detail, conflictWith: this.retryRival });
      this.scheduleConflictRetry();
      return;
    }
    this.set({ state: 'running' });
    this.log(`[mdns] the conflict is gone: ${hostname} -> ${this.addresses().join(', ')}`);
    void this.announce(generation);
  }

  // --- the network ----------------------------------------------------------------------------------------------

  /** The adapters, with the addresses each one has: one answer is sent per adapter. */
  private interfaceGroups(): Array<{ name: string; ip: string; addresses: string[] }> {
    const groups = new Map<string, { name: string; ip: string; addresses: string[] }>();
    for (const item of this.lan) {
      const group = groups.get(item.name);
      if (group) group.addresses.push(item.address);
      else groups.set(item.name, { name: item.name, ip: item.address, addresses: [item.address] });
    }
    return [...groups.values()];
  }

  private syncMemberships(): void {
    const socket = this.socket;
    if (!socket) return;
    const wanted = new Set(this.lan.map((i) => i.address));
    for (const ip of wanted) {
      if (this.joined.has(ip)) continue;
      try {
        socket.addMembership(MDNS_GROUP, ip);
        this.joined.add(ip);
      } catch (error) {
        this.log(`[mdns] cannot listen on ${ip}: ${messageOf(error)}`);
      }
    }
    for (const ip of [...this.joined]) {
      if (wanted.has(ip)) continue;
      try {
        socket.dropMembership(MDNS_GROUP, ip);
      } catch {
        // the adapter is gone already
      }
      this.joined.delete(ip);
    }
  }

  /** Multicast on ONE adapter. The socket has a single "outgoing interface" setting, so sends are strictly one after the other. */
  private queueMulticast(socket: MdnsSocket, ifaceIp: string, packet: Buffer): void {
    this.sendQueue = this.sendQueue.then(
      () =>
        new Promise<void>((resolve) => {
          try {
            socket.setMulticastInterface(ifaceIp);
            socket.send(packet, MDNS_PORT, MDNS_GROUP, (error) => {
              if (error) this.log(`[mdns] send on ${ifaceIp} failed: ${error.message}`);
              resolve();
            });
          } catch (error) {
            this.log(`[mdns] send on ${ifaceIp} failed: ${messageOf(error)}`);
            resolve();
          }
        }),
    );
  }

  // --- packets in ------------------------------------------------------------------------------------------------

  private onMessage(msg: Buffer, rinfo: { address: string; port: number }): void {
    const hostname = this.desired;
    if (!hostname) return;
    const message = parseMessage(msg);
    if (!message) return;
    if (message.response) {
      this.checkRival(message.records, rinfo.address, hostname);
      return;
    }
    if (this.current.state !== 'running') return;
    let answeredA = false;
    let answeredAaaa = false;
    for (const question of message.questions) {
      if (question.name !== hostname) continue;
      if (question.cls !== 1 && question.cls !== TYPE_ANY) continue;
      if ((question.type === TYPE_A || question.type === TYPE_ANY) && !answeredA) {
        answeredA = true;
        this.reply(message.id, question, 'a', rinfo, hostname);
      } else if (question.type === TYPE_AAAA && !answeredAaaa) {
        answeredAaaa = true;
        this.reply(message.id, question, 'aaaa', rinfo, hostname);
      }
    }
  }

  private reply(id: number, question: MdnsQuestion, kind: 'a' | 'aaaa', rinfo: { address: string; port: number }, hostname: string): void {
    const socket = this.socket;
    if (!socket) return;
    // The address on the adapter the question came in on: the one in the same subnet as the asker.
    const onThatNetwork = this.lan.filter((i) => sameSubnet(rinfo.address, i.address, i.netmask));
    if (onThatNetwork.length === 0) return;
    const addresses = onThatNetwork.map((i) => i.address);
    if (rinfo.port !== MDNS_PORT) {
      // A plain DNS resolver, not a multicast one: it listens on its own port for a unicast answer.
      const packet = buildAnswer({ hostname, addresses, ttl: RECORD_TTL, kind, legacy: { id, question } });
      socket.send(packet, rinfo.port, rinfo.address, (error) => {
        if (error) this.log(`[mdns] unicast answer to ${rinfo.address} failed: ${error.message}`);
      });
      return;
    }
    const iface = onThatNetwork[0]!.address;
    const key = `${iface}|${kind}`;
    const at = this.now();
    const last = this.lastMulticast.get(key);
    if (last !== undefined && at - last < MULTICAST_SPACING_MS) return;
    this.lastMulticast.set(key, at);
    this.queueMulticast(socket, iface, buildAnswer({ hostname, addresses, ttl: RECORD_TTL, kind }));
  }

  /** An answer for OUR name that gives an address that is not ours: another device claims it. */
  private checkRival(records: readonly MdnsRecord[], sender: string, hostname: string): void {
    const watching = this.current.state === 'starting' || this.current.state === 'running' || (this.current.state === 'conflict' && this.retrying);
    if (!watching) return;
    const own = this.ownAddresses();
    for (const record of records) {
      if (record.name !== hostname || record.ttl === 0) continue;
      if (record.type === TYPE_A) {
        if (record.address && own.has(record.address)) continue;
        this.conflict(record.address ?? sender);
        return;
      }
      if (record.type === TYPE_AAAA && !own.has(sender)) {
        this.conflict(sender);
        return;
      }
    }
  }

  private ownAddresses(): Set<string> {
    const out = new Set<string>();
    for (const infos of Object.values(this.interfaces())) for (const info of infos ?? []) out.add(info.address);
    return out;
  }
}

function signatureOf(lan: readonly LanInterface[]): string {
  return lan
    .map((i) => `${i.name}|${i.address}|${i.netmask}`)
    .sort()
    .join(',');
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
