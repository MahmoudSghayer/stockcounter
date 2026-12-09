import { networkInterfaces } from 'node:os';
import type { NetworkInterfaceInfo } from 'node:os';

export type InterfaceMap = NodeJS.Dict<NetworkInterfaceInfo[]>;

export interface LanAddress {
  /** Adapter name, e.g. "Wi-Fi" or "Ethernet". */
  name: string;
  address: string;
}

/** Adapters a phone on the Wi-Fi can never reach: WSL / Hyper-V / VM switches, VPN tunnels, Bluetooth, loopback. */
const VIRTUAL_NAME =
  /vethernet|wsl|hyper-v|default switch|virtualbox|vmware|vboxnet|docker|podman|loopback|bluetooth|npcap|tap-|tailscale|zerotier|wireguard|vpn|tun\d|teredo|isatap|pseudo/i;
/** MAC prefixes of virtual NICs (Hyper-V, VMware, VirtualBox). */
const VIRTUAL_MAC_PREFIXES = ['00:15:5d', '00:50:56', '00:0c:29', '08:00:27'];

function isIPv4(info: NetworkInterfaceInfo): boolean {
  // Node reports the family as a string (18.4+) or the number 4 (older releases).
  return (info.family as string | number) === 'IPv4' || (info.family as string | number) === 4;
}

/**
 * The IPv4 addresses a phone could use to reach this PC: the Wi-Fi and Ethernet adapters, without virtual
 * adapters (WSL, Hyper-V, VMs, VPNs), loopback and link-local (169.254.x.x, "no network") addresses.
 * Pass an interface map in tests; the default reads the real adapters.
 */
export function listLanIPv4(interfaces: InterfaceMap = networkInterfaces()): LanAddress[] {
  const out: LanAddress[] = [];
  for (const [name, infos] of Object.entries(interfaces)) {
    if (!infos || VIRTUAL_NAME.test(name)) continue;
    for (const info of infos) {
      if (!isIPv4(info) || info.internal) continue;
      if (info.address === '0.0.0.0' || info.address.startsWith('169.254.')) continue;
      const mac = info.mac.toLowerCase();
      if (VIRTUAL_MAC_PREFIXES.some((prefix) => mac.startsWith(prefix))) continue;
      out.push({ name, address: info.address });
    }
  }
  return out;
}
