import { useTranslation } from 'react-i18next';
import type { CountSessionStatus } from '@stockcounter/shared';
import { Badge } from '../products/kit/states';

const TONES = { ACTIVE: 'green', COMPLETED: 'indigo', ARCHIVED: 'slate' } as const;

/** Translate a session status; unknown values (a status added later) are shown as they are. */
export function useStatusLabel(): (status: string) => string {
  const { t } = useTranslation('sessions');
  return (status) => (status === 'ACTIVE' || status === 'COMPLETED' || status === 'ARCHIVED' ? t(`status.${status}`) : status);
}

export function StatusBadge({ status }: { status: CountSessionStatus }) {
  const label = useStatusLabel();
  return <Badge tone={TONES[status]}>{label(status)}</Badge>;
}
