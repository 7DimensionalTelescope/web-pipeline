/**
 * The System Status Monitor's history panel.
 *
 * Chart.js needs a real canvas, which jsdom does not provide, so <Line> is
 * mocked down to a div carrying the datasets it was handed. That is the right
 * seam anyway: what matters here is which series get built from the API
 * response, not how Chart.js paints them.
 */

import React from 'react';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axios from 'axios';
import StatusHistory, {
  RANGES, buildDatasets, formatBucket, makeTickFormatter, withGaps,
} from './StatusHistory';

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

let lastChart;
jest.mock('react-chartjs-2', () => ({
  Line: (props) => {
    lastChart = props;
    return (
      <div
        data-testid="chart"
        data-labels={props.data.datasets.map((d) => d.label).join('|')}
      />
    );
  },
}));

const points = (values, at = 1_700_000_000_000) =>
  values.map((v, i) => [at + i * 10_000, v, v + 5]);

const RESPONSE = {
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
  gpus: [
    {
      index: 0,
      metrics: {
        utilization: { label: 'Utilization', unit: '%', points: points([0, 50, 90]) },
        mem_percent: { label: 'GPU Memory', unit: '%', points: points([10, 11, 12]) },
        temperature: { label: 'Temperature', unit: '°C', points: points([38, 39, 40]) },
      },
    },
    {
      index: 1,
      metrics: {
        utilization: { label: 'Utilization', unit: '%', points: points([1, 2, 3]) },
        mem_percent: { label: 'GPU Memory', unit: '%', points: points([10, 11, 12]) },
        temperature: { label: 'Temperature', unit: '°C', points: points([39, 40, 41]) },
      },
    },
  ],
};

let lastParams;

function respondWith(body) {
  axios.get.mockImplementation((url, opts) => {
    lastParams = opts && opts.params;
    return Promise.resolve({ data: body });
  });
}

beforeEach(() => {
  lastParams = undefined;
  lastChart = undefined;
  respondWith(RESPONSE);
});

afterEach(() => jest.clearAllMocks());

async function flush(ms = 20) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

async function renderPanel() {
  render(<StatusHistory />);
  await waitFor(() => expect(axios.get).toHaveBeenCalled());
  await flush();
}

const cardTitles = () =>
  screen.getAllByRole('heading', { level: 2 })
    .map((h) => h.textContent)
    .filter((t) => t !== 'History');

describe('what gets charted', () => {
  test('one card per metric group plus one per GPU', async () => {
    await renderPanel();
    expect(cardTitles()).toEqual([
      'CPU & Memory', 'Network', 'Disk I/O', 'GPU 1', 'GPU 2',
    ]);
  });

  test('storage is not charted', async () => {
    // Disk occupancy moves in hours and the monitor refreshes it once a
    // minute; the bar in the live panel already says everything a chart would.
    // This is a decision, so it gets a test rather than being an omission
    // somebody "fixes" later without noticing.
    await renderPanel();
    expect(cardTitles().join(' ')).not.toMatch(/storage|disk usage|partition/i);
    expect(screen.queryByText(/Lyman/i)).not.toBeInTheDocument();
  });

  test('disk throughput is charted, since it is a rate', async () => {
    await renderPanel();
    expect(cardTitles()).toContain('Disk I/O');
  });

  test('a host with no GPU gets no GPU cards', async () => {
    respondWith({ ...RESPONSE, gpus: [] });
    await renderPanel();
    expect(cardTitles()).toEqual(['CPU & Memory', 'Network', 'Disk I/O']);
  });
});

