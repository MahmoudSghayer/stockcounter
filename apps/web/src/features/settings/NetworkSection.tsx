import { useTranslation } from 'react-i18next';
import type { MdnsState, SettingsResponse } from '@stockcounter/shared';
import { Card, SaveBar, TextSetting, Toggle, useSectionForm } from './controls';
import { useNetworkStatus } from './api';

/** The fixed phone name (`extramarket.local`): the on/off switch, the name, whether it is being answered, and what phones open. */
export function NetworkSection({ settings }: { settings: SettingsResponse }) {
  const { t } = useTranslation('settings');
  const form = useSectionForm(settings, ['network.name', 'network.mdnsEnabled']);
  const status = useNetworkStatus();
  const data = status.data;
  const draftName = form.text('network.name').trim().toLowerCase();

  function statusText(state: MdnsState): string {
    if (!data) return '';
    switch (state) {
      case 'running':
        return t('network.status.running');
      case 'starting':
        return t('network.status.starting');
      case 'conflict':
        return t('network.status.conflict', { other: data.mdns.conflictWith ?? '?' });
      case 'error':
        return t('network.status.error', { detail: data.mdns.detail ?? '' });
      case 'no-network':
        return t('network.status.noNetwork');
      default:
        return t('network.status.off');
    }
  }

  const bad = data?.mdns.state === 'conflict' || data?.mdns.state === 'error';
  return (
    <Card title={t('network.heading')} description={t('network.intro')}>
      <Toggle label={t('network.enabled.label')} hint={t('network.enabled.hint')} checked={form.flag('network.mdnsEnabled')} onChange={(v) => form.setFlag('network.mdnsEnabled', v)} />
      <div>
        <TextSetting label={t('network.name.label')} hint={t('network.name.hint')} dir="ltr" value={form.text('network.name')} onChange={(v) => form.setText('network.name', v)} />
        <p className="ltr-isolate mt-1 font-mono text-sm text-slate-600 dark:text-slate-300">{draftName ? `${draftName}.local` : ''}</p>
      </div>
      <SaveBar form={form} />

      {data ? (
        <dl className="space-y-3 border-t border-slate-200 pt-4 text-sm dark:border-slate-700" data-testid="network-status">
          <div>
            <dt className="font-medium text-slate-700 dark:text-slate-200">{t('network.status.label')}</dt>
            <dd
              role={bad ? 'alert' : 'status'}
              className={bad ? 'mt-0.5 font-semibold text-red-700 dark:text-red-300' : 'mt-0.5 font-semibold text-slate-900 dark:text-slate-50'}
              data-testid="network-state"
            >
              {statusText(data.mdns.state)}
            </dd>
          </div>
          <div>
            <dt className="font-medium text-slate-700 dark:text-slate-200">{t('network.open')}</dt>
            <dd className="ltr-isolate mt-0.5 break-all font-mono text-slate-900 dark:text-slate-50" data-testid="network-open">
              {data.phoneUrls.name ?? data.phoneUrls.ips.join('  ')}
            </dd>
            {data.phoneUrls.name && data.phoneUrls.ips.length > 0 ? (
              <dd className="mt-1 text-slate-600 dark:text-slate-300">
                {t('network.fallback')} <span className="ltr-isolate break-all font-mono">{data.phoneUrls.ips.join('  ')}</span>
              </dd>
            ) : null}
          </div>
          <div>
            <dt className="font-medium text-slate-700 dark:text-slate-200">{t('network.ips')}</dt>
            <dd className="ltr-isolate mt-0.5 font-mono text-slate-900 dark:text-slate-50" data-testid="network-ips">
              {data.ips.length > 0 ? data.ips.map((ip) => `${ip.address} (${ip.name})`).join(', ') : t('network.noIps')}
            </dd>
          </div>
          {data.certificateNamesHost !== null ? (
            <div className="text-slate-600 dark:text-slate-300">{data.certificateNamesHost ? t('network.certificate.ok') : t('network.certificate.missing')}</div>
          ) : null}
        </dl>
      ) : status.error ? (
        <p role="alert" className="text-sm text-red-700 dark:text-red-300">
          {t('network.load')}
        </p>
      ) : null}
    </Card>
  );
}
