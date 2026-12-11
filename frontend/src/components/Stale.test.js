/**
 * The Stale tab against the API shapes of the specification
 * (briefs/stale-tab-spec.md): not configured, idle and ok, running, failed,
 * and empty. status.json's own fields (started_at, ended_at, message) are read
 * from `run`, where the backend puts them; the amendments add interrupted (a
 * dead pid), ok with unit errors, and a pending request. Each case asserts what the operator
 * reads and which requests the page makes, since the page must not fetch the
 * summary or the table again unless the snapshot or a filter changed.
 *
 * Chart.js needs a real canvas, so <Bar>/<Line> are mocked to a div carrying
 * their labels; a chart click is simulated by calling the options.onClick the
 * page handed them.
 */

import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import axios from 'axios';
import Stale from './Stale';
import { formatUtc } from './staleFormat';
import { ROLE_REFUSED } from '../session';
import { signedIn, withSession } from '../testSession';

jest.mock('axios', () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn() },
}));

jest.mock('chartjs-adapter-date-fns', () => ({}));

const charts = [];
jest.mock('react-chartjs-2', () => {
  const chart = (props) => {
    charts.push(props);
    return <div data-testid="chart" data-labels={(props.data.labels || []).join('|')} />;
  };
  return { Bar: chart, Line: chart };
});

const SWEEP = {
  id: 7,
  started_at: '2026-12-10T16:22:43+00:00',
  ended_at: '2026-12-10T16:26:11+00:00',
  trigger: 'schedule',
  dry_run: 0,
  pipeline_version: '1.11.21',
};

const UNITS = [
  { unit: '7DT01', refreshed_at: '2026-12-10T13:00:19+09:00', stale: 1,
    last_refresh: { sweep_id: 7, unit: '7DT01', message: 'inputs moved during the computation: nothing written' } },
  { unit: '7DT02', refreshed_at: '2026-12-09T19:43:50+09:00', stale: 0,
    last_refresh: { sweep_id: 7, unit: '7DT02', message: 'refreshed' } },
  { unit: '7DT03', refreshed_at: null, stale: 0, last_refresh: null },
];

const COUNTS = {
  total: 220250,
  by_reason: { 'source-remade': 120718, remade: 99186, orphaned: 346 },
  by_type: [
    { image_type: 'single', reason: 'remade', n: 99186 },
    { image_type: 'single', reason: 'source-remade', n: 98403 },
    { image_type: 'coadd', reason: 'source-remade', n: 16449 },
    { image_type: 'coadd', reason: 'orphaned', n: 344 },
  ],
};

const IDLE_OK = {
  configured: true,
  state: 'idle',
  status: 'ok',
  snapshot: { sweep: SWEEP, age_seconds: 720 },
  plan: { units: UNITS, n_stale: 1, n_units: 3 },
  counts: COUNTS,
  can_request: true,
  retry_after: 0,
};

const SUMMARY = {
  sweep_id: 7,
  by_sources: [
    { sources: '', n: 93453 }, { sources: 'flat', n: 39817 }, { sources: 'bias,dark,flat', n: 20528 },
    { sources: 'other', n: 7030 },
  ],
  by_unit: [{ unit: '7DT02', reason: 'remade', n: 10 }, { unit: '7DT01', reason: 'source-remade', n: 20 }],
  by_month: [{ month: '2024-02', reason: 'remade', n: 5 }, { month: 'multi-epoch', reason: 'orphaned', n: 2 }],
  by_config_type: [{ config_type: 'preprocess', n: 110011 }, { config_type: 'science', n: 108262 }],
  trend: [{ sweep_id: 7, started_at: SWEEP.started_at, reason: 'remade', n: 99186 }],
  configs: { n: 23489, products: 220101, no_config: 149 },
};