describe('range selection', () => {
  test('defaults to six hours', async () => {
    await renderPanel();
    expect(lastParams.hours).toBe(6);
  });

  test('every offered range is requested as its own number of hours', async () => {
    await renderPanel();
    for (const option of RANGES) {
      await act(async () => {
        userEvent.click(screen.getByRole('button', { name: option.label }));
      });
      await flush();
      await waitFor(() => expect(lastParams.hours).toBe(option.hours));
    }
  });

  test('a slow reply for an abandoned range does not overwrite the current one', async () => {
    // 30 d is a far bigger query than 1 h, so clicking one then the other can
    // land the answers in the wrong order and leave the chart disagreeing with
    // the button that is lit.
    const pending = [];
    axios.get.mockImplementation((url, opts) => {
      lastParams = opts && opts.params;
      // bucket_seconds distinguishes the two answers on screen: a 30 d range
      // buckets to 2 h per point, a 1 h range to 1 min.
      const bucket = opts.params.hours >= 24 * 30 ? 7200 : 60;
      return new Promise((resolve) => {
        pending.push(() => resolve({ data: { ...RESPONSE, bucket_seconds: bucket } }));
      });
    });

    render(<StatusHistory />);
    await waitFor(() => expect(pending.length).toBe(1));

    await act(async () => { userEvent.click(screen.getByRole('button', { name: '30 d' })); });
    await act(async () => { userEvent.click(screen.getByRole('button', { name: '1 h' })); });
    await waitFor(() => expect(pending.length).toBe(3));

    // The 1 h answer arrives first, then the abandoned 30 d one.
    await act(async () => { pending[2](); await flush(); });
    await act(async () => { pending[1](); await flush(); });

    expect(screen.getByRole('button', { name: '1 h' })).toHaveAttribute('aria-pressed', 'true');
    // ...and the chart still shows the 1 h answer, not the 30 d one.
    expect(screen.getByText(/1 min per point/i)).toBeInTheDocument();
    expect(screen.queryByText(/2 h per point/i)).not.toBeInTheDocument();
  });

  test('the selected range is marked pressed for assistive tech', async () => {
    await renderPanel();
    await act(async () => {
      userEvent.click(screen.getByRole('button', { name: '24 h' }));
    });
    await flush();
    expect(screen.getByRole('button', { name: '24 h' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: '6 h' })).toHaveAttribute('aria-pressed', 'false');
  });
});

