/**
 * Time history for the System Status Monitor.
 *
 * The panel above this one shows a single sample - whatever the host monitor
 * last wrote. That answers "is the machine busy now?" but not the questions an
 * operator actually has: did memory climb through last night's run, was the
 * network saturated while that batch crawled, how hot did the GPUs get.
 *
 * Storage is deliberately absent. Disk occupancy moves in hours and the host
 * monitor only refreshes it once a minute, so a chart of it would be a flat
 * line saying less than the bar already on screen. Disk *throughput* is a rate
 * and is charted, under "Disk I/O".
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
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import ExpandLessIcon from '@mui/icons-material/ExpandLess';
import { baseurl, REFRESH_INTERVALS } from '../config';
import { usePolling } from '../hooks/usePolling';
import '../styles/StatusHistory.css';

// Chart.js's registry is global and registering twice is a no-op, so this is
// safe alongside utils/Plotting.js. Done here anyway: this component must work
// whether or not the QA page has been visited.
ChartJS.register(TimeScale, LinearScale, LineElement, PointElement, Tooltip, Legend, Filler);

export const RANGES = [
  { key: '1h', label: '1 h', hours: 1 },
  { key: '6h', label: '6 h', hours: 6 },
  { key: '24h', label: '24 h', hours: 24 },
  { key: '7d', label: '7 d', hours: 24 * 7 },
  { key: '30d', label: '30 d', hours: 24 * 30 },
];

// Matches the colours the live panel already uses for the same metrics, so the
// eye carries meaning from the bars down to the charts.
const CARDS = [
  {
    title: 'CPU & Memory',
    unit: '%',
    max: 100,
    series: [
      { key: 'cpu_percent', color: '#007BFF' },
      { key: 'mem_percent', color: '#28A745' },
    ],
  },
  {
    title: 'Network',
    unit: 'Mbps',
    series: [
      { key: 'net_down', color: '#FFA500' },
      { key: 'net_up', color: '#6F42C1' },
    ],
  },
  {
    title: 'Disk I/O',
    unit: 'Mbps',
    series: [
      { key: 'io_read', color: '#FFA500' },
      { key: 'io_write', color: '#6F42C1' },
    ],
  },
];

const GPU_SERIES = [
  { key: 'utilization', color: '#6F42C1' },
  { key: 'mem_percent', color: '#007BFF' },
  { key: 'temperature', color: '#DC3545' },
];

/** "10 s", "5 min", "2 h" - used to say what a point on the chart actually is. */
export function formatBucket(seconds) {
  if (!seconds || seconds < 60) return `${Math.round(seconds || 0)} s`;
  if (seconds < 3600) return `${Math.round(seconds / 60)} min`;
  return `${Math.round((seconds / 3600) * 10) / 10} h`;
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
  series.forEach(({ key, color }) => {
    const metric = metrics?.[key];
    if (!metric || !metric.points || metric.points.length === 0) return;

    datasets.push({
      label: metric.label,
      data: withGaps(metric.points, 0, bucketMs),
      borderColor: color,
      backgroundColor: `${color}22`,
      borderWidth: 2,
      pointRadius: 0,
      tension: 0.25,
      fill: false,
      spanGaps: false,
    });

    if (aggregated) {
      datasets.push({
        label: `${metric.label} (peak)`,
        data: withGaps(metric.points, 1, bucketMs),
        borderColor: color,
        borderWidth: 1,
        borderDash: [4, 3],
        pointRadius: 0,
        tension: 0.25,
        fill: false,
        spanGaps: false,
      });
    }
  });
  return datasets;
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

function chartOptions(unit, max, hours, endMs) {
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
        labels: { boxWidth: 12, boxHeight: 12, usePointStyle: false, padding: 10 },
      },
      tooltip: {
        callbacks: {
          label: (ctx) => `${ctx.dataset.label}: ${ctx.parsed.y}${unit === '%' ? '' : ' '}${unit}`,
        },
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
          maxTicksLimit: 8,
          callback: makeTickFormatter(hours, endMs),
        },
        grid: { display: false },
      },
      y: {
        beginAtZero: true,
        ...(max ? { suggestedMax: max } : {}),
        ticks: { callback: (value) => `${value}${unit === '%' ? '%' : ''}` },
      },
    },
  };
}

