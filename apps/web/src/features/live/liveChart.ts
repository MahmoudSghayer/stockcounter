import type { EChartsCoreOption } from 'echarts/core';
import type { LiveBucket } from '@stockcounter/shared';
import { SERIES_COLORS } from '../analytics/chartOptions';
import type { ChartEnv } from '../analytics/chartOptions';

/**
 * One worker's scans per 10 minutes: a small bar chart. A pure builder (data in, option out) so it is unit-testable.
 * Dark/light and RTL aware like every other chart: the value axis sits on the right in Hebrew, time still runs left to right.
 */
export function workerScansOption(
  series: number[],
  buckets: LiveBucket[],
  env: ChartEnv,
  options: { name: string; colorIndex: number; big: boolean },
): EChartsCoreOption {
  const text = env.dark ? '#cbd5e1' : '#475569';
  const grid = env.dark ? '#334155' : '#e2e8f0';
  const surface = env.dark ? '#0f172a' : '#ffffff';
  const fontSize = options.big ? 15 : 11;
  return {
    animationDuration: 250,
    aria: { enabled: false },
    textStyle: { color: text, fontSize },
    grid: { top: 10, bottom: 4, left: 4, right: 8, containLabel: true },
    tooltip: {
      trigger: 'axis',
      axisPointer: { type: 'shadow' },
      backgroundColor: surface,
      borderColor: grid,
      textStyle: { color: text },
      extraCssText: env.rtl ? 'direction: rtl; text-align: right;' : '',
    },
    xAxis: {
      type: 'category',
      data: buckets.map((bucket) => bucket.label),
      axisLabel: { color: text, fontSize, hideOverlap: true },
      axisLine: { lineStyle: { color: grid } },
      axisTick: { show: false },
    },
    yAxis: {
      type: 'value',
      minInterval: 1,
      splitNumber: 2,
      position: env.rtl ? 'right' : 'left',
      axisLabel: { color: text, fontSize },
      splitLine: { lineStyle: { color: grid } },
    },
    series: [
      {
        name: options.name,
        type: 'bar',
        data: series,
        barMaxWidth: options.big ? 28 : 16,
        itemStyle: { color: SERIES_COLORS[options.colorIndex % SERIES_COLORS.length], borderRadius: [3, 3, 0, 0] },
      },
    ],
  };
}
