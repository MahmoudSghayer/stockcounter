import { afterEach, describe, expect, it } from 'vitest';
import { listLanInterfaces, sameSubnet } from '../src/certs/lan.js';
import type { InterfaceMap } from '../src/certs/lan.js';
import { TYPE_A, TYPE_AAAA, TYPE_ANY, TYPE_NSEC, buildAnswer, buildProbe, parseMessage } from '../src/network/mdns-packet.js';
import { MDNS_GROUP, MDNS_PORT, MdnsResponder } from '../src/network/mdns-responder.js';
import type { MdnsSocket } from '../src/network/mdns-responder.js';

/**
 * The multicast DNS responder for `extramarket.local`: the packets it reads and writes, and its behaviour against a fake UDP socket
 * and a mocked set of network adapters (no real network is touched here; the real check is in docs/PHONE-SETUP.md).
 */

const HOST = 'extramarket.local';

const adapter = (address: string, netmask = '255.255.255.0', mac = 'aa:bb:cc:00:00:01') => ({
  address,
  netmask,
  family: 'IPv4' as const,
  mac,
  internal: false,
  cidr: `${address}/24`,
});

function adapters(wifi: string, ethernet?: string): InterfaceMap {
  return {
    'Wi-Fi': [adapter(wifi)],
    ...(ethernet ? { Ethernet: [adapter(ethernet, '255.255.255.0', 'aa:bb:cc:00:00:02')] } : {}),
    'vEthernet (WSL)': [adapter('172.28.0.1', '255.255.240.0', '00:15:5d:00:00:01')],
    'Loopback Pseudo-Interface 1': [{ ...adapter('127.0.0.1', '255.0.0.0'), internal: true }],
  };
}

interface Sent {
  packet: Buffer;
  port: number;
  address: string;
  /** The outgoing interface that was selected when it was sent. */
  iface: string | null;
}

class FakeSocket implements MdnsSocket {
  sent: Sent[] = [];
  memberships = new Set<string>();
  closed = false;
  bindError: NodeJS.ErrnoException | null = null;
  private iface: string | null = null;
  private onMessage: ((msg: Buffer, rinfo: { address: string; port: number }) => void) | null = null;

  on(event: string, listener: unknown): this {
    if (event === 'message') this.onMessage = listener as typeof this.onMessage;
    return this;
  }
  bind(_port: number, _address: string, callback: () => void): void {
    if (this.bindError) throw this.bindError;
    queueMicrotask(callback);
  }
  addMembership(_group: string, iface: string): void {
    this.memberships.add(iface);
  }
  dropMembership(_group: string, iface: string): void {
    this.memberships.delete(iface);
  }
  setMulticastInterface(iface: string): void {
    this.iface = iface;
  }
  setMulticastTTL(): void {}
  setMulticastLoopback(): void {}
  send(msg: Buffer, port: number, address: string, callback: (error: Error | null) => void): void {
    this.sent.push({ packet: Buffer.from(msg), port, address, iface: this.iface });
    callback(null);
  }
  close(callback?: () => void): void {
    this.closed = true;
    callback?.();
  }

  /** A packet arrives from `from` (default: source port 5353, a multicast querier). */
  deliver(packet: Buffer, from: string, port = MDNS_PORT): Promise<void> {
    this.onMessage?.(packet, { address: from, port });
    // the answer is queued (sends go one after the other): let it go out
    return new Promise((resolve) => setTimeout(resolve, 5));
  }
  answers(): Sent[] {
    return this.sent.filter((s) => parseMessage(s.packet)?.response);
  }
  probes(): Sent[] {
    return this.sent.filter((s) => {
      const m = parseMessage(s.packet);
      return m && !m.response && m.questions.some((q) => q.type === TYPE_ANY);
    });
  }
}

/** A question packet for `name`, as a phone sends it. */
function query(name: string, type: number, id = 0, unicast = false): Buffer {
  const labels = name.split('.').flatMap((l) => [Buffer.from([l.length]), Buffer.from(l)]);
  const tail = Buffer.alloc(4);
  tail.writeUInt16BE(type, 0);
  tail.writeUInt16BE(unicast ? 0x8001 : 1, 2);
  const head = Buffer.alloc(12);
  head.writeUInt16BE(id, 0);
  head.writeUInt16BE(1, 4);
  return Buffer.concat([head, ...labels, Buffer.from([0]), tail]);
}

