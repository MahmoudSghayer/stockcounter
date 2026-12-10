import { readFileSync } from 'node:fs';
import { mdnsHostname } from '@stockcounter/shared';
import type { NetworkStatusResponse } from '@stockcounter/shared';
import { certificateDnsNames } from '../../certs/follow-ip.js';
import { listLanIPv4 } from '../../certs/lan.js';
import type { AppContext } from '../../context.js';
import { getSetting } from '../../db/app-settings.js';

/**
 * `GET /api/settings/network`: the fixed phone name (`extramarket.local`), whether it is being answered, the PC's current
 * addresses and what phones open (the name first, the IP addresses as the fallback).
 */
export async function getNetworkStatus(ctx: AppContext): Promise<NetworkStatusResponse> {
  const name = await getSetting(ctx.prisma, 'network.name');
  const enabled = await getSetting(ctx.prisma, 'network.mdnsEnabled');
  const hostname = mdnsHostname(name);
  const status = ctx.network?.mdnsStatus();
  const state = enabled ? (status?.state ?? 'off') : 'off';

  const ips = ctx.network?.lanAddresses() ?? listLanIPv4();
  const phonePort = ctx.network?.getPhonePort() ?? null;
  const suffix = phonePort === null || phonePort === 80 ? '' : `:${phonePort}`;

  let certificateNamesHost: boolean | null = null;
  if (ctx.config.tls) {
    try {
      certificateNamesHost = certificateDnsNames(readFileSync(ctx.config.tls.certFile, 'utf8')).includes(hostname);
    } catch {
      certificateNamesHost = null;
    }
  }

  return {
    name,
    hostname,
    enabled,
    mdns: { state, detail: enabled ? (status?.detail ?? null) : null, conflictWith: enabled ? (status?.conflictWith ?? null) : null },
    ips,
    phoneUrls: {
      name: enabled && (state === 'running' || state === 'starting') ? `http://${hostname}${suffix}` : null,
      ips: ips.map((a) => `http://${a.address}${suffix}`),
    },
    certificateNamesHost,
    httpsPort: ctx.config.tls ? ctx.config.httpsPort : null,
  };
}
