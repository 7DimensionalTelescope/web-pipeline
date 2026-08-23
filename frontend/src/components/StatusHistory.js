/**
 * Time-history charts for the System Status Monitor.
 *
 * The dashboard used to show a single sample - whatever the host monitor last
 * wrote. That answers "is the machine busy now?" but not the questions an
 * operator actually has: did memory climb through last night's run, was the
 * network saturated while that batch crawled, how hot did the GPUs get.
 *
 * These are the pieces Dashboard embeds in its existing boxes: a hook that
 * fetches one window for the whole panel, a range picker, and two chart
 * components. They are not a panel of their own - a chart sitting next to the
 * bar showing the same number was two readouts of one fact.
 *
 * Storage is deliberately absent. Disk occupancy moves in hours and the host
 * monitor only refreshes it once a minute, so a chart of it would be a flat
 * line saying less than the bar already on screen; the Storage box keeps its
 * bars. Disk *throughput* is a rate, and is charted under "Disk I/O".
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import axios from 'axios';
import {
  Chart as ChartJS,
  Filler,
  Legend,
  LineElement,
  LinearScale,
  PointElement,
  TimeScale,
  Tooltip,
} from 'chart.js';
import 'chartjs-adapter-date-fns';
import { Line } from 'react-chartjs-2';
import { baseurl, REFRESH_INTERVALS } from '../config';
import { usePolling } from '../hooks/usePolling';
import '../styles/StatusHistory.css';

// Chart.js's registry is global and registering twice is a no-op, so this is
// safe alongside utils/Plotting.js. Done here anyway: these charts must work
// whether or not the QA page has been visited.
ChartJS.register(TimeScale, LinearScale, LineElement, PointElement, Tooltip, Legend, Filler);

export const RANGES = [
  { key: '1h', label: '1 h', hours: 1 },
  { key: '6h', label: '6 h', hours: 6 },
  { key: '24h', label: '24 h', hours: 24 },
  { key: '7d', label: '7 d', hours: 24 * 7 },
  { key: '30d', label: '30 d', hours: 24 * 30 },
];

export const DEFAULT_RANGE = '6h';

export const hoursFor = (key) =>
  (RANGES.find((r) => r.key === key) || RANGES.find((r) => r.key === DEFAULT_RANGE)).hours;

// Colours carry over from the bars these charts replaced, so the eye keeps its
// association between a metric and a hue.
export const CPU_CARD = {
  unit: '%',
  max: 100,
  series: [
    { key: 'cpu_percent', color: '#007BFF' },
    { key: 'mem_percent', color: '#28A745' },
  ],
};

export const NETWORK_CARD = {
  unit: 'Mbps',
  series: [
    { key: 'net_down', color: '#FFA500' },
    { key: 'net_up', color: '#6F42C1' },
  ],
};

export const IO_CARD = {
  unit: 'Mbps',
  series: [
    { key: 'io_read', color: '#FFA500' },
    { key: 'io_write', color: '#6F42C1' },
  ],
};

// One chart for every card rather than one chart each. Of the three things the
// monitor reports per GPU, memory is the least informative here - it sits at
// 14 MB of 81920 on this host - so utilization and temperature are the two
// worth the space. They share an x axis and nothing else, hence the second y.
export const GPU_UTILIZATION_COLORS = ['#6F42C1', '#B07CD8', '#8E5BC4', '#C9A3E4'];
export const GPU_TEMPERATURE_COLORS = ['#DC3545', '#F08080', '#E4606D', '#F4A6A6'];

/** "10 s", "5 min", "2 h" - used to say what a point on the chart actually is. */
export function formatBucket(seconds) {
  if (!seconds || seconds < 60) return `${Math.round(seconds || 0)} s`;
  if (seconds < 3600) return `${Math.round(seconds / 60)} min`;
  return `${Math.round((seconds / 3600) * 10) / 10} h`;
}

/**
 * Tick labels as "how long ago", counting back from the right edge.
 *
 * Clock times were the obvious choice and the wrong one. Chart.js's default
 * 12-hour formats rendered "6:00 p.m.", and on the 24 h view the axis read
 * `6PM | 12AM | 6AM | 6PM` - the same label at both ends, with no way to tell
 * which day you were looking at. Relative labels sidestep that: on a chart
 * anchored to now, "-6h" is unambiguous at any range and reads at a glance.
 * The exact timestamp is still one hover away, in the tooltip.
 *
 * One unit for the whole axis, chosen from the range - mixing "-45m" and "-2h"
 * on one axis makes the spacing look uneven when it is not.
 *
 * Note this replaces `time.displayFormats` rather than complementing it: once
 * `ticks.callback` exists the time scale hands it the raw timestamp and skips
 * the format table entirely. The tooltip takes a different path
 * (getLabelForValue -> tooltipFormat) and is unaffected.
 */
export function makeTickFormatter(hours, endMs) {
  const [unit, size] =
    hours <= 1 ? ['m', 60_000] : hours <= 48 ? ['h', 3_600_000] : ['d', 86_400_000];
  return (value) => {
    const ago = Math.round((endMs - value) / size);
    return ago <= 0 ? 'now' : `-${ago}${unit}`;
  };
}