const CONFIGS = {
  rows: [{
    science_config: 'NGC0253_m675_2023-10-17', object: 'NGC0253', filter: 'm675', nightdate: '2023-10-17',
    config_type: 'science', n: 12, reasons: { 'source-remade': 12 }, sources: ['flatdark'],
    n_objects: 1, n_filters: 1, n_nights: 1, nightdate_last: '2023-10-17', config_types: ['science'],
  }, {
    science_config: 'sciproc_base', object: '3I_ATLAS', filter: 'g', nightdate: '2025-11-25',
    config_type: 'preprocess', n: 320, reasons: { remade: 149, 'source-remade': 171 }, sources: [],
    n_objects: 28, n_filters: 23, n_nights: 3, nightdate_last: '2025-12-16', config_types: ['preprocess', 'science'],
  }],
  total: 23489,
  limit: 50,
  offset: 0,
  no_config: 149,
};

const PRODUCTS = {
  rows: [{ id: 0, image_name: 'NGC0253_m675_7DT06_20231018_011012_60s', image_type: 'single', reason: 'source-remade' }],
  total: 220250,
  limit: 50,
  offset: 0,
  columns: ['id', 'image_name', 'image_type', 'reason'],
  n_configs: 23489,
};

let statusPayload;
const calls = () => axios.get.mock.calls.map(([url, opts]) => ({ url: String(url), params: opts && opts.params }));
const callsTo = (path) => calls().filter((c) => c.url.endsWith(path));

function respondWith(status) {
  statusPayload = status;
  axios.get.mockImplementation((url) => {
    const u = String(url);
    if (u.endsWith('/stale/status')) return Promise.resolve({ data: statusPayload });
    if (u.endsWith('/stale/summary')) return Promise.resolve({ data: SUMMARY });
    if (u.endsWith('/stale/configs')) return Promise.resolve({ data: CONFIGS });
    if (u.endsWith('/stale/products')) return Promise.resolve({ data: PRODUCTS });
    return Promise.reject(new Error(`unexpected GET ${u}`));
  });
}

// The status sentence: its timestamps are spans of their own.
const statusLine = () => document.querySelector('.stale-status-text').textContent;

async function flush(ms = 30) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

async function renderStale(status, session = signedIn('operator')) {
  respondWith(status);
  render(withSession(session, <Stale />));
  await waitFor(() => expect(callsTo('/stale/status').length).toBeGreaterThan(0));
  await flush();
}

beforeEach(() => {
  charts.length = 0;
  Element.prototype.scrollIntoView = jest.fn(); // not in jsdom
});

afterEach(() => jest.clearAllMocks());

