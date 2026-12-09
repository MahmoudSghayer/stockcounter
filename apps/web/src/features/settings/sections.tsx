import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { SettingsResponse } from '@stockcounter/shared';
import { useErrorMessage } from '../../api/useErrorMessage';
import { Button } from '../../components/ui/Button';
import { usePatchSettings } from './api';
import { Card, SaveBar, TextSetting, Toggle, useSectionForm } from './controls';

/** The time zones the browser knows (falls back to a short list on very old engines). */
function timeZoneNames(): string[] {
  try {
    return Intl.supportedValuesOf('timeZone');
  } catch {
    return ['Asia/Jerusalem', 'UTC', 'Europe/London', 'Europe/Berlin', 'America/New_York'];
  }
}

export function GeneralSection({ settings }: { settings: SettingsResponse }) {
  const { t } = useTranslation('settings');
  const form = useSectionForm(settings, ['inventory.allowNegative', 'app.timezone', 'network.redirectToHttps']);
  return (
    <Card title={t('general.heading')}>
      <Toggle label={t('general.allowNegative.label')} hint={t('general.allowNegative.hint')} checked={form.flag('inventory.allowNegative')} onChange={(v) => form.setFlag('inventory.allowNegative', v)} />
      <Toggle label={t('general.redirectHttps.label')} hint={t('general.redirectHttps.hint')} checked={form.flag('network.redirectToHttps')} onChange={(v) => form.setFlag('network.redirectToHttps', v)} />
      <TextSetting label={t('general.timezone.label')} hint={t('general.timezone.hint')} list="settings-timezones" dir="ltr" value={form.text('app.timezone')} onChange={(v) => form.setText('app.timezone', v)} />
      <datalist id="settings-timezones">
        {timeZoneNames().map((zone) => (
          <option key={zone} value={zone} />
        ))}
      </datalist>
      <SaveBar form={form} />
    </Card>
  );
}

const SOURCE_TOGGLES = [
  ['reference.local.enabled', 'local'],
  ['reference.priceFile.enabled', 'priceFile'],
  ['reference.openFoodFacts.enabled', 'openFoodFacts'],
  ['reference.openProductsFacts.enabled', 'openProductsFacts'],
  ['reference.openBeautyFacts.enabled', 'openBeautyFacts'],
  ['reference.openPetFoodFacts.enabled', 'openPetFoodFacts'],
  ['reference.barcodeOfIsrael.enabled', 'barcodeOfIsrael'],
  ['reference.gs1.enabled', 'gs1'],
  ['reference.barcodeOfIsraelLive.enabled', 'barcodeOfIsraelLive'],
  ['reference.wizstore.enabled', 'wizstore'],
  ['reference.upcitemdb.enabled', 'upcitemdb'],
] as const;

/** The numeric settings of the reference card: setting key and translation block. */
const REFERENCE_NUMBERS = [
  ['reference.priceFile.maxStoresPerChain', 'maxStores'],
  ['reference.wizstore.dailyBudget', 'wizstoreBudget'],
  ['reference.upcitemdb.dailyBudget', 'upcitemdbBudget'],
] as const;

const ISRAEL_ONLY = 'reference.openFoodFacts.israelOnly';

/** The WizStore key is WRITE-ONLY: this form can set or remove it, and shows only whether one exists. */
function WizstoreKey({ settings }: { settings: SettingsResponse }) {
  const { t } = useTranslation('settings');
  const errorMessage = useErrorMessage();
  const patch = usePatchSettings();
  const [value, setValue] = useState('');
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const status = settings.secrets.wizstoreApiKey;

  async function send(next: string | null): Promise<void> {
    setMessage(null);
    try {
      await patch.mutateAsync({ changes: {}, wizstoreApiKey: next });
      setValue('');
      setMessage({ kind: 'ok', text: next === null ? t('reference.key.removed') : t('reference.key.saved') });
    } catch (failure) {
      setMessage({ kind: 'error', text: errorMessage(failure) });
    }
  }

  return (
    <div className="rounded-xl bg-slate-50 p-4 dark:bg-slate-800/60">
      <h3 className="font-semibold">{t('reference.key.heading')}</h3>
      <p className={`mt-1 text-sm font-medium ${status.configured ? 'text-emerald-700 dark:text-emerald-300' : 'text-slate-600 dark:text-slate-300'}`}>
        {status.configured
          ? t('reference.key.set', { source: status.source === 'environment' ? t('reference.key.sourceEnvironment') : t('reference.key.sourceSettings') })
          : t('reference.key.notSet')}
      </p>
      <div className="mt-3">
        <TextSetting label={t('reference.key.input')} hint={t('reference.key.hint')} type="password" dir="ltr" value={value} onChange={setValue} />
      </div>
      <div className="mt-3 flex flex-wrap gap-3">
        <Button disabled={value.trim().length < 8} loading={patch.isPending} onClick={() => void send(value.trim())}>
          {t('reference.key.save')}
        </Button>
        <Button variant="secondary" disabled={status.source !== 'settings' || patch.isPending} onClick={() => void send(null)}>
          {t('reference.key.remove')}
        </Button>
      </div>
      {message ? (
        <p role={message.kind === 'error' ? 'alert' : 'status'} className={`mt-3 text-sm font-medium ${message.kind === 'error' ? 'text-red-700 dark:text-red-300' : 'text-emerald-700 dark:text-emerald-300'}`}>
          {message.text}
        </p>
      ) : null}
    </div>
  );
}

export function ReferenceSection({ settings }: { settings: SettingsResponse }) {
  const { t } = useTranslation('settings');
  const form = useSectionForm(settings, [...SOURCE_TOGGLES.map(([key]) => key), ...REFERENCE_NUMBERS.map(([key]) => key), ISRAEL_ONLY]);
  // A server that has not been restarted since the last update does not know the newest keys yet: leave them out.
  const known = (key: string): boolean => key in settings.values;
  return (
    <Card title={t('reference.heading')} description={t('reference.intro')}>
      {SOURCE_TOGGLES.filter(([key]) => known(key)).map(([key, label]) => (
        <Toggle key={key} label={t(`reference.sources.${label}`)} checked={form.flag(key)} onChange={(v) => form.setFlag(key, v)} />
      ))}
      {known(ISRAEL_ONLY) ? (
        <Toggle label={t('reference.israelOnly.label')} hint={t('reference.israelOnly.hint')} checked={form.flag(ISRAEL_ONLY)} onChange={(v) => form.setFlag(ISRAEL_ONLY, v)} />
      ) : null}
      {REFERENCE_NUMBERS.filter(([key]) => known(key)).map(([key, block]) => (
        <TextSetting key={key} label={t(`reference.${block}.label`)} hint={t(`reference.${block}.hint`)} inputMode="numeric" value={form.text(key)} onChange={(v) => form.setText(key, v)} />
      ))}
      <SaveBar form={form} />
      <WizstoreKey settings={settings} />
    </Card>
  );
}