const FAST = { probeCount: 2, probeIntervalMs: 5, announceGapMs: 5, conflictRetryMs: 40 };
const settle = (ms = 40): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

interface Rig {
  responder: MdnsResponder;
  readonly socket: FakeSocket;
  sockets: FakeSocket[];
  logs: string[];
  setAdapters(map: InterfaceMap): void;
}

function rig(initial: InterfaceMap, options: { socket?: () => FakeSocket } = {}): Rig {
  let current = initial;
  const sockets: FakeSocket[] = [];
  const logs: string[] = [];
  const responder = new MdnsResponder({
    log: (m) => logs.push(m),
    interfaces: () => current,
    createSocket: () => {
      const s = options.socket ? options.socket() : new FakeSocket();
      sockets.push(s);
      return s;
    },
    timing: FAST,
  });
  return {
    responder,
    get socket() {
      return sockets[sockets.length - 1]!;
    },
    sockets,
    logs,
    setAdapters: (map) => {
      current = map;
    },
  };
}

const responders: MdnsResponder[] = [];
afterEach(async () => {
  for (const r of responders.splice(0)) await r.stop();
});
async function started(initial: InterfaceMap): Promise<Rig> {
  const r = rig(initial);
  responders.push(r.responder);
  await r.responder.configure(HOST);
  return r;
}

describe('mDNS packets', () => {
  it('an answer carries one A record per address with the cache-flush bit, plus the NSEC "no AAAA" record', () => {
    const packet = buildAnswer({ hostname: HOST, addresses: ['192.168.1.5', '192.168.1.6'], ttl: 120 });
    const message = parseMessage(packet)!;
    expect(message.response).toBe(true);
    expect(message.records.filter((r) => r.type === TYPE_A).map((r) => [r.name, r.address, r.ttl])).toEqual([
      [HOST, '192.168.1.5', 120],
      [HOST, '192.168.1.6', 120],
    ]);
    expect(message.records.some((r) => r.type === TYPE_NSEC && r.name === HOST)).toBe(true);
    // class IN + cache-flush (0x8001) on the first record: the name is 1 + 11 + 1 + 5 + 1 = 19 bytes after the 12-byte header, then the type
    expect(packet.readUInt16BE(12 + 19 + 2)).toBe(0x8001);
  });

  it('a goodbye is the same record with TTL 0; an AAAA answer is only the NSEC', () => {
    expect(parseMessage(buildAnswer({ hostname: HOST, addresses: ['10.0.0.9'], ttl: 0 }))!.records[0]).toMatchObject({ type: TYPE_A, ttl: 0 });
    const nsec = parseMessage(buildAnswer({ hostname: HOST, addresses: [], ttl: 120, kind: 'aaaa' }))!;
    expect(nsec.records.map((r) => r.type)).toEqual([TYPE_NSEC]);
  });

  it('reads a question (names are case-insensitive, the unicast bit is split from the class) and ignores broken packets', () => {
    const message = parseMessage(query('ExtraMarket.local', TYPE_A, 0x1234, true))!;
    expect(message.id).toBe(0x1234);
    expect(message.response).toBe(false);
    expect(message.questions).toEqual([{ name: HOST, type: TYPE_A, cls: 1, unicast: true }]);
    expect(parseMessage(Buffer.from([1, 2, 3]))).toBeNull();
    expect(parseMessage(query(HOST, TYPE_A).subarray(0, 20))).toBeNull();
    // a name pointer that points at itself must not loop forever
    const loop = Buffer.concat([Buffer.from([0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0]), Buffer.from([0xc0, 12, 0, 1, 0, 1])]);
    expect(parseMessage(loop)).toBeNull();
  });

  it('a probe asks ANY for the name', () => {
    expect(parseMessage(buildProbe(HOST))!.questions).toEqual([{ name: HOST, type: TYPE_ANY, cls: 1, unicast: true }]);
  });
});