describe('Stale tab', () => {
  test('not configured is one sentence and nothing else is fetched', async () => {
    await renderStale({ configured: false });
    expect(screen.getByText(/sweep is not set up on this server/)).toBeInTheDocument();
    expect(screen.queryByText(/Masterframe plans/)).toBeNull();
    expect(screen.queryByRole('button', { name: /refresh now/i })).toBeNull();
    expect(callsTo('/stale/summary')).toHaveLength(0);
    expect(callsTo('/stale/configs')).toHaveLength(0);
  });

  test('idle and ok: last sweep, plan cells, totals, and the config table', async () => {
    await renderStale(IDLE_OK);
    expect(statusLine()).toMatch(new RegExp(`last sweep ended ${formatUtc(SWEEP.ended_at)}`, 'i'));
    expect(screen.getByText(/12 min ago/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /refresh now/i })).toBeEnabled();

    expect(statusLine()).toMatch(
      /on schedule\. Masterframe plans: 1 of 3 still stale after the sweep; the last refresh of 7DT01 wrote nothing\./);
    expect(screen.getByRole('button', { name: 'Hide units' })).toHaveAttribute('aria-expanded', 'true');
    const cells = screen.getAllByRole('listitem');
    expect(cells).toHaveLength(3);
    expect(within(cells[0]).getByText('Stale')).toBeInTheDocument();
    expect(within(cells[0]).getByText(/inputs moved during the computation/)).toBeInTheDocument();
    expect(within(cells[1]).getByText('Current')).toBeInTheDocument();
    expect(within(cells[1]).queryByText(/Last refresh/)).toBeNull();
    expect(within(cells[2]).getByText('Never refreshed')).toBeInTheDocument();

    const tiles = within(document.querySelector('.summary-box'));
    expect(tiles.getByText('220,250')).toBeInTheDocument();
    expect(tiles.getByText('99,186')).toBeInTheDocument();

    expect(screen.getByText('NGC0253_m675_2023-10-17')).toBeInTheDocument();
    const rows = screen.getAllByRole('row').filter((r) => r.closest('.stale-table'));
    expect(within(rows[1]).getByText('source-remade')).toBeInTheDocument();
    expect(within(rows[2]).getByText('28 objects')).toBeInTheDocument();
    expect(within(rows[2]).getByText('23 filters')).toBeInTheDocument();
    expect(within(rows[2]).getByText('2025-11-25 \u2013 2025-12-16')).toBeInTheDocument();
    expect(within(rows[2]).getByText('preprocess, science')).toBeInTheDocument();
    expect(within(rows[2]).getByText('remade 149, source-remade 171')).toBeInTheDocument();
    expect(screen.getByText(/149 stale products have no config to rerun from/)).toBeInTheDocument();
    expect(screen.getByText('23,489 configs to rerun', { exact: false })).toBeInTheDocument();
    expect(callsTo('/stale/configs')[0].params).toEqual({ limit: 50, offset: 0 });
    expect(callsTo('/stale/summary')).toHaveLength(1);
    expect(screen.getByRole('link', { name: /config names of this selection/i }))
      .toHaveAttribute('href', '/pipeline/api/stale/configs.txt?');
    expect(screen.getByRole('link', { name: /the first 5,000 of 23,489; narrow the filters to get the rest/ }))
      .toBeInTheDocument();
    expect(screen.getByRole('link', { name: '23,489' })).toHaveAttribute('href', '#stale-table');
    expect(screen.getByText(/the charts count the whole snapshot; a click adds to the filters already set/i))
      .toBeInTheDocument();
    expect(screen.getAllByText(/to filter the table/i)).toHaveLength(1);
    expect(screen.getByRole('columnheader', { name: /^Config type/ })).toBeInTheDocument();
    expect(screen.queryByRole('columnheader', { name: /^Type/ })).toBeNull();
  });

  test('a dry run: the plan clause says once that the plans were checked, and the grid opens', async () => {
    const dryUnits = UNITS.map((u) => (u.unit === '7DT01'
      ? { ...u, last_refresh: { ...u.last_refresh, message: 'dry run: nothing written' } } : u));
    await renderStale({ ...IDLE_OK, snapshot: { ...IDLE_OK.snapshot, sweep: { ...SWEEP, dry_run: 1 } },
      plan: { ...IDLE_OK.plan, units: dryUnits } });
    expect(statusLine()).toMatch(
      /on schedule \(dry run\)\. Masterframe plans: 1 of 3 stale; the sweep was a dry run, so they were checked, not refreshed\./);
    expect(screen.getAllByText(/checked, not refreshed/)).toHaveLength(1);
    expect(screen.getAllByRole('listitem')).toHaveLength(3);
    expect(screen.queryByText(/Last refresh: dry run/)).toBeNull();
    expect(screen.getByText('Refreshed 12-10 04:00')).toBeInTheDocument();
  });

  test('all plans current: the clause says so and the grid is closed behind one control', async () => {
    const current = UNITS.map((u) => ({ ...u, stale: 0, last_refresh: u.last_refresh && { ...u.last_refresh, message: 'refreshed' } }));
    await renderStale({ ...IDLE_OK, plan: { units: current, n_stale: 0, n_units: 3 } });
    expect(statusLine()).toMatch(/on schedule\. Masterframe plans: all 3 current\.Show units$/);
    expect(screen.queryByRole('list', { name: /masterframe plans by unit/i })).toBeNull();
    const toggle = screen.getByRole('button', { name: 'Show units' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggle);
    expect(screen.getAllByRole('listitem')).toHaveLength(3);
    expect(screen.getByRole('button', { name: 'Hide units' })).toHaveAttribute('aria-expanded', 'true');
  });

  test('a unit still stale after the sweep opens the grid under the status line', async () => {
    const units = UNITS.map((u) => ({ ...u, last_refresh: u.last_refresh && { ...u.last_refresh, message: 'refreshed' } }));
    await renderStale({ ...IDLE_OK, plan: { ...IDLE_OK.plan, units } });
    expect(statusLine()).toMatch(/Masterframe plans: 1 of 3 still stale after the sweep\.Hide units$/);
    const grid = screen.getByRole('list', { name: /masterframe plans by unit/i });
    expect(grid.closest('.stale-status')).not.toBeNull();
    expect(within(grid).getAllByRole('listitem')[0]).toHaveClass('is-stale');
  });

  test('no snapshot yet and not configured: no plan clause', async () => {
    await renderStale({
      configured: true, state: 'idle', status: undefined, snapshot: null,
      plan: { units: [], n_stale: 0, n_units: 0 }, counts: { total: 0, by_reason: {}, by_type: [] },
      can_request: true, retry_after: 0,
    });
    expect(screen.queryByText(/Masterframe plans/)).toBeNull();
    expect(screen.queryByRole('button', { name: /units$/ })).toBeNull();
  });

  test('the config type filter lists the types with their product counts', async () => {
    await renderStale(IDLE_OK);
    const select = screen.getByRole('combobox', { name: /config type/i });
    expect(within(select).getByRole('option', { name: 'science (108,262 products)' })).toBeInTheDocument();
    fireEvent.change(select, { target: { value: 'science' } });
    await flush();
    expect(callsTo('/stale/configs').pop().params).toEqual({ config_type: 'science', limit: 50, offset: 0 });
    expect(screen.getByText(/counts only its science products here; a rerun of the config covers all of them/))
      .toBeInTheDocument();
  });

  test('a unit whose refresh raised: the clause names it with its message, and the grid opens', async () => {
    const units = UNITS.map((u) => (u.unit === '7DT02'
      ? { ...u, last_refresh: { ...u.last_refresh, message: 'ValueError: no flat for m400' } } : u));
    await renderStale({
      ...IDLE_OK, plan: { ...IDLE_OK.plan, units },
      run: { state: 'idle', status: 'ok', message: 'refresh_plan 7DT02: ValueError: no flat for m400' },
    });
    expect(statusLine()).toMatch(new RegExp('Masterframe plans: 1 of 3 still stale after the sweep; '
      + '7DT02 refresh failed: ValueError: no flat for m400; the last refresh of 7DT01 wrote nothing\\.'));
    const cells = screen.getAllByRole('listitem');
    expect(within(cells[1]).getByText('Refresh failed: ValueError: no flat for m400')).toBeInTheDocument();
    expect(cells[1]).toHaveClass('is-error');
    expect(within(cells[0]).getByText(/Last refresh: inputs moved/)).toBeInTheDocument();
    expect(cells[0]).not.toHaveClass('is-error');
    expect(screen.queryByText(/could not be refreshed/)).toBeNull();
  });

  test('a click on a header sorts on the server', async () => {
    await renderStale(IDLE_OK);
    fireEvent.click(screen.getByRole('columnheader', { name: /night/i }));
    await flush();
    expect(callsTo('/stale/configs').pop().params).toEqual({ sort: 'nightdate', order: 'asc', limit: 50, offset: 0 });
    fireEvent.click(screen.getByRole('columnheader', { name: /night/i }));
    await flush();
    expect(callsTo('/stale/configs').pop().params).toMatchObject({ sort: 'nightdate', order: 'desc' });
  });

  test('charts are labelled in reading form, and one sweep draws no trend', async () => {
    await renderStale(IDLE_OK);
    const labels = screen.getAllByTestId('chart').map((c) => c.getAttribute('data-labels'));
    expect(labels[0]).toBe('01|02');
    expect(labels[1]).toBe('flat|bias, dark, flat|other');
    expect(screen.getByText(/products have no re-made source \(the image itself was made again, or orphaned\)/))
      .toHaveTextContent(/^93,453 products/);
    expect(labels[2]).toBe('2024-02|multi-epoch');
    expect(labels).toHaveLength(3);
    expect(screen.getByText(/only one sweep is kept so far/i)).toBeInTheDocument();
  });

  test('a click on a bar sets the matching filter and refetches the table', async () => {
    await renderStale(IDLE_OK);
    const before = callsTo('/stale/configs').length;
    fireEvent.click(screen.getByRole('button', { name: '16,449' }));
    await flush();
    const last = callsTo('/stale/configs').pop();
    expect(callsTo('/stale/configs').length).toBeGreaterThan(before);
    expect(last.params).toEqual({ image_type: 'coadd', reason: 'source-remade', limit: 50, offset: 0 });
    expect(Element.prototype.scrollIntoView).toHaveBeenCalledTimes(1);
    expect(Element.prototype.scrollIntoView.mock.instances[0].id).toBe('stale-table');
    expect(screen.getByRole('link', { name: /config names/i }))
      .toHaveAttribute('href', '/pipeline/api/stale/configs.txt?image_type=coadd&reason=source-remade');

    const month = charts.filter((c) => (c.data.labels || []).join('|') === '2024-02|multi-epoch').pop();
    await act(async () => month.options.onClick({}, [{ index: 0 }]));
    await flush();
    expect(callsTo('/stale/configs').pop().params).toMatchObject({
      image_type: 'coadd', nightdate_from: '2024-02-01', nightdate_to: '2024-02-29',
    });
    expect(callsTo('/stale/summary')).toHaveLength(1);
  });

  test('a sources bar selects its exact set; "other" sets no filter; the count of none is a link', async () => {
    await renderStale(IDLE_OK);
    const before = callsTo('/stale/configs').length;
    const sources = charts.find((c) => (c.data.labels || [])[0] === 'flat');
    await act(async () => sources.options.onClick({}, [{ index: 2 }]));
    await flush();
    expect(callsTo('/stale/configs')).toHaveLength(before);
    await act(async () => sources.options.onClick({}, [{ index: 0 }]));
    await flush();
    expect(callsTo('/stale/configs').pop().params).toEqual({ sources: 'flat', limit: 50, offset: 0 });
    expect(screen.getByText(/Re-made sources exactly: flat/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '93,453' }));
    await flush();
    expect(callsTo('/stale/configs').pop().params).toEqual({ sources: '', limit: 50, offset: 0 });
    expect(screen.getByText('With no re-made source')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /remove this filter/i }));
    await flush();
    expect(callsTo('/stale/configs').pop().params).toEqual({ limit: 50, offset: 0 });
  });

  test('an empty set of sources reads the same in the chart note, the filter chip and the table', async () => {
    await renderStale(IDLE_OK);
    const table = document.querySelector('.stale-table');
    expect(within(table).getByText('no re-made source')).toBeInTheDocument();
    expect(within(table).queryByText('\u2014')).toBeNull();
    expect(screen.getByText(/products have no re-made source/)).toBeInTheDocument();
  });

  test('the switch to "By image" asks for products and shows their columns', async () => {
    await renderStale(IDLE_OK);
    fireEvent.click(within(screen.getByRole('group', { name: 'Rows' })).getByRole('button', { name: 'By image' }));
    await flush();
    expect(callsTo('/stale/products')[0].params).toEqual({ limit: 50, offset: 0 });
    expect(within(document.querySelector('.stale-table')).getByRole('columnheader', { name: /^Image\W*$/ }))
      .toBeInTheDocument();
    expect(screen.getByRole('link', { name: /config names/i })).toHaveTextContent('the first 5,000 of 23,489');
    expect(screen.getByText('NGC0253_m675_7DT06_20231018_011012_60s')).toBeInTheDocument();
    expect(screen.queryByRole('columnheader', { name: 'id' })).toBeNull();
    expect(within(document.querySelector('.stale-table')).getByRole('columnheader', { name: /^Image type/ }))
      .toBeInTheDocument();
  });

  test('by image, the config-names link says how many configs it holds', async () => {
    respondWith(IDLE_OK);
    const base = axios.get.getMockImplementation();
    axios.get.mockImplementation((url, opts) => (String(url).endsWith('/stale/products')
      ? Promise.resolve({ data: { ...PRODUCTS, total: 346, n_configs: 295 } }) : base(url, opts)));
    render(<Stale />);
    await flush(60);
    fireEvent.click(within(screen.getByRole('group', { name: 'Rows' })).getByRole('button', { name: 'By image' }));
    await flush();
    expect(screen.getByRole('link', { name: /config names/i })).toHaveTextContent('(text, 295 configs)');
  });

  test('the pager asks for the next page on the server', async () => {
    await renderStale(IDLE_OK);
    expect(screen.getByText(/page 1 \/ 470/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /next/i }));
    await flush();
    expect(callsTo('/stale/configs').pop().params).toEqual({ limit: 50, offset: 50 });
  });

  test('running: the button is disabled and says why', async () => {
    await renderStale({
      ...IDLE_OK, state: 'running', status: undefined,
      run: { state: 'running', started_at: '2026-12-10T17:22:43+00:00', trigger: 'schedule', min_interval: 600 },
    });
    expect(screen.getByText(/a sweep has been running since/i)).toBeInTheDocument();
    expect(statusLine()).toMatch(new RegExp(`from the sweep that ended ${formatUtc(SWEEP.ended_at)} \\(12 min ago\\)`));
    expect(screen.getByRole('button', { name: /refresh now/i })).toBeDisabled();
    expect(screen.getByText('A sweep is running.')).toBeInTheDocument();
  });

  test('interrupted: says so, and a request is allowed again', async () => {
    await renderStale({
      ...IDLE_OK, state: 'interrupted', status: undefined,
      run: { state: 'running', pid: 4321, started_at: '2026-12-10T17:22:43+00:00', trigger: 'schedule' },
    });
    expect(screen.getByText('Interrupted')).toBeInTheDocument();
    expect(statusLine()).toMatch(/last sweep was interrupted \(started 2026-12-10 17:22 UTC\)/);
    expect(screen.getByRole('button', { name: /refresh now/i })).toBeEnabled();
  });

  test('ok with a message: the status line says OK, with no separate warning line', async () => {
    await renderStale({ ...IDLE_OK, run: { state: 'idle', status: 'ok', message: 'refresh_plan 7DT03: ValueError' } });
    expect(screen.getByText('OK')).toBeInTheDocument();
    expect(screen.queryByText(/could not be refreshed/)).toBeNull();
  });

  test('an old snapshot is not OK: the service may be stopped', async () => {
    await renderStale({ ...IDLE_OK, snapshot: { ...IDLE_OK.snapshot, age_seconds: 6 * 3600 } });
    expect(screen.queryByText('OK')).toBeNull();
    expect(screen.getByText('Old')).toBeInTheDocument();
    expect(screen.getByText(/No sweep has finished for 6 h; the hourly service may be stopped/)).toBeInTheDocument();
  });

  test('a pending request disables the button', async () => {
    await renderStale({ ...IDLE_OK, can_request: false, request_pending: true });
    expect(screen.getByRole('button', { name: /refresh now/i })).toBeDisabled();
    expect(screen.getByText(/a sweep has been requested/i)).toBeInTheDocument();
  });

  test('a request that would be dropped: disabled, with the wait shown rounded up', async () => {
    await renderStale({ ...IDLE_OK, can_request: false, retry_after: 475 });
    expect(screen.getByRole('button', { name: /refresh now/i })).toBeDisabled();
    expect(screen.getByText(/new one can be asked for in 8 min\./)).toBeInTheDocument();
  });

  test('failed: the message is shown and the older snapshot is named', async () => {
    await renderStale({
      ...IDLE_OK, status: 'failed',
      run: { state: 'idle', status: 'failed', ended_at: '2026-12-10T17:30:00+00:00',
        message: 'OperationalError: database is locked' },
    });
    expect(screen.getByText('Failed')).toBeInTheDocument();
    expect(screen.getByText(/OperationalError: database is locked/)).toBeInTheDocument();
    expect(screen.queryByText(/could not be refreshed/)).toBeNull();
    expect(statusLine()).toMatch(new RegExp(`from the sweep that ended ${formatUtc(SWEEP.ended_at)} \\(12 min ago\\)`));
  });

  test('empty: no sweep has finished, so no summary or table is fetched', async () => {
    await renderStale({
      configured: true, state: 'idle', status: undefined, snapshot: null,
      plan: { units: [], n_stale: 0, n_units: 0 }, counts: { total: 0, by_reason: {}, by_type: [] },
      can_request: true, retry_after: 0,
    });
    expect(screen.getByText('No sweep has finished yet.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /refresh now/i })).toBeEnabled();
    expect(callsTo('/stale/summary')).toHaveLength(0);
    expect(callsTo('/stale/configs')).toHaveLength(0);
  });

  test('two kept sweeps draw the trend', async () => {
    const trend = [
      { sweep_id: 6, started_at: '2026-12-10T15:22:43+00:00', reason: 'remade', n: 99000 },
      { sweep_id: 7, started_at: SWEEP.started_at, reason: 'remade', n: 99186 },
    ];
    axios.get.mockImplementation((url) => {
      const u = String(url);
      if (u.endsWith('/stale/summary')) return Promise.resolve({ data: { ...SUMMARY, trend } });
      if (u.endsWith('/stale/configs')) return Promise.resolve({ data: CONFIGS });
      return Promise.resolve({ data: IDLE_OK });
    });
    render(<Stale />);
    await flush(60);
    const line = charts.filter((c) => !c.data.labels).pop();
    expect(line.data.datasets.map((d) => d.label)).toEqual(['remade']);
    expect(line.data.datasets[0].data).toHaveLength(2);
    expect(line.options.scales.y.beginAtZero).toBe(false);
    // in UTC whatever the browser's zone
    const x = Date.parse(SWEEP.started_at);
    expect(line.options.scales.x.ticks.callback(x)).toBe('12-10 16:22');
    expect(line.options.plugins.tooltip.callbacks.title([{ parsed: { x } }])).toBe('2026-12-10 16:22 UTC');
    expect(screen.getAllByText('+186 since the previous sweep')).toHaveLength(2);
  });

  test('a sweep with no stale product is a zero on the trend', async () => {
    const trend = [
      { sweep_id: 5, started_at: '2026-12-10T14:22:43+00:00', reason: 'remade', n: 98000 },
      { sweep_id: 6, started_at: '2026-12-10T15:22:43+00:00', reason: null, n: 0 },
      { sweep_id: 7, started_at: SWEEP.started_at, reason: 'remade', n: 99186 },
    ];
    axios.get.mockImplementation((url) => {
      const u = String(url);
      if (u.endsWith('/stale/summary')) return Promise.resolve({ data: { ...SUMMARY, trend } });
      if (u.endsWith('/stale/configs')) return Promise.resolve({ data: CONFIGS });
      return Promise.resolve({ data: IDLE_OK });
    });
    render(<Stale />);
    await flush(60);
    const line = charts.filter((c) => !c.data.labels).pop();
    expect(line.data.datasets[0].data.map((p) => p.y)).toEqual([98000, 0, 99186]);
  });

  test('a snapshot with no stale products says so once, and draws no chart with one sweep', async () => {
    await renderStale({ ...IDLE_OK, counts: { total: 0, by_reason: {}, by_type: [] } });
    expect(screen.queryByText('0')).toBeNull();
    expect(screen.queryAllByTestId('chart')).toHaveLength(0);
    expect(screen.getByText('No stale products: no config needs a rerun.')).toBeInTheDocument();
    expect(screen.queryByText(/match these filters/)).toBeNull();
    expect(callsTo('/stale/configs')).toHaveLength(0);
  });

  test('a drop to zero keeps the trend, one panel per reason', async () => {
    const trend = [
      { sweep_id: 6, started_at: '2026-12-10T15:22:43+00:00', reason: 'remade', n: 99000 },
      { sweep_id: 6, started_at: '2026-12-10T15:22:43+00:00', reason: 'orphaned', n: 340 },
      { sweep_id: 7, started_at: SWEEP.started_at, reason: null, n: 0 },
    ];
    const zero = { ...IDLE_OK, counts: { total: 0, by_reason: {}, by_type: [] } };
    axios.get.mockImplementation((url) => (String(url).endsWith('/stale/summary')
      ? Promise.resolve({ data: { ...SUMMARY, trend } }) : Promise.resolve({ data: zero })));
    render(<Stale />);
    await flush(60);
    expect(screen.getByText('No stale products: no config needs a rerun.')).toBeInTheDocument();
    const lines = charts.filter((c) => !c.data.labels).slice(-2);
    expect(lines.map((c) => c.data.datasets[0].label)).toEqual(['remade', 'orphaned']);
    expect(lines[1].data.datasets[0].data.map((p) => p.y)).toEqual([340, 0]);
  });

  test('Refresh now posts the request without a password prompt', async () => {
    axios.post.mockResolvedValue({ status: 202, data: {} });
    await renderStale(IDLE_OK);
    fireEvent.click(screen.getByRole('button', { name: /refresh now/i }));
    await flush(60);
    expect(screen.queryByRole('dialog')).toBeNull();
    const posts = axios.post.mock.calls.map(([url]) => String(url));
    expect(posts).toEqual(['/pipeline/api/stale/refresh']);
  });

  test('a member sees the status but no Refresh now', async () => {
    await renderStale(IDLE_OK, signedIn('member'));
    expect(statusLine()).toMatch(/last sweep ended/i);
    expect(screen.queryByRole('button', { name: /refresh now/i })).toBeNull();
  });

  test('a 401 on Refresh now ends the session, which opens the login form', async () => {
    axios.post.mockRejectedValue({ response: { status: 401, data: {} } });
    const session = signedIn('operator');
    await renderStale(IDLE_OK, session);
    fireEvent.click(screen.getByRole('button', { name: /refresh now/i }));
    await flush(60);
    expect(session.sessionEnded).toHaveBeenCalledTimes(1);
  });

  test('a 403 on Refresh now says the role does not allow it and reads the session again', async () => {
    axios.post.mockRejectedValue({ response: { status: 403, data: {} } });
    const session = signedIn('operator');
    await renderStale(IDLE_OK, session);
    fireEvent.click(screen.getByRole('button', { name: /refresh now/i }));
    await flush(60);
    expect(screen.getByRole('status')).toHaveTextContent(ROLE_REFUSED);
    expect(session.refresh).toHaveBeenCalledTimes(1);
  });

  test.each(['/stale/status', '/stale/summary', '/stale/configs'])(
    'a 401 on %s ends the session and shows no load error', async (path) => {
      respondWith(IDLE_OK);
      const answer = axios.get.getMockImplementation();
      axios.get.mockImplementation((url) => (String(url).endsWith(path)
        ? Promise.reject({ response: { status: 401, data: { error: 'Log in to do this.' } } })
        : answer(url)));
      const session = signedIn('member');
      render(withSession(session, <Stale />));
      await flush(60);
      expect(session.sessionEnded).toHaveBeenCalled();
      expect(screen.queryByText(/Failed to load|Log in to do this/)).toBeNull();
    });

  test('after a 202 the button says a sweep was requested, and no notice repeats it', async () => {
    axios.post.mockImplementation(() => {
      statusPayload = { ...IDLE_OK, can_request: false, request_pending: true };
      return Promise.resolve({ status: 202, data: {} });
    });
    await renderStale(IDLE_OK);
    fireEvent.click(screen.getByRole('button', { name: /refresh now/i }));
    await flush(60);
    await waitFor(() => expect(screen.getByText(/a sweep has been requested/i)).toBeInTheDocument());
    expect(document.querySelector('.stale-notice')).toBeNull();
  });

  test('a refusal notice goes once the status changes', async () => {
    axios.post.mockRejectedValue({ response: { status: 409, data: {} } });
    await renderStale(IDLE_OK);
    fireEvent.click(screen.getByRole('button', { name: /refresh now/i }));
    await flush(60);
    expect(document.querySelector('.stale-notice')).toHaveTextContent('A sweep is already running or requested.');
    statusPayload = { ...IDLE_OK, snapshot: { ...IDLE_OK.snapshot, sweep: { ...SWEEP, id: 8 } } };
    fireEvent(document, new Event('visibilitychange'));
    await waitFor(() => expect(document.querySelector('.stale-notice')).toBeNull());
  });

  test('a refused request says why', async () => {
    axios.post.mockRejectedValue({ response: { status: 429, data: { retry_after: 300 } } });
    await renderStale(IDLE_OK);
    fireEvent.click(screen.getByRole('button', { name: /refresh now/i }));
    await flush(60);
    await waitFor(() => expect(screen.getByRole('status'))
      .toHaveTextContent('The last sweep is too recent; try again in 5 min.'));
  });
});
