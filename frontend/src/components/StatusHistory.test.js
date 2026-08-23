/**
 * The System Status Monitor's history charts, as embedded in the dashboard.
 *
 * These render the real <Dashboard>, because the layout question - which box
 * shows a chart, which keeps its bars - is the thing most likely to regress
 * and is not visible from the chart components alone.
 *
 * Chart.js needs a real canvas, which jsdom does not provide, so <Line> is
 * mocked down to a div carrying the props it was handed. That is the right
 * seam anyway: what matters is which series get built from the API response,
 * not how Chart.js paints them.
 */

import React from 'react';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axios from 'axios';
import Dashboard from './Dashboard';
import { RANGES, buildDatasets, formatBucket, makeTickFormatter, withGaps } from './StatusHistory';

// axios v1 ships ESM that the CRA jest transform will not parse; a factory mock
// never loads the real module.
jest.mock('axios', () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(() => Promise.resolve({ data: {} })) },
}));

// The date adapter is ESM-only and jest will not parse it. webpack has no such
// trouble (QA.js already imports it and builds), and with <Line> mocked below
// nothing here needs a working time scale.
jest.mock('chartjs-adapter-date-fns', () => ({}));

const charts = [];
jest.mock('react-chartjs-2', () => ({
  Line: (props) => {
    charts.push(props);
    return (
      <div
        data-testid="chart"
        data-labels={props.data.datasets.map((d) => d.label).join('|')}
      />
    );
  },
}));

const points = (values, at = 1_700_000_000_000) =>
  values.map((v, i) => [at + i * 60_000, v, v + 5]);

const HISTORY = {
  start: 1_700_000_000_000,
  end: 1_700_003_600_000,
  bucket_seconds: 60,
  sample_interval: 10,
  retention_days: 30,
  hours: 6,
  metrics: {
    cpu_percent: { label: 'CPU', unit: '%', points: points([10, 20, 30]) },
    mem_percent: { label: 'Memory', unit: '%', points: points([40, 41, 42]) },
    net_down: { label: 'Download', unit: 'Mbps', points: points([100, 200, 300]) },
    net_up: { label: 'Upload', unit: 'Mbps', points: points([1, 2, 3]) },
    io_read: { label: 'Read', unit: 'Mbps', points: points([5, 6, 7]) },
    io_write: { label: 'Write', unit: 'Mbps', points: points([1, 1, 2]) },
  },
  gpus: [0, 1].map((index) => ({
    index,
    metrics: {
      utilization: { label: 'Utilization', unit: '%', points: points([0, 50, 90]) },
      mem_percent: { label: 'GPU Memory', unit: '%', points: points([10, 11, 12]) },
      temperature: { label: 'Temperature', unit: '°C', points: points([38, 39, 40]) },
    },
  })),
};

// The shape /api/status returns, trimmed to what the dashboard reads.
const STATUS = {
  cpu: { percent: 18.5, cores: [1, 2, 3, 4] },
  memory: { total: 1000, used: 200, percent: 11.7 },
  disk: {
    partitions: [
      { name: 'Lyman data1', total: 2 ** 50, used: 2 ** 49, percent: 88.6 },
      { name: 'Balmer data1', total: 2 ** 50, used: 2 ** 48, percent: 40.1 },
    ],
  },
  // Two cards, as on the real host.
  gpu: {
    info: [
      { index: 0, used: 14, total: 81920, temperature: 38, utilization: 0 },
      { index: 1, used: 14, total: 81920, temperature: 39, utilization: 25 },
    ],
  },
  network: { download_speed: 2821.88, upload_speed: 117.91 },
  io: { read_speed: 8.75, write_speed: 2.33 },
};

let lastHistoryParams;

function respondWith({ status = STATUS, history = HISTORY } = {}) {
  axios.get.mockImplementation((url, opts) => {
    if (String(url).endsWith('/status-history')) {
      lastHistoryParams = opts && opts.params;
      return Promise.resolve({ data: history });
    }
    return Promise.resolve({ data: status });
  });
}

beforeEach(() => {
  charts.length = 0;
  lastHistoryParams = undefined;
  respondWith();
});

