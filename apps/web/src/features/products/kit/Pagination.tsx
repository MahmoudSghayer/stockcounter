import { useTranslation } from 'react-i18next';
import { Button } from '../../../components/ui/Button';
import { useFormatters } from './format';

export interface PaginationProps {
  page: number;
  pageSize: number;
  total: number;
  onPage: (page: number) => void;
  disabled?: boolean;
}

/** "Page 2 of 5 · 237 results" with large previous/next buttons (text only, so it works in RTL). */
export function Pagination({ page, pageSize, total, onPage, disabled = false }: PaginationProps) {
  const { t } = useTranslation('products');
  const fmt = useFormatters();
  const pages = Math.max(1, Math.ceil(total / pageSize));
  if (total <= pageSize && page === 1) return null;
  return (
    <nav aria-label={t('kit.pagination.label')} className="flex items-center justify-between gap-3">
      <Button variant="secondary" disabled={disabled || page <= 1} onClick={() => onPage(page - 1)}>
        {t('kit.pagination.previous')}
      </Button>
      <p className="text-center text-sm text-slate-600 dark:text-slate-300" aria-live="polite">
        {t('kit.pagination.status', { page: fmt.number(page), pages: fmt.number(pages), total: fmt.number(total) })}
      </p>
      <Button variant="secondary" disabled={disabled || page >= pages} onClick={() => onPage(page + 1)}>
        {t('kit.pagination.next')}
      </Button>
    </nav>
  );
}
