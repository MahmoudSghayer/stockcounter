import { useTranslation } from 'react-i18next';
import { ApiError } from './client';

/** `const message = useErrorMessage(); message(error)` → the translated text for an API error code. */
export function useErrorMessage(): (error: unknown) => string {
  const { t } = useTranslation('common');
  return (error) => {
    const code = error instanceof ApiError ? error.code : 'UNKNOWN';
    return t(`errors.${code}`);
  };
}