describe('mean and peak', () => {
  test('a bucket holding several samples also draws its peak', async () => {
    // bucket_seconds 60 over a 10s sample interval: six samples per point, so
    // the mean alone would hide a spike that lasted one of them.
    await renderPanel();
    expect(lastChart.data.datasets.map((d) => d.label)).toContain('Utilization (peak)');
  });

  test('at full resolution the peak line is suppressed', async () => {
    // bucket == sample interval means one sample per point, so mean and peak
    // are the same number and the second line would be drawn exactly on top.
    respondWith({ ...RESPONSE, bucket_seconds: 10, sample_interval: 10 });
    await renderPanel();
    expect(lastChart.data.datasets.map((d) => d.label)).not.toContain('Utilization (peak)');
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

describe('gaps', () => {
  test('the line breaks where samples are missing', async () => {
    // The API omits empty buckets rather than zero-filling them, so without an
    // explicit null Chart.js draws a confident straight line across an outage.
    const bucketMs = 60_000;
    const built = withGaps(
      [[0, 10], [bucketMs, 11], [bucketMs * 10, 12]], 0, bucketMs
    );
    expect(built).toEqual([
      { x: 0, y: 10 },
      { x: bucketMs, y: 11 },
      { x: bucketMs * 9, y: null },   // the break
      { x: bucketMs * 10, y: 12 },
    ]);
  });

  test('adjacent buckets are not broken apart', () => {
    const built = withGaps([[0, 10], [60_000, 11], [120_000, 12]], 0, 60_000);
    expect(built.every((p) => p.y !== null)).toBe(true);
    expect(built).toHaveLength(3);
  });

  test('and Chart.js is told to honour those nulls', async () => {
    await renderPanel();
    expect(lastChart.data.datasets.every((d) => d.spanGaps === false)).toBe(true);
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
  test('an empty history says so instead of drawing blank frames', async () => {
    respondWith({
      ...RESPONSE,
      metrics: Object.fromEntries(
        Object.entries(RESPONSE.metrics).map(([k, v]) => [k, { ...v, points: [] }])
      ),
      gpus: [],
    });
    await renderPanel();
    expect(screen.getByText(/No history recorded/i)).toBeInTheDocument();
    expect(screen.queryAllByTestId('chart')).toHaveLength(0);
  });

  test('a failed request shows an error rather than an empty chart', async () => {
    axios.get.mockImplementation(() => Promise.reject(new Error('boom')));
    render(<StatusHistory />);
    await waitFor(() => expect(screen.getByText(/Failed to load history/i)).toBeInTheDocument());
  });
});

describe('x tick labels', () => {
  const END = 1_700_003_600_000;
  const ago = (ms) => END - ms;

  test('labels count back from now rather than showing a clock time', () => {
    const label = makeTickFormatter(6, END);
    expect(label(END)).toBe('now');
    expect(label(ago(2 * 3600_000))).toBe('-2h');
    expect(label(ago(6 * 3600_000))).toBe('-6h');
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
    // Mixing "-45m" and "-2h" on one axis makes even spacing look uneven.
    expect(makeTickFormatter(1, END)(ago(30 * 60_000))).toBe('-30m');
    expect(makeTickFormatter(24, END)(ago(30 * 60_000))).toBe('-1h');
    expect(makeTickFormatter(24 * 7, END)(ago(3 * 86_400_000))).toBe('-3d');
    expect(makeTickFormatter(24 * 30, END)(ago(30 * 86_400_000))).toBe('-30d');
  });

  test('a tick at or past the right edge reads "now", never "-0h" or "+1h"', () => {
    const label = makeTickFormatter(6, END);
    expect(label(END + 5_000)).toBe('now');
    expect(label(END - 100)).toBe('now');
  });

  test('the axis uses the formatter and the tooltip stays absolute', async () => {
    // Chart.js hands ticks.callback the raw timestamp and skips displayFormats
    // entirely; the tooltip takes a different path, so it keeps a real date.
    await renderPanel();
    const axis = lastChart.options.scales.x;
    expect(axis.ticks.callback(RESPONSE.end)).toBe('now');
    expect(axis.time.tooltipFormat).toBe('yyyy-MM-dd HH:mm:ss');
  });
});

describe('collapsing', () => {
  const toggle = () => screen.getByRole('button', { name: /history/i });

  test('starts expanded and can be collapsed', async () => {
    await renderPanel();
    expect(screen.getAllByTestId('chart').length).toBeGreaterThan(0);

    await act(async () => { userEvent.click(toggle()); });
    expect(screen.queryAllByTestId('chart')).toHaveLength(0);
    expect(toggle()).toHaveAttribute('aria-expanded', 'false');
  });

  test('collapsing hides the range buttons too', async () => {
    await renderPanel();
    await act(async () => { userEvent.click(toggle()); });
    expect(screen.queryByRole('group', { name: /history range/i })).not.toBeInTheDocument();
  });

  test('a collapsed panel stops polling', async () => {
    await renderPanel();
    await act(async () => { userEvent.click(toggle()); });
    const calls = axios.get.mock.calls.length;

    await flush(120);
    expect(axios.get.mock.calls.length).toBe(calls);
  });

  test('re-expanding refetches rather than showing a stale window', async () => {
    // Reopened after an hour, the panel must not still be showing the window
    // it was closed with.
    await renderPanel();
    await act(async () => { userEvent.click(toggle()); });
    const calls = axios.get.mock.calls.length;

    await act(async () => { userEvent.click(toggle()); });
    await flush();
    expect(axios.get.mock.calls.length).toBe(calls + 1);
    expect(screen.getAllByTestId('chart').length).toBeGreaterThan(0);
  });
});

describe('honesty about resolution', () => {
  test('the panel says what one point represents', async () => {
    // A 30-day chart is a two-hour mean, not a smooth 10-second sample, and
    // looks identical unless it says so.
    await renderPanel();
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
