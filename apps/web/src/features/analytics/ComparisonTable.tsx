import { useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import type { Locale, UserComparisonRow } from '@stockcounter/shared';
import { DataTable } from '../../components/DataTable';
import type { DataTableColumn } from '../../components/DataTable';
import { formatDateTime, formatNumber } from './format';

interface ComparisonTableProps {
  rows: UserComparisonRow[];
  locale: Locale;
  timezone: string;
  loading?: boolean;
  /** Query string that keeps the filter on the way to a user's page (without the user). */
  search: string;
}

/**
 * User comparison (SPEC §11B): every column sorts, the box searches, a row opens that user's page. The columns come
 * from the server exactly as the Excel report has them, so the screen and the export always agree.
 */
export function ComparisonTable({ rows, locale, timezone, loading = false, search }: ComparisonTableProps) {
  const { t } = useTranslation('analytics');
  const navigate = useNavigate();

  const columns = useMemo<DataTableColumn<UserComparisonRow>[]>(() => {
    const num = (id: string, header: string, pick: (row: UserComparisonRow) => number | null, digits = 0): DataTableColumn<UserComparisonRow> => ({
      id,
      header,
      type: 'number',
      align: 'end',
      accessor: (row) => pick(row),
      cell: (row) => <span className="ltr-isolate tabular-nums">{formatNumber(pick(row), locale, digits)}</span>,
    });
    return [
      {
        id: 'user',
        header: t('table.user'),
        accessor: (row) => `${row.user.displayName} ${row.user.username}`,
        cell: (row) => (
          <div>
            <div className="font-semibold">{row.user.displayName}</div>
            <div className="text-sm text-slate-500 dark:text-slate-400">
              <span className="ltr-isolate">{row.user.username}</span>
              {row.user.isActive ? null : <span className="ms-2 rounded bg-slate-200 px-1.5 text-xs dark:bg-slate-700">{t('table.inactive')}</span>}
            </div>
          </div>
        ),
      },
      num('scans', t('table.scans'), (r) => r.metrics.scans),
      num('productsHandled', t('table.productsHandled'), (r) => r.metrics.productsHandled),
      num('unitsAdded', t('table.unitsAdded'), (r) => r.metrics.unitsAdded),
      num('unitsRemoved', t('table.unitsRemoved'), (r) => r.metrics.unitsRemoved),
      num('corrections', t('table.corrections'), (r) => r.metrics.corrections),
      num('priceChanges', t('table.priceChanges'), (r) => r.metrics.priceChanges),
      num('productsCreated', t('table.productsCreated'), (r) => r.metrics.productsCreated),
      num('totalActions', t('table.totalActions'), (r) => r.metrics.totalActions),
      num('avgScansPerHour', t('table.avgScansPerHour'), (r) => r.metrics.avgScansPerHour, 2),
      {
        id: 'lastActivityAt',
        header: t('table.lastActivity'),
        type: 'number',
        accessor: (row) => (row.metrics.lastActivityAt ? Date.parse(row.metrics.lastActivityAt) : null),
        cell: (row) => <span className="whitespace-nowrap">{formatDateTime(row.metrics.lastActivityAt, locale, timezone)}</span>,
      },
    ];
  }, [t, locale, timezone]);

  return (
    <DataTable
      data={rows}
      columns={columns}
      getRowId={(row) => row.user.id}
      initialSort={{ id: 'totalActions', desc: true }}
      searchPlaceholder={t('table.search')}
      caption={t('table.caption')}
      loading={loading}
      emptyMessage={t('table.empty')}
      onRowClick={(row) => navigate(`/analytics/users/${row.user.id}${search}`)}
    />
  );
}
