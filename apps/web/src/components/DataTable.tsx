import { useMemo } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { RowData } from '@tanstack/react-table';
import {
  columnFilteringFeature,
  createColumnHelper,
  createFilteredRowModel,
  createSortedRowModel,
  filterFn_includesString,
  globalFilteringFeature,
  rowSortingFeature,
  sortFn_basic,
  sortFn_text,
  tableFeatures,
  useTable,
} from '@tanstack/react-table';
import { Icon } from './ui/Icon';
import { Spinner } from './Spinner';
import { cn } from './ui/cn';
import { inputClass } from './ui/Field';

/** TanStack Table v9 features used by every DataTable (module scope: they must be stable). */
const features = tableFeatures({
  columnFilteringFeature,
  globalFilteringFeature,
  rowSortingFeature,
  filteredRowModel: createFilteredRowModel(),
  sortedRowModel: createSortedRowModel(),
  filterFns: { includesString: filterFn_includesString },
  sortFns: { basic: sortFn_basic, text: sortFn_text },
});

export interface DataTableColumn<T> {
  id: string;
  header: string;
  /** Raw value: used for sorting and for the search box. */
  accessor: (row: T) => string | number | null | undefined;
  /** Custom cell content (default: the accessor value as text). It is NOT searched; the accessor value is. */
  cell?: (row: T) => ReactNode;
  /** `number` sorts numerically, `text` (default) sorts as locale-aware text. */
  type?: 'text' | 'number';
  /** Default true. */
  sortable?: boolean;
  align?: 'start' | 'end' | 'center';
  className?: string;
}

export interface DataTableProps<T> {
  data: readonly T[];
  /** Keep this array's identity stable (module constant or `useMemo`), it is turned into table columns. */
  columns: readonly DataTableColumn<T>[];
  getRowId?: (row: T, index: number) => string;
  /** Show the search box (default true). */
  searchable?: boolean;
  searchPlaceholder?: string;
  initialSort?: { id: string; desc?: boolean };
  onRowClick?: (row: T) => void;
  loading?: boolean;
  emptyMessage?: ReactNode;
  /** Accessible table name. */
  caption?: string;
  className?: string;
}

const ALIGN = { start: 'text-start', end: 'text-end', center: 'text-center' } as const;

function buildColumns<T extends RowData>(definitions: readonly DataTableColumn<T>[]) {
  const helper = createColumnHelper<typeof features, T>();
  return helper.columns(
    definitions.map((def) =>
      helper.accessor((row: T) => def.accessor(row) ?? '', {
        id: def.id,
        header: def.header,
        sortFn: def.type === 'number' ? 'basic' : 'text',
        enableSorting: def.sortable !== false,
        // TanStack sorts number columns descending first; keep every column ascending-first.
        sortDescFirst: false,
        cell: (ctx) => (def.cell ? def.cell(ctx.row.original) : String(def.accessor(ctx.row.original) ?? '')),
      }),
    ),
  );
}

/**
 * Sortable, searchable table (TanStack Table v9). Tap a header to sort (tap again to reverse),
 * type in the box to filter rows by any column's accessor value. Wide tables scroll sideways on phones.
 *
 *   <DataTable data={rows} columns={COLUMNS} onRowClick={(row) => open(row.id)} />
 */
