import { useEffect, useRef } from 'react';
import { BarChart, HeatmapChart, LineChart, PieChart } from 'echarts/charts';
import { GridComponent, LegendComponent, TooltipComponent, VisualMapComponent } from 'echarts/components';
import * as echarts from 'echarts/core';
import type { ECharts, EChartsCoreOption } from 'echarts/core';
import { CanvasRenderer } from 'echarts/renderers';

// Tree-shaken: only the chart types, components and renderer this feature uses are bundled.
echarts.use([BarChart, LineChart, PieChart, HeatmapChart, GridComponent, TooltipComponent, LegendComponent, VisualMapComponent, CanvasRenderer]);

export interface EChartProps {
  option: EChartsCoreOption;
  /** Pixel height; the width follows the container and every resize. */
  height?: number;
  /** Accessible name of the chart (a text summary for screen readers). */
  ariaLabel: string;
}

/**
 * A thin wrapper around one ECharts instance: it creates the chart once, re-applies the option when it changes,
 * resizes with its container and disposes on unmount. Options come from `chartOptions.ts` (dark / light and RTL aware).
 */
export function EChart({ option, height = 280, ariaLabel }: EChartProps) {
  const element = useRef<HTMLDivElement>(null);
  const chart = useRef<ECharts | null>(null);

  useEffect(() => {
    const node = element.current;
    if (!node) return undefined;
    const instance = echarts.init(node, undefined, { renderer: 'canvas' });
    chart.current = instance;
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(() => instance.resize()) : null;
    observer?.observe(node);
    return () => {
      observer?.disconnect();
      instance.dispose();
      chart.current = null;
    };
  }, []);

  useEffect(() => {
    // notMerge: a new filter must not leave series of the old data behind.
    chart.current?.setOption(option, { notMerge: true });
  }, [option]);

  return <div ref={element} role="img" aria-label={ariaLabel} style={{ height, width: '100%' }} />;
}