const HistoryChart = React.memo(function HistoryChart({ title, unit, max, hours, endMs, datasets }) {
  return (
    <div className="dashboard-box history-box">
      <h2 className="dashboard-header">{title}</h2>
      <div className="history-chart">
        {datasets.length === 0 ? (
          <p className="no-data">No data recorded for this range</p>
        ) : (
          <Line data={{ datasets }} options={chartOptions(unit, max, hours, endMs)} />
        )}
      </div>
    </div>
  );
});

const StatusHistory = ({ enabled = true }) => {
  const [range, setRange] = useState('6h');
  const [collapsed, setCollapsed] = useState(false);
  const [history, setHistory] = useState(null);
  const [error, setError] = useState(null);

  const hours = (RANGES.find((r) => r.key === range) || RANGES[1]).hours;
  // Five charts are the heaviest thing on this page. Collapsed means not
  // drawn and not fetched, not merely hidden with CSS.
  const active = enabled && !collapsed;

  // Replies can land out of order: 30 d is a much bigger query than 1 h, so
  // clicking 30 d then 1 h can paint the 30 d answer over the 1 h one and
  // leave the chart disagreeing with the button that is lit.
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
  const { isPaused } = usePolling(
    fetchHistory,
    REFRESH_INTERVALS.systemHistory,
    { enabled: active, immediate: false }
  );

  // Also refetches on re-expanding, so a panel reopened after an hour is not
  // showing the hour-old window it was closed with.
  useEffect(() => {
    if (active) fetchHistory();
  }, [active, fetchHistory]);

  // True once a point covers more than one sample, which is when mean and peak
  // start to differ and the peak line earns its place.
  const aggregated = Boolean(
    history && history.bucket_seconds > (history.sample_interval || 0)
  );

  const cards = useMemo(() => {
    if (!history) return [];
    const options = { aggregated, bucketMs: (history.bucket_seconds || 0) * 1000 };
    const built = CARDS.map((card) => ({
      ...card,
      datasets: buildDatasets(card.series, history.metrics, options),
    }));

    (history.gpus || []).forEach((gpu) => {
      built.push({
        title: `GPU ${gpu.index + 1}`,
        unit: '%',
        max: 100,
        datasets: buildDatasets(GPU_SERIES, gpu.metrics, options),
      });
    });
    return built;
  }, [history, aggregated]);

  const isEmpty = history && cards.every((card) => card.datasets.length === 0);

  return (
    <div className="history-section">
      <div className="history-toolbar">
        <button
          type="button"
          className="history-toggle"
          aria-expanded={!collapsed}
          onClick={() => setCollapsed((was) => !was)}
        >
          <h2 className="history-title">History</h2>
          {collapsed ? <ExpandMoreIcon fontSize="small" /> : <ExpandLessIcon fontSize="small" />}
        </button>
        {!collapsed && (
          <div className="history-ranges" role="group" aria-label="History range">
            {RANGES.map((option) => (
              <button
                key={option.key}
                type="button"
                className={`history-range${option.key === range ? ' active' : ''}`}
                aria-pressed={option.key === range}
                onClick={() => setRange(option.key)}
              >
                {option.label}
              </button>
            ))}
          </div>
        )}
        {/* What one point on the chart actually represents. Without it a
            30-day view reads as a 10-second sample that happens to be smooth,
            rather than a two-hour mean. */}
        <span className="history-meta">
          {!collapsed && history && !isEmpty
            ? `${formatBucket(history.bucket_seconds)} per point`
            : ''}
          {!collapsed && isPaused && ' - paused'}
        </span>
      </div>

      {collapsed ? null : error ? (
        <div className="dashboard-box error">
          <p>{error}</p>
        </div>
      ) : !history ? (
        <div className="dashboard-box loading">
          <p>Loading history...</p>
        </div>
      ) : isEmpty ? (
        <div className="dashboard-box loading">
          {/* Expected immediately after a deploy: the sampler has to run before
              there is anything to draw. Saying so beats an empty chart frame. */}
          <p>
            No history recorded for the last {hours >= 24 ? `${hours / 24} d` : `${hours} h`}.
            Samples are taken every {history.sample_interval}s once the backend
            is running.
          </p>
        </div>
      ) : (
        <div className="history-grid">
          {cards.map((card) => (
            <HistoryChart
              key={card.title}
              title={card.title}
              unit={card.unit}
              max={card.max}
              hours={hours}
              endMs={history.end}
              datasets={card.datasets}
            />
          ))}
        </div>
      )}
    </div>
  );
};

export default StatusHistory;