export function DataTable<T extends RowData>({
  data,
  columns,
  getRowId,
  searchable = true,
  searchPlaceholder,
  initialSort,
  onRowClick,
  loading = false,
  emptyMessage,
  caption,
  className,
}: DataTableProps<T>) {
  const { t } = useTranslation('components');
  const tableColumns = useMemo(() => buildColumns(columns), [columns]);

  const table = useTable({
    features,
    columns: tableColumns,
    data,
    globalFilterFn: 'includesString',
    ...(getRowId ? { getRowId: (row: T, index: number) => getRowId(row, index) } : {}),
    ...(initialSort ? { initialState: { sorting: [{ id: initialSort.id, desc: initialSort.desc ?? false }] } } : {}),
  });

  const rows = table.getRowModel().rows;
  const search = String((table.state.globalFilter as string | undefined) ?? '');
  const alignOf = (id: string) => ALIGN[columns.find((c) => c.id === id)?.align ?? 'start'];
  const classOf = (id: string) => columns.find((c) => c.id === id)?.className;

  const onRowKey = (event: KeyboardEvent<HTMLTableRowElement>, row: T) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      onRowClick?.(row);
    }
  };

  return (
    <div className={cn('space-y-3', className)}>
      {searchable ? (
        <div className="relative">
          <Icon name="search" className="pointer-events-none absolute inset-y-0 start-3 my-auto size-5 text-slate-400" />
          <input
            type="search"
            value={search}
            onChange={(e) => table.setGlobalFilter(e.target.value)}
            placeholder={searchPlaceholder ?? t('dataTable.search')}
            aria-label={searchPlaceholder ?? t('dataTable.search')}
            className={cn(inputClass, 'ps-11')}
          />
        </div>
      ) : null}

      <div className="overflow-x-auto rounded-2xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
        <table className="w-full min-w-max border-collapse text-base">
          {caption ? <caption className="sr-only">{caption}</caption> : null}
          <thead className="bg-slate-50 dark:bg-slate-800/70">
            {table.getHeaderGroups().map((group) => (
              <tr key={group.id}>
                {group.headers.map((header) => {
                  const sorted = header.column.getIsSorted();
                  const canSort = header.column.getCanSort();
                  return (
                    <th
                      key={header.id}
                      scope="col"
                      aria-sort={sorted === 'asc' ? 'ascending' : sorted === 'desc' ? 'descending' : canSort ? 'none' : undefined}
                      className={cn('whitespace-nowrap px-4 py-0 text-sm font-semibold text-slate-600 dark:text-slate-300', alignOf(header.column.id))}
                    >
                      {header.isPlaceholder ? null : canSort ? (
                        <button
                          type="button"
                          onClick={header.column.getToggleSortingHandler()}
                          title={sorted === 'asc' ? t('dataTable.sortDescending') : t('dataTable.sortAscending')}
                          className="inline-flex min-h-12 items-center gap-1.5 hover:text-slate-900 dark:hover:text-white"
                        >
                          <table.FlexRender header={header} />
                          <Icon
                            name={sorted === 'desc' ? 'chevronDown' : 'chevronUp'}
                            className={cn('size-4', sorted ? 'opacity-100' : 'opacity-25')}
                          />
                        </button>
                      ) : (
                        <span className="inline-flex min-h-12 items-center">
                          <table.FlexRender header={header} />
                        </span>
                      )}
                    </th>
                  );
                })}
              </tr>
            ))}
          </thead>
          <tbody>
            {loading ? (
              <tr>
                <td colSpan={columns.length} className="py-10 text-center">
                  <span className="inline-flex items-center gap-2 text-slate-500">
                    <Spinner /> {t('dataTable.loading')}
                  </span>
                </td>
              </tr>
            ) : rows.length === 0 ? (
              <tr>
                <td colSpan={columns.length} className="py-10 text-center text-slate-500 dark:text-slate-400">
                  {search ? t('dataTable.noMatches') : (emptyMessage ?? t('dataTable.empty'))}
                </td>
              </tr>
            ) : (
              rows.map((row) => (
                <tr
                  key={row.id}
                  onClick={onRowClick ? () => onRowClick(row.original) : undefined}
                  onKeyDown={onRowClick ? (e) => onRowKey(e, row.original) : undefined}
                  tabIndex={onRowClick ? 0 : undefined}
                  className={cn(
                    'border-t border-slate-100 dark:border-slate-800',
                    onRowClick && 'cursor-pointer hover:bg-indigo-50/60 dark:hover:bg-indigo-950/30',
                  )}
                >
                  {row.getAllCells().map((cell) => (
                    <td key={cell.id} className={cn('min-h-12 px-4 py-3 align-middle', alignOf(cell.column.id), classOf(cell.column.id))}>
                      <table.FlexRender cell={cell} />
                    </td>
                  ))}
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
      <p className="text-sm text-slate-500 dark:text-slate-400" aria-live="polite">
        {t('dataTable.rows', { count: rows.length })}
      </p>
    </div>
  );
}
