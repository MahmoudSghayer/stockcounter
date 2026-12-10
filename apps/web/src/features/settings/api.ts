import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  BackupInspectDto,
  BackupListResponse,
  BackupStatusDto,
  CreateBackupResponse,
  NetworkStatusResponse,
  PatchSettingsInput,
  PatchSettingsResponse,
  RestartAvailabilityResponse,
  RestartServerResponse,
  RestoreResultDto,
  SettingsResponse,
} from '@stockcounter/shared';
import { api } from '../../api/client';

export const settingsKeys = {
  settings: ['settings'] as const,
  backups: ['backups'] as const,
  network: ['settings', 'network'] as const,
  inspect: (file: string) => ['backups', 'inspect', file] as const,
};

export function useSettings() {
  return useQuery({ queryKey: settingsKeys.settings, queryFn: () => api.get<SettingsResponse>('/settings') });
}

/** Save settings and/or the WizStore key. The server answers with the new state, which replaces the cache. */
export function usePatchSettings() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: PatchSettingsInput) => api.patch<PatchSettingsResponse>('/settings', body),
    onSuccess: ({ changed: _changed, ...settings }) => {
      queryClient.setQueryData<SettingsResponse>(settingsKeys.settings, settings);
      // the backup status shows the schedule, the AI status shows the model
      void queryClient.invalidateQueries({ queryKey: settingsKeys.backups });
      // the fixed phone name: a new name or the switch changes its status at once
      void queryClient.invalidateQueries({ queryKey: settingsKeys.network });
    },
  });
}

/** The fixed phone name (extramarket.local): status, addresses, what phones open. Re-read every few seconds (it follows the network). */
export function useNetworkStatus() {
  return useQuery({
    queryKey: settingsKeys.network,
    queryFn: () => api.get<NetworkStatusResponse>('/settings/network'),
    refetchInterval: 5000,
  });
}

/** Backups on disk + status. Polls faster while a backup or a restore is running. */
export function useBackups() {
  return useQuery({
    queryKey: settingsKeys.backups,
    queryFn: () => api.get<BackupListResponse>('/backup'),
    refetchInterval: (query) => (query.state.data?.status.running || query.state.data?.status.maintenance ? 1500 : 15_000),
  });
}

export const createBackup = (note?: string) => api.post<CreateBackupResponse>('/backup', note ? { note } : {});
export const runIntegrityCheck = () => api.post<BackupStatusDto['integrity']>('/backup/integrity-check');
export const inspectBackup = (file: string) => api.get<BackupInspectDto>(`/backup/${file}/inspect`);
export const restoreBackup = (file: string) => api.post<RestoreResultDto>('/backup/restore', { file, confirm: true });

/** Whether "Restart server" can work: only when the server runs under its launcher. */
export function useRestartAvailability() {
  return useQuery({ queryKey: ['settings', 'restart'], queryFn: () => api.get<RestartAvailabilityResponse>('/settings/restart') });
}

export const restartServer = () => api.post<RestartServerResponse>('/settings/restart', { confirm: true });

/** Timing of the wait after a restart, and the reload (an object so that tests can replace them). */
export const restartRuntime = {
  pollMs: 1000,
  /** A server that never seemed to be down is taken as restarted after this long. */
  assumeRestartedMs: 20_000,
  giveUpMs: 120_000,
  reload: (): void => window.location.reload(),
};

async function isHealthy(): Promise<boolean> {
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), 3000);
  try {
    return (await fetch('/api/health', { cache: 'no-store', signal: timeout.signal })).ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** Poll `/api/health` until the server went away and answers again. false = it did not come back (or `signal` aborted). */
export async function waitUntilRestarted(signal: AbortSignal): Promise<boolean> {
  const started = Date.now();
  let wentDown = false;
  while (!signal.aborted && Date.now() - started < restartRuntime.giveUpMs) {
    await new Promise((resolve) => setTimeout(resolve, restartRuntime.pollMs));
    if (signal.aborted) break;
    if (!(await isHealthy())) wentDown = true;
    else if (wentDown || Date.now() - started >= restartRuntime.assumeRestartedMs) return true;
  }
  return false;
}

export function formatBytes(bytes: number, locale: string): string {
  if (bytes < 1024) return `${bytes.toLocaleString(locale)} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toLocaleString(locale, { maximumFractionDigits: 1 })} ${units[unit]}`;
}

/** Keep a date/time in one left-to-right piece inside a right-to-left sentence (Unicode isolates LRI ... PDI). */
export function isolate(text: string): string {
  return String.fromCharCode(0x2066) + text + String.fromCharCode(0x2069);
}