/**
 * Chart.js points for one column, with breaks where samples are missing.
 *
 * The API omits empty buckets rather than zero-filling them, which is the
 * honest encoding - but Chart.js joins whatever points it is given, so an
 * outage would appear as a straight line drawn confidently across the hours
 * nobody was recording. `spanGaps: false` only breaks the line at an explicit
 * null, so the null has to be put there. A break is inserted whenever
 * consecutive points sit more than 1.5 buckets apart; the half-bucket of slack
 * absorbs the one-sample jitter of a bucket boundary.
 */
export function withGaps(points, column, bucketMs) {
  const out = [];
  points.forEach(([ts, ...values], index) => {
    if (index > 0 && bucketMs > 0 && ts - points[index - 1][0] > bucketMs * 1.5) {
      out.push({ x: ts - bucketMs, y: null });
    }
    out.push({ x: ts, y: values[column] });
  });
  return out;
}

const lineStyle = (color) => ({
  borderColor: color,
  backgroundColor: `${color}22`,
  borderWidth: 2,
  pointRadius: 0,
  tension: 0.25,
  fill: false,
  spanGaps: false,
});

/**
 * Chart.js datasets for one card.
 *
 * Each API point is [timestamp, mean, peak]. When several samples share a
 * bucket the peak is drawn too, thin and dashed: the mean of a five-minute
 * bucket hides exactly the spikes worth looking for - a core pegged for twenty
 * seconds averages away to nothing. At full resolution mean and peak are the
 * same number, so the second line is suppressed rather than drawn on top.
 */
export function buildDatasets(series, metrics, { aggregated, bucketMs = 0 }) {
  const datasets = [];
  series.forEach(({ key, color, label: override, axis }) => {
    const metric = metrics?.[key];
    if (!metric || !metric.points || metric.points.length === 0) return;
    const label = override || metric.label;

    datasets.push({
      label,
      data: withGaps(metric.points, 0, bucketMs),
      ...lineStyle(color),
      ...(axis ? { yAxisID: axis } : {}),
    });

    if (aggregated) {
      datasets.push({
        label: `${label} (peak)`,
        data: withGaps(metric.points, 1, bucketMs),
        ...lineStyle(color),
        borderWidth: 1,
        borderDash: [4, 3],
        ...(axis ? { yAxisID: axis } : {}),
      });
    }
  });
  return datasets;
}

/** True once a point covers more than one sample, so mean and peak differ. */
export const isAggregated = (history) =>
  Boolean(history && history.bucket_seconds > (history.sample_interval || 0));

function baseOptions(history) {
  const hours = history.hours || 0;
  return {
    responsive: true,
    maintainAspectRatio: false,
    // The panel repolls on a timer; animating a redraw of five charts every
    // minute costs more than it communicates.
    animation: false,
    interaction: { mode: 'index', intersect: false },
    plugins: {
      legend: {
        display: true,
        position: 'bottom',
        labels: { boxWidth: 12, boxHeight: 12, usePointStyle: false, padding: 8 },
      },
    },
    scales: {
      x: {
        type: 'time',
        // Absolute and unambiguous on hover, which is what you want when
        // lining a spike up against a log line.
        time: { tooltipFormat: 'yyyy-MM-dd HH:mm:ss' },
        ticks: {
          maxRotation: 0,
          autoSkip: true,
          maxTicksLimit: 6,
          callback: makeTickFormatter(hours, history.end),
        },
        grid: { display: false },
      },
    },
  };
}

function singleAxisOptions(history, unit, max) {
  const options = baseOptions(history);
  options.plugins.tooltip = {
    callbacks: {
      label: (ctx) => `${ctx.dataset.label}: ${ctx.parsed.y}${unit === '%' ? '' : ' '}${unit}`,
    },
  };
  options.scales.y = {
    beginAtZero: true,
    ...(max ? { suggestedMax: max } : {}),
    ticks: { callback: (value) => `${value}${unit === '%' ? '%' : ''}` },
  };
  return options;
}

function gpuOptions(history) {
  const options = baseOptions(history);
  options.plugins.tooltip = {
    callbacks: {
      label: (ctx) =>
        `${ctx.dataset.label}: ${ctx.parsed.y}${ctx.dataset.yAxisID === 'temp' ? ' °C' : '%'}`,
    },
  };
  options.scales.y = {
    position: 'left',
    beginAtZero: true,
    suggestedMax: 100,
    title: { display: true, text: 'Utilization (%)' },
    ticks: { callback: (value) => `${value}%` },
  };
  options.scales.temp = {
    position: 'right',
    suggestedMin: 20,
    suggestedMax: 90,
    title: { display: true, text: 'Temp (°C)' },
    // Two sets of horizontal lines at different spacings reads as noise.
    grid: { drawOnChartArea: false },
    ticks: { callback: (value) => `${value}°` },
  };
  return options;
}

