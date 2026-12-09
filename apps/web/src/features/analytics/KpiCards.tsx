import { useTranslation } from 'react-i18next';
import { formatILS } from '@stockcounter/shared';
import type { AnalyticsKpisResponse, AnalyticsMetrics, Locale } from '@stockcounter/shared';
import { cn } from '../../components/ui/cn';
import { formatDateTime, formatNumber } from './format';

interface Card {
  id: string;
  label: string;
  value: string;
  hint?: string | undefined;
  /** The exact definition, shown as a tooltip. */
  title?: string | undefined;
  tone?: 'default' | 'good' | 'bad';
}

function KpiGrid({ cards }: { cards: Card[] }) {
  return (
    <dl className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
      {cards.map((card) => (
        <div
          key={card.id}
          data-testid={`kpi-${card.id}`}
          title={card.title}
          className="rounded-2xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900"
        >
          <dt className="text-sm font-medium text-slate-500 dark:text-slate-400">{card.label}</dt>
          <dd
            className={cn(
              'mt-1 text-2xl font-bold tabular-nums',
              card.tone === 'good' && 'text-emerald-600 dark:text-emerald-400',
              card.tone === 'bad' && 'text-rose-600 dark:text-rose-400',
              (!card.tone || card.tone === 'default') && 'text-slate-900 dark:text-slate-50',
            )}
          >
            <span className="ltr-isolate">{card.value}</span>
          </dd>
          {card.hint ? <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">{card.hint}</p> : null}
        </div>
      ))}
    </dl>
  );
}

/** The metric cards shared by the global dashboard and the user page (SPEC §11A / §11C). */
export function metricCards(metrics: AnalyticsMetrics, locale: Locale, t: ReturnType<typeof useTranslation<'analytics'>>['t']): Card[] {
  const n = (value: number | null, digits = 0) => formatNumber(value, locale, digits);
  return [
    { id: 'scans', label: t('kpi.scans'), value: n(metrics.scans), hint: t('kpi.scansSplit', { camera: n(metrics.cameraScans), manual: n(metrics.manualScans) }), title: t('definitions.scans') },
    { id: 'productsHandled', label: t('kpi.productsHandled'), value: n(metrics.productsHandled), title: t('definitions.productsHandled') },
    { id: 'unitsAdded', label: t('kpi.unitsAdded'), value: n(metrics.unitsAdded), tone: 'good', title: t('definitions.unitsAdded') },
    { id: 'unitsRemoved', label: t('kpi.unitsRemoved'), value: n(metrics.unitsRemoved), tone: 'bad', hint: t('kpi.netUnits', { count: n(metrics.netUnits) }), title: t('definitions.unitsRemoved') },
    { id: 'quantityOperations', label: t('kpi.quantityOperations'), value: n(metrics.quantityOperations), title: t('definitions.quantityOperations') },
    { id: 'corrections', label: t('kpi.corrections'), value: n(metrics.corrections), title: t('definitions.corrections') },
    { id: 'priceChanges', label: t('kpi.priceChanges'), value: n(metrics.priceChanges), title: t('definitions.priceChanges') },
    { id: 'productsCreated', label: t('kpi.productsCreated'), value: n(metrics.productsCreated), title: t('definitions.productsCreated') },
    { id: 'totalActions', label: t('kpi.totalActions'), value: n(metrics.totalActions), hint: t('kpi.events', { count: n(metrics.totalEvents) }), title: t('definitions.totalActions') },
    { id: 'avgScansPerHour', label: t('kpi.avgScansPerHour'), value: n(metrics.avgScansPerHour, 2), hint: t('kpi.activeHours', { count: n(metrics.activeHours) }), title: t('definitions.avgScansPerHour') },
  ];
}

/** Global KPI cards: users, the shared metrics, and the current inventory value. */
export function KpiCards({ data, locale }: { data: AnalyticsKpisResponse; locale: Locale }) {
  const { t } = useTranslation('analytics');
  const n = (value: number) => formatNumber(value, locale);
  const cards: Card[] = [
    { id: 'registeredUsers', label: t('kpi.registeredUsers'), value: n(data.users.registered), hint: t('kpi.activeAccounts', { count: n(data.users.activeAccounts) }) },
    { id: 'usersWithActivity', label: t('kpi.usersWithActivity'), value: n(data.users.withActivity) },
    ...metricCards(data.metrics, locale, t),
    data.inventory
      ? {
          id: 'inventoryValue',
          label: t('kpi.inventoryValue'),
          value: formatILS(data.inventory.valueAgorot, locale),
          hint: t('kpi.inventoryHint', { name: data.inventory.countSessionName, units: n(data.inventory.units) }),
          title: t('definitions.inventoryValue'),
        }
      : { id: 'inventoryValue', label: t('kpi.inventoryValue'), value: '—', hint: t('kpi.noInventory') },
    { id: 'lastActivity', label: t('kpi.lastActivity'), value: data.metrics.lastActivityAt ? formatDateTime(data.metrics.lastActivityAt, locale, data.range.timezone) : '—' },
  ];
  return <KpiGrid cards={cards} />;
}

/** The user page's cards: the same metrics plus sessions and first / last activity. */
export function UserKpiCards({ metrics, locale, timezone }: { metrics: AnalyticsMetrics; locale: Locale; timezone: string }) {
  const { t } = useTranslation('analytics');
  const cards: Card[] = [
    ...metricCards(metrics, locale, t),
    { id: 'sessions', label: t('kpi.sessions'), value: formatNumber(metrics.sessionsParticipated, locale), title: t('definitions.sessions') },
    { id: 'firstActivity', label: t('kpi.firstActivity'), value: formatDateTime(metrics.firstActivityAt, locale, timezone) },
    { id: 'lastActivity', label: t('kpi.lastActivity'), value: formatDateTime(metrics.lastActivityAt, locale, timezone) },
  ];
  return <KpiGrid cards={cards} />;
}
