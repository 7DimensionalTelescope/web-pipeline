import React from 'react';
import {
  BarElement,
  CategoryScale,
  Chart as ChartJS,
  Legend,
  LinearScale,
  LineElement,
  PointElement,
  TimeScale,
  Tooltip,
} from 'chart.js';
import 'chartjs-adapter-date-fns';
import { Bar, Line } from 'react-chartjs-2';
import {
  formatCompact, formatCount, formatShortUtc, formatUtc, orderReasons, PRIMARY_COLOR, reasonColor,
} from './staleFormat';

ChartJS.register(BarElement, CategoryScale, LinearScale, LineElement, PointElement, TimeScale, Tooltip, Legend);

const GRID_COLOR = '#e6e8eb';
const TEXT_COLOR = '#333333';
const FONT = { family: "'Roboto', sans-serif", size: 12 };

const BAR_STYLE = { maxBarThickness: 22, borderRadius: 4, borderSkipped: 'middle' };

// A small series draws no visible bar on a large axis: its legend entry carries its total.
function legendWithTotals(chart) {
  return ChartJS.defaults.plugins.legend.labels.generateLabels(chart).map((item) => {
    const total = chart.data.datasets[item.datasetIndex].data.reduce((s, n) => s + (n || 0), 0);
    return { ...item, text: `${item.text} (${formatCount(total)})` };
  });
}

const isoOf = (ms) => new Date(ms).toISOString();

// Prints each bar's total at its end; on a column, turned upright when it is
// wider than the column's slot. The tooltip has the parts.
const totalLabels = {
  id: 'staleTotals',
  afterDatasetsDraw(chart) {
    const metas = chart.getSortedVisibleDatasetMetas();
    if (!metas.length) return;
    const horizontal = chart.options.indexAxis === 'y';
    const { ctx } = chart;
    ctx.save();
    ctx.font = `${FONT.size}px ${FONT.family}`;
    ctx.fillStyle = TEXT_COLOR;
    const labels = chart.data.labels.map((_, i) => {
      const bars = metas.map((m) => m.data[i]).filter(Boolean);
      const total = metas.reduce((sum, m) => sum + (chart.data.datasets[m.index].data[i] || 0), 0);
      return bars.length && total ? { bars, text: formatCompact(total) } : null;
    }).filter(Boolean);
    const slot = chart.chartArea.width / Math.max(1, chart.data.labels.length);
    labels.forEach(({ bars, text }) => {
      if (horizontal) {
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(text, Math.max(...bars.map((b) => b.x)) + 4, bars[0].y);
        return;
      }
      const top = Math.min(...bars.map((b) => b.y));
      if (ctx.measureText(text).width <= slot - 2) {
        ctx.textAlign = 'center';
        ctx.textBaseline = 'bottom';
        ctx.fillText(text, bars[0].x, top - 2);
      } else {
        ctx.save();
        ctx.translate(bars[0].x, top - 3);
        ctx.rotate(-Math.PI / 2);
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(text, 0, 0);
        ctx.restore();
      }
    });
    ctx.restore();
  },
};

/** Rows of {<key>, reason, n} -> one dataset per reason over `labels`. */
export function pivotByReason(rows, key, labels) {
  const index = new Map(labels.map((label, i) => [label, i]));
  const reasons = orderReasons([...new Set(rows.map((r) => r.reason))]);
  const datasets = reasons.map((reason) => {
    const data = labels.map(() => 0);
    rows.forEach((r) => {
      if (r.reason === reason && index.has(r[key])) data[index.get(r[key])] += r.n;
    });
    return { label: reason, data, backgroundColor: reasonColor(reason), ...BAR_STYLE };
  });
  return { labels, datasets };
}