function ChartFrame({ history, error, datasets, options }) {
  if (error) return <p className="no-data">{error}</p>;
  if (!history) return <p className="no-data">Loading history...</p>;
  if (datasets.length === 0) {
    return (
      <p className="no-data">
        No history yet - samples are recorded every {history.sample_interval || 10}s.
      </p>
    );
  }
  return <Line data={{ datasets }} options={options} />;
}

/**
 * One card's worth of history: CPU &amp; memory, network, or disk throughput.
 */
export const MetricHistoryChart = React.memo(function MetricHistoryChart({
  history,
  error,
  card,
}) {
  const datasets = useMemo(() => {
    if (!history) return [];
    return buildDatasets(card.series, history.metrics, {
      // Peaks are worth their clutter on a two-series chart and not on a
      // four-series one; every card here has two.
      aggregated: isAggregated(history),
      bucketMs: (history.bucket_seconds || 0) * 1000,
    });
  }, [history, card]);

  return (
    <div className="history-chart">
      <ChartFrame
        history={history}
        error={error}
        datasets={datasets}
        options={history ? singleAxisOptions(history, card.unit, card.max) : null}
      />
    </div>
  );
});

/**
 * Every GPU on one chart: utilization on the left axis, temperature on the
 * right. Peaks are omitted here - two cards already means four lines, and
 * eight would be unreadable.
 */
export const GpuHistoryChart = React.memo(function GpuHistoryChart({ history, error }) {
  const datasets = useMemo(() => {
    if (!history) return [];
    const bucketMs = (history.bucket_seconds || 0) * 1000;
    const gpus = history.gpus || [];
    const many = gpus.length > 1;
    const out = [];
    gpus.forEach((gpu, position) => {
      const name = many ? `GPU ${gpu.index + 1} ` : '';
      out.push(
        ...buildDatasets(
          [{
            key: 'utilization',
            color: GPU_UTILIZATION_COLORS[position % GPU_UTILIZATION_COLORS.length],
            label: `${name}util`,
          }],
          gpu.metrics,
          { aggregated: false, bucketMs }
        )
      );
      out.push(
        ...buildDatasets(
          [{
            key: 'temperature',
            color: GPU_TEMPERATURE_COLORS[position % GPU_TEMPERATURE_COLORS.length],
            label: `${name}temp`,
            axis: 'temp',
          }],
          gpu.metrics,
          { aggregated: false, bucketMs }
        )
      );
    });
    return out;
  }, [history]);

  return (
    <div className="history-chart">
      <ChartFrame
        history={history}
        error={error}
        datasets={datasets}
        options={history ? gpuOptions(history) : null}
      />
    </div>
  );
});

/** The range buttons, plus what one point on the charts represents. */
export function HistoryRangePicker({ range, onChange, history, disabled }) {
  return (
    <div className="history-controls">
      <div className="history-ranges" role="group" aria-label="History range">
        {RANGES.map((option) => (
          <button
            key={option.key}
            type="button"
            className={`history-range${option.key === range ? ' active' : ''}`}
            aria-pressed={option.key === range}
            disabled={disabled}
            onClick={() => onChange(option.key)}
          >
            {option.label}
          </button>
        ))}
      </div>
      {/* What one point on the charts actually represents. Without it a 30-day
          view reads as a 10-second sample that happens to be smooth, rather
          than a two-hour mean. */}
      <span className="history-meta">
        {history ? `${formatBucket(history.bucket_seconds)} per point` : ''}
      </span>
    </div>
  );
}

/**
 * Fetch one history window for the whole dashboard.
 *
 * One request feeds every chart: they all want the same range, and five
 * requests for one window would be five scans of the same table.
 */
export function useStatusHistory({ hours, enabled = true }) {
  const [history, setHistory] = useState(null);
  const [error, setError] = useState(null);

  // Replies can land out of order: 30 d is a much bigger query than 1 h, so
  // clicking 30 d then 1 h can paint the 30 d answer over the 1 h one and
  // leave the charts disagreeing with the button that is lit.
  const requestSeq = useRef(0);

  const fetchHistory = useCallback(async () => {
    const seq = ++requestSeq.current;
    try {
      const response = await axios.get(baseurl + '/status-history', {
        params: { hours, points: 300 },
      });
      if (seq !== requestSeq.current) return;
      setHistory(response.data);
      setError(null);
    } catch (err) {
      if (seq !== requestSeq.current) return;
      console.error('Error fetching status history:', err);
      setError('Failed to load history');
    }
  }, [hours]);

  // usePolling deliberately keeps one stable callback identity and reads the
  // latest function through a ref, so its effect does not re-run when `hours`
  // changes - picking a new range would otherwise show the old one until the
  // next 60-second tick. The timer is left to usePolling; fetching when the
  // query changes (including the first one) is owned here.
  usePolling(fetchHistory, REFRESH_INTERVALS.systemHistory, {
    enabled,
    immediate: false,
  });

  useEffect(() => {
    if (enabled) fetchHistory();
  }, [enabled, fetchHistory]);

  return { history, error };
}
