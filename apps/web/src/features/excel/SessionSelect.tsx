import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Locale } from '@stockcounter/shared';
import { inputClass } from '../../components/ui/Field';
import { useExportSessions } from './api';

/**
 * Which inventory session an export is for. The chosen one (e.g. from `/excel?session=<id>`), else the active one, else
 * the newest: derived, so there is no effect to keep in sync.
 */
export function useSessionChoice(initialSessionId = '') {
  const sessions = useExportSessions();
  const [chosenSessionId, setSessionId] = useState(initialSessionId);
  const items = sessions.data?.items ?? [];
  const sessionId = items.some((s) => s.id === chosenSessionId) ? chosenSessionId : ((items.find((s) => s.status === 'ACTIVE') ?? items[0])?.id ?? '');
  return { items, sessionId, setSessionId, isFetched: sessions.isFetched };
}

export type SessionChoice = ReturnType<typeof useSessionChoice>;

/** The session picker shared by the workbook export and the printable count book. */
export function SessionSelect({ choice, id }: { choice: SessionChoice; id: string }) {
  const { t, i18n } = useTranslation('excel');
  const uiLocale: Locale = i18n.resolvedLanguage === 'en' ? 'en' : 'he';
  return (
    <div>
      <label htmlFor={id} className="mb-1.5 block text-sm font-medium">
        {t('export.session')}
      </label>
      <select id={id} className={`${inputClass} appearance-none pe-8`} value={choice.sessionId} onChange={(e) => choice.setSessionId(e.target.value)}>
        {choice.items.map((session) => (
          <option key={session.id} value={session.id}>
            {t('export.sessionOption', {
              name: session.name,
              status: t(`export.status.${session.status}`),
              date: new Date(session.createdAt).toLocaleDateString(uiLocale),
            })}
          </option>
        ))}
      </select>
    </div>
  );
}