function barOptions({ horizontal, legend, keys, onPick, categoryTitle }) {
  const valueAxis = {
    stacked: true,
    beginAtZero: true,
    grace: horizontal ? 0 : '20%', // headroom for an upright total
    grid: { color: GRID_COLOR },
    border: { display: false },
    ticks: { color: TEXT_COLOR, font: FONT, callback: (v) => formatCompact(v) },
  };
  const categoryAxis = {
    stacked: true,
    grid: { display: false },
    ticks: { color: TEXT_COLOR, font: FONT, autoSkip: !horizontal },
    title: { display: Boolean(categoryTitle), text: categoryTitle, color: TEXT_COLOR, font: FONT },
  };
  const pickable = (i) => onPick && keys[i] != null;
  return {
    indexAxis: horizontal ? 'y' : 'x',
    maintainAspectRatio: false,
    animation: false,
    layout: { padding: horizontal ? { right: 56 } : { top: 18 } },
    interaction: { mode: 'index', axis: horizontal ? 'y' : 'x', intersect: false },
    scales: horizontal ? { x: valueAxis, y: categoryAxis } : { x: categoryAxis, y: valueAxis },
    plugins: {
      legend: {
        display: legend,
        position: 'bottom',
        labels: { color: TEXT_COLOR, font: FONT, boxWidth: 12, generateLabels: legendWithTotals },
      },
      tooltip: {
        callbacks: {
          label: (c) => `${c.dataset.label}: ${formatCount(c.raw)}`,
          footer: (items) => (items.length > 1
            ? `total: ${formatCount(items.reduce((s, it) => s + it.raw, 0))}`
            : ''),
        },
      },
    },
    onClick: (_event, elements) => {
      if (elements.length && pickable(elements[0].index)) onPick(keys[elements[0].index]);
    },
    onHover: (event, elements) => {
      const target = event.native?.target;
      if (target) target.style.cursor = elements.length && pickable(elements[0].index) ? 'pointer' : 'default';
    },
  };
}

/**
 * A bar chart of counts. `keys[i]` is the value a click on bar i hands to
 * `onPick` (null: that bar sets no filter).
 */
export function CountBars({ data, keys, onPick, horizontal = false, label, categoryTitle }) {
  const legend = data.datasets.length > 1;
  const height = horizontal ? data.labels.length * 30 + (legend ? 70 : 40) : 280;
  return (
    <div className="stale-chart" style={{ height }} role="img" aria-label={label}>
      <Bar
        data={data}
        options={barOptions({ horizontal, legend, keys, onPick, categoryTitle })}
        plugins={[totalLabels]}
      />
    </div>
  );
}

/** One single-colour series of counts, for ranked bars. */
export function singleSeries(labels, values, name, color = PRIMARY_COLOR) {
  return {
    labels,
    datasets: [{ label: name, data: values, backgroundColor: color, ...BAR_STYLE }],
  };
}

/** The count of one reason at each kept sweep; a sweep without that reason counts it as zero. */
export function TrendLines({ trend, reason, label }) {
  const sweeps = new Map(trend.map((t) => [t.sweep_id, new Date(t.started_at).getTime()]));
  const n = new Map(trend.filter((t) => t.reason === reason).map((t) => [t.sweep_id, t.n]));
  const points = [...sweeps]
    .map(([id, x]) => ({ x, y: n.get(id) || 0 }))
    .sort((a, b) => a.x - b.x);
  const datasets = [{
    label: reason,
    data: points,
    borderColor: reasonColor(reason),
    backgroundColor: reasonColor(reason),
    borderWidth: 2,
    pointRadius: points.length === 1 ? 4 : 0,
    pointHoverRadius: 5,
  }];
  const options = {
    maintainAspectRatio: false,
    animation: false,
    interaction: { mode: 'nearest', axis: 'x', intersect: false },
    scales: {
      x: {
        type: 'time',
        time: { minUnit: 'hour' },
        grid: { display: false },
        // date-fns formats in the browser's zone; the page is in UTC
        ticks: { color: TEXT_COLOR, font: FONT, maxTicksLimit: 8, callback: (v) => formatShortUtc(isoOf(v)) },
        title: { display: true, text: 'Sweep start (UTC)', color: TEXT_COLOR, font: FONT },
      },
      y: {
        beginAtZero: false,
        grid: { color: GRID_COLOR },
        border: { display: false },
        ticks: { color: TEXT_COLOR, font: FONT, callback: (v) => formatCompact(v) },
      },
    },
    plugins: {
      legend: { display: false },
      tooltip: {
        callbacks: {
          title: (items) => (items.length ? formatUtc(isoOf(items[0].parsed.x)) : ''),
          label: (c) => `${c.dataset.label}: ${formatCount(c.raw.y)}`,
        },
      },
    },
  };
  return (
    <div className="stale-chart" style={{ height: 200 }} role="img" aria-label={label}>
      <Line data={{ datasets }} options={options} />
    </div>
  );
}