describe('LAN interfaces', () => {
  it('keeps the netmask and drops virtual adapters; sameSubnet compares by mask', () => {
    expect(listLanInterfaces(adapters('192.168.1.5', '10.0.0.9'))).toEqual([
      { name: 'Wi-Fi', address: '192.168.1.5', netmask: '255.255.255.0' },
      { name: 'Ethernet', address: '10.0.0.9', netmask: '255.255.255.0' },
    ]);
    expect(sameSubnet('192.168.1.77', '192.168.1.5', '255.255.255.0')).toBe(true);
    expect(sameSubnet('192.168.2.77', '192.168.1.5', '255.255.255.0')).toBe(false);
    expect(sameSubnet('172.20.10.9', '172.20.10.3', '255.255.255.240')).toBe(true);
    expect(sameSubnet('172.20.10.200', '172.20.10.3', '255.255.255.240')).toBe(false);
    expect(sameSubnet('nope', '1.2.3.4', '255.0.0.0')).toBe(false);
  });
});

describe('MdnsResponder: answers extramarket.local with the current LAN IPv4', () => {
  it('probes the name, then runs: it joins the multicast group on every LAN adapter (not on WSL / loopback) and announces', async () => {
    const r = await started(adapters('192.168.1.5', '10.0.0.9'));
    expect(r.responder.status()).toMatchObject({ state: 'running', hostname: HOST, detail: null, conflictWith: null });
    expect([...r.socket.memberships].sort()).toEqual(['10.0.0.9', '192.168.1.5']);
    expect(r.socket.probes().length).toBeGreaterThanOrEqual(2 * 2); // 2 probes on each of 2 adapters
    await settle();
    const announced = r.socket.answers().map((s) => ({ iface: s.iface, a: parseMessage(s.packet)!.records.filter((x) => x.type === TYPE_A).map((x) => x.address) }));
    expect(announced).toContainEqual({ iface: '192.168.1.5', a: ['192.168.1.5'] });
    expect(announced).toContainEqual({ iface: '10.0.0.9', a: ['10.0.0.9'] });
    expect(r.socket.answers().every((s) => s.port === MDNS_PORT && s.address === MDNS_GROUP)).toBe(true);
  });

  it('a question for the name gets the address of the adapter it came in on (multicast on that adapter), nothing for other names', async () => {
    const r = await started(adapters('192.168.1.5', '10.0.0.9'));
    await settle();
    r.socket.sent.length = 0;

    await r.socket.deliver(query(HOST, TYPE_A), '192.168.1.77');
    expect(r.socket.sent).toHaveLength(1);
    expect(r.socket.sent[0]!.iface).toBe('192.168.1.5');
    expect(parseMessage(r.socket.sent[0]!.packet)!.records.filter((x) => x.type === TYPE_A).map((x) => x.address)).toEqual(['192.168.1.5']);

    await settle(220); // the same answer is not multicast twice within 200 ms
    await r.socket.deliver(query('ExtraMarket.LOCAL', TYPE_A), '10.0.0.50');
    expect(r.socket.sent).toHaveLength(2);
    expect(r.socket.sent[1]!.iface).toBe('10.0.0.9');
    expect(parseMessage(r.socket.sent[1]!.packet)!.records.find((x) => x.type === TYPE_A)!.address).toBe('10.0.0.9');

    await settle(220);
    await r.socket.deliver(query('printer.local', TYPE_A), '192.168.1.77'); // someone else's name
    await r.socket.deliver(query(HOST, TYPE_A), '203.0.113.9'); // not on any of our networks
    expect(r.socket.sent).toHaveLength(2);
  });

  it('AAAA gets the NSEC "no such record" answer; a plain (non-multicast) resolver gets a unicast answer with its id', async () => {
    const r = await started(adapters('192.168.1.5'));
    await settle();
    r.socket.sent.length = 0;

    await r.socket.deliver(query(HOST, TYPE_AAAA), '192.168.1.77');
    expect(parseMessage(r.socket.sent[0]!.packet)!.records.map((x) => x.type)).toEqual([TYPE_NSEC]);

    await r.socket.deliver(query(HOST, TYPE_A, 0xbeef), '192.168.1.80', 51234);
    const unicast = r.socket.sent[r.socket.sent.length - 1]!;
    expect(unicast).toMatchObject({ address: '192.168.1.80', port: 51234 });
    const reply = parseMessage(unicast.packet)!;
    expect(reply.id).toBe(0xbeef);
    expect(reply.questions[0]).toMatchObject({ name: HOST, type: TYPE_A });
    expect(reply.records.find((x) => x.type === TYPE_A)).toMatchObject({ address: '192.168.1.5', ttl: 10 });
  });

  it('an IP change is followed: memberships move to the new address and the new address is announced (the old one is gone)', async () => {
    const r = await started(adapters('192.168.1.5'));
    await settle();
    r.socket.sent.length = 0;

    r.setAdapters(adapters('172.20.10.3'));
    await r.responder.refresh();
    expect([...r.socket.memberships]).toEqual(['172.20.10.3']);
    expect(r.responder.addresses()).toEqual(['172.20.10.3']);
    await settle();
    const announced = r.socket.answers();
    expect(announced.length).toBeGreaterThanOrEqual(1);
    for (const s of announced) {
      expect(s.iface).toBe('172.20.10.3');
      expect(parseMessage(s.packet)!.records.find((x) => x.type === TYPE_A)!.address).toBe('172.20.10.3');
    }
    expect(r.logs.some((l) => l.includes('addresses changed') && l.includes('172.20.10.3'))).toBe(true);

    // an unchanged network announces nothing
    r.socket.sent.length = 0;
    await r.responder.refresh();
    await settle();
    expect(r.socket.sent).toHaveLength(0);

    // and the new address is what a question gets
    await r.socket.deliver(query(HOST, TYPE_A), '172.20.10.9');
    expect(parseMessage(r.socket.sent[0]!.packet)!.records.find((x) => x.type === TYPE_A)!.address).toBe('172.20.10.3');
  });

  it('no network address: nothing is answered and the state says so; when one is back the name is probed and answered again', async () => {
    const r = await started(adapters('192.168.1.5'));
    r.setAdapters({});
    await r.responder.refresh();
    expect(r.responder.status().state).toBe('no-network');
    r.socket.sent.length = 0;
    await r.socket.deliver(query(HOST, TYPE_A), '192.168.1.77');
    expect(r.socket.sent).toHaveLength(0);

    r.setAdapters(adapters('10.1.1.4'));
    await r.responder.refresh();
    expect(r.responder.status().state).toBe('running');
    expect(r.socket.probes().length).toBeGreaterThan(0);
    expect(r.responder.addresses()).toEqual(['10.1.1.4']);
  });

  it('changing the name says goodbye (TTL 0) to the old one and answers the new one; off stops answering', async () => {
    const r = await started(adapters('192.168.1.5'));
    await settle();
    const oldSocket = r.socket;
    oldSocket.sent.length = 0;

    await r.responder.configure('shop.local');
    const goodbye = oldSocket.answers().find((s) => parseMessage(s.packet)!.records[0]?.ttl === 0);
    expect(goodbye).toBeDefined();
    expect(parseMessage(goodbye!.packet)!.records[0]).toMatchObject({ name: HOST, address: '192.168.1.5' });
    expect(oldSocket.closed).toBe(true);
    expect(r.responder.status()).toMatchObject({ state: 'running', hostname: 'shop.local' });
    await r.socket.deliver(query('shop.local', TYPE_A), '192.168.1.77');
    expect(r.socket.answers().some((s) => parseMessage(s.packet)!.records.some((x) => x.name === 'shop.local' && x.ttl === 120))).toBe(true);
    r.socket.sent.length = 0;
    await r.socket.deliver(query(HOST, TYPE_A), '192.168.1.77'); // the old name is not answered any more
    expect(r.socket.sent).toHaveLength(0);

    await r.responder.configure(null);
    expect(r.responder.status()).toMatchObject({ state: 'off', hostname: null });
  });
});

