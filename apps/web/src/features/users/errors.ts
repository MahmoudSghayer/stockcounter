import { useTranslation } from 'react-i18next';
import { ApiError } from '../../api/client';
import { useErrorMessage } from '../../api/useErrorMessage';

/**
 * Like `useErrorMessage`, but the user-management rules that answer 422 with a `details.reason` get their own sentence:
 * the last active administrator cannot be demoted or deactivated, and nobody deactivates their own account.
 */
export function useUserErrorMessage(): (error: unknown) => string {
  const { t } = useTranslation('users');
  const generic = useErrorMessage();
  return (error) => {
    if (error instanceof ApiError && error.code === 'UNPROCESSABLE') {
      const reason = (error.details as { reason?: string } | undefined)?.reason;
      if (reason === 'LAST_ADMIN') return t('errors.lastAdmin');
      if (reason === 'SELF_DEACTIVATE') return t('deactivate.self');
    }
    return generic(error);
  };
}