afterEach(() => jest.clearAllMocks());

async function flush(ms = 20) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

/** The dashboard starts collapsed; every test here wants it open. */
async function renderExpanded() {
  render(<Dashboard />);
  await waitFor(() => expect(axios.get).toHaveBeenCalled());
  await flush();
  await act(async () => { userEvent.click(screen.getByText('Expand')); });
  await flush();
}

/** The .dashboard-box whose header starts with `title`. */
function box(title) {
  const header = screen
    .getAllByRole('heading', { level: 2 })
    .find((h) => h.textContent.trim().toLowerCase().startsWith(title.toLowerCase()));
  if (!header) {
    throw new Error(
      `no box titled "${title}"; found: ` +
        screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent).join(', ')
    );
  }
  return header.closest('.dashboard-box');
}

const chartIn = (title) => within(box(title)).queryByTestId('chart');
const labelsIn = (title) => (chartIn(title)?.getAttribute('data-labels') || '').split('|').filter(Boolean);

describe('which box shows what', () => {
  test('CPU shows a chart and keeps the per-core blocks, with no bars', async () => {
    await renderExpanded();
    const cpu = box('CPU');

    expect(within(cpu).getByTestId('chart')).toBeInTheDocument();
    expect(within(cpu).getByText(/Core Usage/i)).toBeInTheDocument();
    expect(cpu.querySelectorAll('.core-block')).toHaveLength(STATUS.cpu.cores.length);
    // The bars are gone - a bar and a chart of the same number side by side
    // were two readouts of one fact.
    expect(cpu.querySelectorAll('.status-bar')).toHaveLength(0);
  });

  test('CPU charts memory alongside it, since its bar lived in that box too', async () => {
    await renderExpanded();
    expect(labelsIn('CPU')).toEqual(
      expect.arrayContaining(['CPU', 'Memory'])
    );
  });

  test('Storage keeps its bars and gets no chart', async () => {
    await renderExpanded();
    const storage = box('Storage');

    expect(within(storage).queryByTestId('chart')).not.toBeInTheDocument();
    expect(storage.querySelectorAll('.status-bar')).toHaveLength(2);
    expect(within(storage).getByText(/Lyman data1/)).toBeInTheDocument();
    expect(within(storage).getByText(/Balmer data1/)).toBeInTheDocument();
  });

  test('Network and Disk I/O show charts instead of bars', async () => {
    await renderExpanded();
    for (const title of ['Network', 'Disk I/O']) {
      expect(chartIn(title)).toBeInTheDocument();
      expect(box(title).querySelectorAll('.status-bar')).toHaveLength(0);
    }
    expect(labelsIn('Network')).toEqual(expect.arrayContaining(['Download', 'Upload']));
    expect(labelsIn('Disk I/O')).toEqual(expect.arrayContaining(['Read', 'Write']));
  });

  test('the boxes are the only place charts appear - no separate history panel', async () => {
    await renderExpanded();
    // CPU, GPU, Network, Disk I/O. Storage has none.
    expect(screen.getAllByTestId('chart')).toHaveLength(4);
  });
});