describe('MdnsResponder: conflicts and failures', () => {
  it('another device already answering the name (seen while probing) is a conflict: logged, in the status, and nothing is answered', async () => {
    const r = rig(adapters('192.168.1.5'));
    responders.push(r.responder);
    const starting = r.responder.configure(HOST);
    await settle(2); // inside the probe window
    await r.socket.deliver(buildAnswer({ hostname: HOST, addresses: ['192.168.1.50'], ttl: 120 }), '192.168.1.50');
    await starting;
    expect(r.responder.status()).toMatchObject({ state: 'conflict', conflictWith: '192.168.1.50' });
    expect(r.responder.status().detail).toContain('192.168.1.50');
    expect(r.logs.some((l) => l.includes('NAME CONFLICT') && l.includes('192.168.1.50'))).toBe(true);
    r.socket.sent.length = 0;
    await r.socket.deliver(query(HOST, TYPE_A), '192.168.1.77');
    expect(r.socket.sent).toHaveLength(0);
  });

  it('a rival that shows up while running is a conflict too; our own echo and our own addresses are not', async () => {
    const r = await started(adapters('192.168.1.5'));
    await settle();
    // our own multicast answer coming back to us (loopback), and the OS answering with an address of this PC
    await r.socket.deliver(buildAnswer({ hostname: HOST, addresses: ['192.168.1.5'], ttl: 120 }), '192.168.1.5');
    await r.socket.deliver(buildAnswer({ hostname: HOST, addresses: ['172.28.0.1'], ttl: 120 }), '172.28.0.1'); // this PC's WSL address
    expect(r.responder.status().state).toBe('running');
    // a goodbye from somebody else is not a claim
    await r.socket.deliver(buildAnswer({ hostname: HOST, addresses: ['192.168.1.60'], ttl: 0 }), '192.168.1.60');
    expect(r.responder.status().state).toBe('running');
    // an answer for another name is not ours to judge
    await r.socket.deliver(buildAnswer({ hostname: 'printer.local', addresses: ['192.168.1.61'], ttl: 120 }), '192.168.1.61');
    expect(r.responder.status().state).toBe('running');

    await r.socket.deliver(buildAnswer({ hostname: HOST, addresses: ['192.168.1.99'], ttl: 120 }), '192.168.1.99');
    expect(r.responder.status()).toMatchObject({ state: 'conflict', conflictWith: '192.168.1.99' });
  });

  it('the conflict is re-checked: while the rival still answers the state stays, once it is gone the name is answered again', async () => {
    const r = rig(adapters('192.168.1.5'));
    responders.push(r.responder);
    const starting = r.responder.configure(HOST);
    await settle(2);
    await r.socket.deliver(buildAnswer({ hostname: HOST, addresses: ['192.168.1.50'], ttl: 120 }), '192.168.1.50');
    await starting;
    expect(r.responder.status().state).toBe('conflict');

    // the rival answers the re-check probes
    const answerProbes = setInterval(() => {
      if (r.socket.probes().length > 0) void r.socket.deliver(buildAnswer({ hostname: HOST, addresses: ['192.168.1.50'], ttl: 120 }), '192.168.1.50');
    }, 2);
    await settle(150);
    clearInterval(answerProbes);
    expect(r.responder.status().state).toBe('conflict');

    // the rival is gone: a later re-check finds nobody
    await settle(250);
    expect(r.responder.status()).toMatchObject({ state: 'running', detail: null, conflictWith: null });
    expect(r.logs.some((l) => l.includes('conflict is gone'))).toBe(true);
    r.socket.sent.length = 0;
    await r.socket.deliver(query(HOST, TYPE_A), '192.168.1.77');
    expect(r.socket.sent).toHaveLength(1);
  });

  it('port 5353 held by a program that does not share it: status "error" with the reason, no crash; a later refresh tries again', async () => {
    let attempts = 0;
    const r = rig(adapters('192.168.1.5'), {
      socket: () => {
        const s = new FakeSocket();
        if (attempts++ === 0) s.bindError = Object.assign(new Error('bind EADDRINUSE 0.0.0.0:5353'), { code: 'EADDRINUSE' });
        return s;
      },
    });
    responders.push(r.responder);
    await r.responder.configure(HOST);
    expect(r.responder.status().state).toBe('error');
    expect(r.responder.status().detail).toContain('5353');
    expect(r.sockets[0]!.closed).toBe(true);

    await r.responder.refresh();
    expect(r.responder.status().state).toBe('running');
    expect(attempts).toBe(2);
  });

  it('starting with no network address does not open a socket', async () => {
    const r = rig({});
    responders.push(r.responder);
    await r.responder.configure(HOST);
    expect(r.responder.status().state).toBe('no-network');
    expect(r.sockets).toHaveLength(0);
  });
});
