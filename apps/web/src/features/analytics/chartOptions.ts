import type { EChartsCoreOption } from 'echarts/core';
import type { ActionCountPoint, DailyPoint, HeatmapCell, HourOfDayPoint, Locale, ScansPerUserPoint } from '@stockcounter/shared';
import { formatDay, formatHour, formatNumber, weekdayName } from './format';

/**
 * Pure builders: data in, ECharts option out (no canvas, so they are unit-testable). Every builder takes the
 * environment (dark/light, RTL) and the translated labels from the caller.
 *
 * RTL: value axes of horizontal bars grow from the right, the vertical axis sits on the right, legends and tooltips
 * are right-aligned. Time still runs left to right (digits and dates are LTR, as in every Hebrew dashboard).
 */

export interface ChartEnv {
  dark: boolean;
  rtl: boolean;
  locale: Locale;
}

/** A colour-blind-safe palette (indigo, sky, emerald, amber, rose, violet, teal, pink, lime, slate). */
export const SERIES_COLORS = ['#4f46e5', '#0284c7', '#059669', '#d97706', '#e11d48', '#7c3aed', '#0d9488', '#db2777', '#65a30d', '#64748b'] as const;
export const COLOR = { scans: '#4f46e5', actions: '#0284c7', added: '#059669', removed: '#e11d48' } as const;

function palette(env: ChartEnv) {
  return {
    text: env.dark ? '#e2e8f0' : '#334155',
    subtle: env.dark ? '#94a3b8' : '#64748b',
    grid: env.dark ? '#334155' : '#e2e8f0',
    surface: env.dark ? '#0f172a' : '#ffffff',
    emptyCell: env.dark ? '#1e293b' : '#f1f5f9',
  };
}

function base(env: ChartEnv): EChartsCoreOption {
  const p = palette(env);
  return {
    color: [...SERIES_COLORS],
    animationDuration: 300,
    textStyle: { color: p.text },
    // Off on purpose: ECharts' generated description is English-only and would replace the translated aria-label of <EChart>.
    aria: { enabled: false },
    tooltip: {
      backgroundColor: p.surface,
      borderColor: p.grid,
      textStyle: { color: p.text },
      extraCssText: env.rtl ? 'direction: rtl; text-align: right;' : '',
    },
    legend: { textStyle: { color: p.text }, top: 0, ...(env.rtl ? { right: 0 } : { left: 0 }) },
  };
}

function valueAxis(env: ChartEnv, extra: Record<string, unknown> = {}) {
  const p = palette(env);
  return {
    type: 'value',
    minInterval: 1,
    axisLabel: { color: p.subtle },
    splitLine: { lineStyle: { color: p.grid } },
    ...extra,
  };
}

function categoryAxis(env: ChartEnv, data: string[], extra: Record<string, unknown> = {}) {
  const p = palette(env);
  return {
    type: 'category',
    data,
    axisLabel: { color: p.subtle, hideOverlap: true },
    axisLine: { lineStyle: { color: p.grid } },
    axisTick: { show: false },
    ...extra,
  };
}

export interface BarLabels {
  scans: string;
}

/** Horizontal bars: total scans per user, highest first. */
export function scansPerUserOption(points: ScansPerUserPoint[], env: ChartEnv, labels: BarLabels): EChartsCoreOption {
  const p = palette(env);
  return {
    ...base(env),
    legend: { show: false },
    grid: { top: 8, bottom: 8, left: 8, right: 24, containLabel: true },
    tooltip: { ...(base(env).tooltip as object), trigger: 'axis', axisPointer: { type: 'shadow' } },
    xAxis: valueAxis(env, { inverse: env.rtl }),
    yAxis: categoryAxis(env, points.map((u) => u.displayName), {
      inverse: true,
      position: env.rtl ? 'right' : 'left',
      axisLabel: { color: p.text, width: 120, overflow: 'truncate' },
    }),
    series: [
      {
        name: labels.scans,
        type: 'bar',
        data: points.map((u) => u.scans),
        itemStyle: { color: COLOR.scans, borderRadius: 4 },
        label: { show: true, position: env.rtl ? 'left' : 'right', color: p.text },
        barMaxWidth: 28,
      },
    ],
  };
}

export interface DailyLabels {
  scans: string;
  actions: string;
}

/** Line: scans per day (and every operation per day, lighter) across the filtered range. */
export function dailyScansOption(daily: DailyPoint[], env: ChartEnv, labels: DailyLabels): EChartsCoreOption {
  return {
    ...base(env),
    grid: { top: 36, bottom: 8, left: 8, right: 16, containLabel: true },
    tooltip: { ...(base(env).tooltip as object), trigger: 'axis' },
    xAxis: categoryAxis(env, daily.map((d) => formatDay(d.date, env.locale)), { boundaryGap: false }),
    yAxis: valueAxis(env, { position: env.rtl ? 'right' : 'left' }),
    series: [
      {
        name: labels.scans,
        type: 'line',
        data: daily.map((d) => d.scans),
        symbolSize: 6,
        lineStyle: { width: 3, color: COLOR.scans },
        itemStyle: { color: COLOR.scans },
        areaStyle: { opacity: 0.12, color: COLOR.scans },
      },
      {
        name: labels.actions,
        type: 'line',
        data: daily.map((d) => d.actions),
        symbolSize: 4,
        lineStyle: { width: 2, type: 'dashed', color: COLOR.actions },
        itemStyle: { color: COLOR.actions },
      },
    ],
  };
}