describe('the GPU chart', () => {
  test('is one chart for every card, not one each', async () => {
    await renderExpanded();
    expect(within(box('GPU')).getAllByTestId('chart')).toHaveLength(1);
  });

  test('shows utilization and temperature for each card', async () => {
    await renderExpanded();
    expect(labelsIn('GPU')).toEqual([
      'GPU 1 util', 'GPU 1 temp', 'GPU 2 util', 'GPU 2 temp',
    ]);
  });

  test('drops memory, the least informative of the three', async () => {
    // It sits at 14 MB of 81920 on this host; utilization and temperature are
    // what the space is worth spending on.
    await renderExpanded();
    expect(labelsIn('GPU').join(' ')).not.toMatch(/mem/i);
  });

  test('puts temperature on its own axis, since °C and % do not share one', async () => {
    await renderExpanded();
    const gpu = charts.find((c) => c.data.datasets.some((d) => d.label === 'GPU 1 temp'));
    const byLabel = Object.fromEntries(gpu.data.datasets.map((d) => [d.label, d]));

    expect(byLabel['GPU 1 temp'].yAxisID).toBe('temp');
    expect(byLabel['GPU 1 util'].yAxisID).toBeUndefined();
    expect(gpu.options.scales.temp.position).toBe('right');
    expect(gpu.options.scales.y.position).toBe('left');
    // Two sets of horizontal gridlines at different spacings reads as noise.
    expect(gpu.options.scales.temp.grid.drawOnChartArea).toBe(false);
  });

  test('omits peak lines - four series is already the limit', async () => {
    await renderExpanded();
    expect(labelsIn('GPU').join(' ')).not.toMatch(/peak/i);
  });

  test('drops the card number when there is only one GPU', async () => {
    respondWith({ history: { ...HISTORY, gpus: [HISTORY.gpus[0]] } });
    await renderExpanded();
    expect(labelsIn('GPU')).toEqual(['util', 'temp']);
  });

  test('a host with no GPU says so rather than drawing an empty frame', async () => {
    respondWith({ status: { ...STATUS, gpu: { info: [] } } });
    await renderExpanded();
    expect(within(box('GPU')).getByText(/No GPU detected/i)).toBeInTheDocument();
  });
});

describe('mean and peak', () => {
  test('a two-series chart draws its peak once a bucket holds several samples', async () => {
    // bucket 60s over a 10s sample interval: six samples per point, so the
    // mean alone would hide a spike that lasted one of them.
    await renderExpanded();
    expect(labelsIn('CPU')).toEqual(['CPU', 'CPU (peak)', 'Memory', 'Memory (peak)']);
  });

  test('at full resolution the peak line is suppressed', async () => {
    // bucket == sample interval means one sample per point, so mean and peak
    // are the same number and the second line would be drawn on top.
    respondWith({ history: { ...HISTORY, bucket_seconds: 10, sample_interval: 10 } });
    await renderExpanded();
    expect(labelsIn('CPU')).toEqual(['CPU', 'Memory']);
  });

  test('the peak series carries the peak, not the mean', () => {
    const metrics = { cpu_percent: { label: 'CPU', unit: '%', points: [[1000, 25, 97]] } };
    const built = buildDatasets(
      [{ key: 'cpu_percent', color: '#000' }], metrics, { aggregated: true }
    );
    expect(built[0].data).toEqual([{ x: 1000, y: 25 }]);
    expect(built[1].data).toEqual([{ x: 1000, y: 97 }]);
  });
});

describe('range selection', () => {
  test('one picker drives every chart', async () => {
    await renderExpanded();
    expect(lastHistoryParams.hours).toBe(6);

    await act(async () => { userEvent.click(screen.getByRole('button', { name: '24 h' })); });
    await flush();

    await waitFor(() => expect(lastHistoryParams.hours).toBe(24));
    // One request for the whole page, not one per chart.
    const historyCalls = axios.get.mock.calls.filter(([url]) => String(url).endsWith('/status-history'));
    expect(historyCalls.filter(([, o]) => o.params.hours === 24)).toHaveLength(1);
  });

  test('every offered range is requested as its own number of hours', async () => {
    await renderExpanded();
    for (const option of RANGES) {
      await act(async () => { userEvent.click(screen.getByRole('button', { name: option.label })); });
      await flush();
      await waitFor(() => expect(lastHistoryParams.hours).toBe(option.hours));
    }
  });

  test('the selected range is marked pressed for assistive tech', async () => {
    await renderExpanded();
    await act(async () => { userEvent.click(screen.getByRole('button', { name: '24 h' })); });
    await flush();
    expect(screen.getByRole('button', { name: '24 h' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: '6 h' })).toHaveAttribute('aria-pressed', 'false');
  });

  test('a slow reply for an abandoned range does not overwrite the current one', async () => {
    await renderExpanded();
    const pending = [];
    axios.get.mockImplementation((url, opts) => {
      if (!String(url).endsWith('/status-history')) return Promise.resolve({ data: STATUS });
      const bucket = opts.params.hours >= 24 * 30 ? 7200 : 60;
      return new Promise((resolve) => {
        pending.push(() => resolve({ data: { ...HISTORY, bucket_seconds: bucket } }));
      });
    });

    await act(async () => { userEvent.click(screen.getByRole('button', { name: '30 d' })); });
    await act(async () => { userEvent.click(screen.getByRole('button', { name: '1 h' })); });
    await waitFor(() => expect(pending.length).toBe(2));

    // The 1 h answer arrives first, then the abandoned 30 d one.
    await act(async () => { pending[1](); await flush(); });
    await act(async () => { pending[0](); await flush(); });

    expect(screen.getByRole('button', { name: '1 h' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText(/1 min per point/i)).toBeInTheDocument();
    expect(screen.queryByText(/2 h per point/i)).not.toBeInTheDocument();
  });
});

describe('collapsing', () => {
  test('a collapsed dashboard draws no charts and asks for no history', async () => {
    render(<Dashboard />);
    await waitFor(() => expect(axios.get).toHaveBeenCalled());
    await flush();

    expect(screen.queryAllByTestId('chart')).toHaveLength(0);
    expect(
      axios.get.mock.calls.filter(([url]) => String(url).endsWith('/status-history'))
    ).toHaveLength(0);
  });

  test('collapsing again stops the polling', async () => {
    await renderExpanded();
    await act(async () => { userEvent.click(screen.getByText('Collapse')); });
    const calls = axios.get.mock.calls.length;

    await flush(120);
    expect(axios.get.mock.calls.length).toBe(calls);
  });

  test('the range picker is only offered when there are charts to apply it to', async () => {
    render(<Dashboard />);
    await flush();
    expect(screen.queryByRole('group', { name: /history range/i })).not.toBeInTheDocument();

    await act(async () => { userEvent.click(screen.getByText('Expand')); });
    await flush();
    expect(screen.getByRole('group', { name: /history range/i })).toBeInTheDocument();
  });
});

describe('the live numbers the bars used to carry', () => {
  test('each charted box still states its current value', async () => {
    // Removing a bar must not remove the number it carried. Every box whose
    // bars became a chart states "now" in its header instead.
    await renderExpanded();
    expect(box('CPU').textContent).toMatch(/18\.5% cpu \/ 11\.7% mem now/);
    expect(box('GPU').textContent).toMatch(/0 \/ 25% util \/ 38 \/ 39°C now/);
    expect(box('Network').textContent).toMatch(/2822 \/ 118 Mbps now/);
    expect(box('Disk I/O').textContent).toMatch(/8\.75 \/ 2\.33 Mbps now/);
  });

  test('every box that lost a bar gained a "now" readout', async () => {
    await renderExpanded();
    for (const title of ['CPU', 'GPU', 'Network', 'Disk I/O']) {
      expect(box(title).querySelector('.header-note')).toBeInTheDocument();
    }
    // Storage kept its bars, so it needs no header note.
    expect(box('Storage').querySelector('.header-note')).toBeNull();
  });

  test('the collapsed summary is untouched', async () => {
    render(<Dashboard />);
    await flush();
    expect(screen.getByText(/CPU \(18\.5%\)/)).toBeInTheDocument();
    expect(screen.getByText(/Storage \(88\.6%\)/)).toBeInTheDocument();
  });
});

describe('x tick labels', () => {
  const END = 1_700_003_600_000;
  const ago = (ms) => END - ms;

  test('labels count back from now rather than showing a clock time', () => {
    const label = makeTickFormatter(6, END);
    expect(label(END)).toBe('now');
    expect(label(ago(2 * 3600_000))).toBe('-2h');
  });

  test('a 24 h axis cannot show the same label twice', () => {
    // The default clock formats produced `6PM | 12AM | 6AM | 6PM` - identical
    // labels at both ends of the chart, with nothing to say which day was
    // which. This is the regression that motivated the change.
    const label = makeTickFormatter(24, END);
    const labels = [0, 6, 12, 18, 24].map((h) => label(ago(h * 3600_000)));
    expect(labels).toEqual(['now', '-6h', '-12h', '-18h', '-24h']);
    expect(new Set(labels).size).toBe(labels.length);
  });

  test('one unit for the whole axis, picked from the range', () => {
    expect(makeTickFormatter(1, END)(ago(30 * 60_000))).toBe('-30m');
    expect(makeTickFormatter(24, END)(ago(30 * 60_000))).toBe('-1h');
    expect(makeTickFormatter(24 * 7, END)(ago(3 * 86_400_000))).toBe('-3d');
  });

  test('a tick at or past the right edge reads "now"', () => {
    const label = makeTickFormatter(6, END);
    expect(label(END + 5_000)).toBe('now');
    expect(label(END - 100)).toBe('now');
  });

  test('the axis uses the formatter and the tooltip stays absolute', async () => {
    await renderExpanded();
    const axis = charts[0].options.scales.x;
    expect(axis.ticks.callback(HISTORY.end)).toBe('now');
    expect(axis.time.tooltipFormat).toBe('yyyy-MM-dd HH:mm:ss');
  });
});

describe('gaps', () => {
  test('the line breaks where samples are missing', () => {
    // The API omits empty buckets rather than zero-filling them, so without an
    // explicit null Chart.js draws a confident straight line across an outage.
    const bucketMs = 60_000;
    expect(withGaps([[0, 10], [bucketMs, 11], [bucketMs * 10, 12]], 0, bucketMs)).toEqual([
      { x: 0, y: 10 },
      { x: bucketMs, y: 11 },
      { x: bucketMs * 9, y: null },
      { x: bucketMs * 10, y: 12 },
    ]);
  });

  test('adjacent buckets are not broken apart', () => {
    const built = withGaps([[0, 10], [60_000, 11], [120_000, 12]], 0, 60_000);
    expect(built.every((p) => p.y !== null)).toBe(true);
    expect(built).toHaveLength(3);
  });

  test('and Chart.js is told to honour those nulls', async () => {
    await renderExpanded();
    expect(charts.every((c) => c.data.datasets.every((d) => d.spanGaps === false))).toBe(true);
  });

  test('a metric with no points contributes no dataset', () => {
    const built = buildDatasets(
      [{ key: 'cpu_percent', color: '#000' }, { key: 'mem_percent', color: '#111' }],
      {
        cpu_percent: { label: 'CPU', unit: '%', points: [] },
        mem_percent: { label: 'Memory', unit: '%', points: [[1000, 5, 5]] },
      },
      { aggregated: false }
    );
    expect(built.map((d) => d.label)).toEqual(['Memory']);
  });
});

describe('empty and error states', () => {
  test('an empty history says so in each box instead of drawing a blank frame', async () => {
    respondWith({
      history: {
        ...HISTORY,
        metrics: Object.fromEntries(
          Object.entries(HISTORY.metrics).map(([k, v]) => [k, { ...v, points: [] }])
        ),
        gpus: [],
      },
    });
    await renderExpanded();
    expect(screen.queryAllByTestId('chart')).toHaveLength(0);
    expect(within(box('CPU')).getByText(/No history yet/i)).toBeInTheDocument();
    // ...and the core blocks are still there, since they come from /api/status.
    expect(box('CPU').querySelectorAll('.core-block')).toHaveLength(STATUS.cpu.cores.length);
  });

  test('a failed history request does not take the rest of the dashboard down', async () => {
    axios.get.mockImplementation((url) =>
      String(url).endsWith('/status-history')
        ? Promise.reject(new Error('boom'))
        : Promise.resolve({ data: STATUS })
    );
    await renderExpanded();

    expect(within(box('CPU')).getByText(/Failed to load history/i)).toBeInTheDocument();
    // Storage reads from /api/status, so it is unaffected.
    expect(box('Storage').querySelectorAll('.status-bar')).toHaveLength(2);
  });
});

describe('honesty about resolution', () => {
  test('the picker says what one point represents', async () => {
    // A 30-day chart is a two-hour mean, not a smooth 10-second sample, and
    // looks identical unless it says so.
    await renderExpanded();
    expect(screen.getByText(/1 min per point/i)).toBeInTheDocument();
  });

  test.each([
    [10, '10 s'],
    [60, '1 min'],
    [300, '5 min'],
    [7200, '2 h'],
  ])('formatBucket(%i) is %s', (seconds, expected) => {
    expect(formatBucket(seconds)).toBe(expected);
  });
});