export interface UnitsLabels {
  added: string;
  removed: string;
}

/** Stacked bars: units added (up) against units removed (down), per day. The tooltip shows both as positive numbers. */
export function unitsStackedOption(daily: DailyPoint[], env: ChartEnv, labels: UnitsLabels): EChartsCoreOption {
  return {
    ...base(env),
    grid: { top: 36, bottom: 8, left: 8, right: 16, containLabel: true },
    tooltip: {
      ...(base(env).tooltip as object),
      trigger: 'axis',
      axisPointer: { type: 'shadow' },
      valueFormatter: (value: unknown) => formatNumber(Math.abs(Number(value)), env.locale),
    },
    xAxis: categoryAxis(env, daily.map((d) => formatDay(d.date, env.locale))),
    yAxis: valueAxis(env, {
      position: env.rtl ? 'right' : 'left',
      axisLabel: { color: palette(env).subtle, formatter: (value: number) => formatNumber(Math.abs(value), env.locale) },
    }),
    series: [
      { name: labels.added, type: 'bar', stack: 'units', data: daily.map((d) => d.unitsAdded), itemStyle: { color: COLOR.added }, barMaxWidth: 36 },
      { name: labels.removed, type: 'bar', stack: 'units', data: daily.map((d) => -d.unitsRemoved), itemStyle: { color: COLOR.removed }, barMaxWidth: 36 },
    ],
  };
}

export interface DonutItem {
  name: string;
  value: number;
}

/** Donut: share of each action type (or category). Items with 0 are dropped. */
export function donutOption(items: DonutItem[], env: ChartEnv): EChartsCoreOption {
  const p = palette(env);
  return {
    ...base(env),
    legend: { ...(base(env).legend as object), type: 'scroll', top: undefined, bottom: 0 },
    tooltip: { ...(base(env).tooltip as object), trigger: 'item' },
    series: [
      {
        type: 'pie',
        radius: ['46%', '70%'],
        center: ['50%', '44%'],
        avoidLabelOverlap: true,
        itemStyle: { borderColor: p.surface, borderWidth: 2, borderRadius: 4 },
        label: { show: false },
        emphasis: { label: { show: true, fontWeight: 'bold', color: p.text } },
        data: items.filter((i) => i.value > 0),
      },
    ],
  };
}

export interface HeatmapLabels {
  actions: string;
}

/** Weekday × hour grid of activity (Sunday at the top). Empty slots stay visibly empty. */
export function heatmapOption(cells: HeatmapCell[], env: ChartEnv, labels: HeatmapLabels): EChartsCoreOption {
  const p = palette(env);
  const max = Math.max(1, ...cells.map((c) => c.actions));
  const weekdays = Array.from({ length: 7 }, (_, d) => weekdayName(d, env.locale));
  const hours = Array.from({ length: 24 }, (_, h) => String(h).padStart(2, '0'));
  return {
    ...base(env),
    legend: { show: false },
    grid: { top: 8, bottom: 52, left: 8, right: 8, containLabel: true },
    tooltip: {
      ...(base(env).tooltip as object),
      trigger: 'item',
      formatter: (params: { value: [number, number, number] }) => {
        const [hour, weekday, value] = params.value;
        return `${weekdayName(weekday, env.locale, 'long')} ${formatHour(hour)}<br/>${labels.actions}: <b>${formatNumber(value, env.locale)}</b>`;
      },
    },
    xAxis: categoryAxis(env, hours, { splitArea: { show: false } }),
    yAxis: categoryAxis(env, weekdays, { inverse: true, position: env.rtl ? 'right' : 'left', axisLabel: { color: p.text } }),
    visualMap: {
      min: 0,
      max,
      calculable: false,
      orient: 'horizontal',
      left: 'center',
      bottom: 0,
      itemWidth: 14,
      itemHeight: 140,
      textStyle: { color: p.subtle },
      inRange: { color: [p.emptyCell, '#c7d2fe', '#818cf8', '#4f46e5', '#312e81'] },
    },
    series: [
      {
        name: labels.actions,
        type: 'heatmap',
        data: cells.map((c) => [c.hour, c.weekday, c.actions]),
        itemStyle: { borderColor: p.surface, borderWidth: 1, borderRadius: 2 },
        emphasis: { itemStyle: { borderColor: p.text, borderWidth: 1 } },
      },
    ],
  };
}

/** Bars: scans per local hour of the day (24 bars). */
export function hourOfDayOption(hours: HourOfDayPoint[], env: ChartEnv, labels: BarLabels): EChartsCoreOption {
  return {
    ...base(env),
    legend: { show: false },
    grid: { top: 12, bottom: 8, left: 8, right: 16, containLabel: true },
    tooltip: { ...(base(env).tooltip as object), trigger: 'axis', axisPointer: { type: 'shadow' } },
    xAxis: categoryAxis(env, hours.map((h) => String(h.hour).padStart(2, '0'))),
    yAxis: valueAxis(env, { position: env.rtl ? 'right' : 'left' }),
    series: [{ name: labels.scans, type: 'bar', data: hours.map((h) => h.scans), itemStyle: { color: COLOR.scans, borderRadius: [3, 3, 0, 0] }, barMaxWidth: 22 }],
  };
}

/** Action counts → donut items (translated names, biggest first). */
export function actionItems(actions: ActionCountPoint[], nameOf: (action: ActionCountPoint['action']) => string): DonutItem[] {
  return actions.map((a) => ({ name: nameOf(a.action), value: a.count }));
}
