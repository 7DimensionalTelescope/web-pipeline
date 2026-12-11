/**
 * Queue tab: the image request carries the config's yml path, an empty answer
 * shows why with the row's status and what it waits for, and the log and debug
 * paths are the ones the backend gives.
 */

import React from 'react';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axios from 'axios';
import Queue from './Queue';

// axios v1 ships ESM, which the CRA jest transform will not parse.
jest.mock('axios', () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn() },
}));

const ROW = {
  index: 1089833,
  status: 'Pending',
  config: '/lyman/data2/processed/2025-03-23/T00138/white/T00138_white_2025-03-23.yml',
  config_type: 'crossfilter',
  input_type: 'Daily',
  duration: null,
  process_start: null,
  log_file: '/logs/T00138_white_2025-03-23.log',
  debug_log_file: '/logs/T00138_white_2025-03-23_debug.log',
  comments_file: '/logs/T00138_white_2025-03-23.txt',
  waits_for: [{ index: 1089831, name: 'T00138_m875_2025-03-23', status: 'Failed' }],
};

let imagesAnswer;

function queueAnswer(rows) {
  return {
    data: {
      success: true, data: rows, count: rows.length, total: rows.length, total_all: rows.length,
      limit: 100, offset: 0, has_more: false,
      counts: { Pending: rows.length }, counts_all: { Pending: rows.length },
      counts_by_input_type: {}, counts_all_by_input_type: {},
      counts_by_config_type: {}, counts_all_by_config_type: {},
    },
  };
}

function serve(rows) {
  axios.get.mockImplementation((url) => {
    if (url.includes('/images?')) return imagesAnswer();
    return Promise.resolve(queueAnswer(rows));
  });
}

/** Render and let the first queue fetches settle; buttons found earlier are replaced. */
async function renderQueue() {
  render(<Queue />);
  await screen.findByTitle('Image');
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 60));
  });
}

beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  global.fetch = jest.fn(() =>
    Promise.resolve({ ok: true, json: () => Promise.resolve({ type: 'log', content: 'log text' }) })
  );
});

afterEach(() => {
  jest.restoreAllMocks();
  delete global.fetch;
});

test('an empty image answer shows the reason, the status and the rows it waits for', async () => {
  imagesAnswer = () => Promise.resolve({
    data: {
      success: false,
      images: [],
      reason: 'the figure directory does not exist yet',
      figure_dir: '/lyman/data2/processed/2025-03-23/T00138/white/figures',
    },
  });
  serve([ROW]);
  await renderQueue();
  userEvent.click(screen.getByTitle('Image'));

  expect(await screen.findByText('No images: the figure directory does not exist yet')).toBeInTheDocument();
  expect(screen.getByText('Status: Pending')).toBeInTheDocument();
  expect(screen.getByText('Waits for: T00138_m875_2025-03-23 (Failed)')).toBeInTheDocument();
  expect(screen.getByText(/Figure directory: .*T00138\/white\/figures/)).toBeInTheDocument();

  const url = axios.get.mock.calls.map(([u]) => u).find((u) => u.includes('/images?'));
  expect(Object.fromEntries(new URLSearchParams(url.split('?')[1]))).toEqual({ config: ROW.config });
});

test('an error answer with a sentence shows that sentence', async () => {
  const sentence = 'PathHandler.figure_dir is missing: the site needs the pipeline branch path-from-config';
  imagesAnswer = () => Promise.reject({ response: { status: 503, data: { error: sentence } } });
  serve([ROW]);
  await renderQueue();
  userEvent.click(screen.getByTitle('Image'));
  expect(await screen.findByText(`No images: ${sentence}`)).toBeInTheDocument();
  expect(screen.getByText('Status: Pending')).toBeInTheDocument();
});

test('the log and debug buttons open the paths the backend gives', async () => {
  serve([ROW]);
  await renderQueue();
  userEvent.click(screen.getByTitle('Log'));
  userEvent.click(screen.getByTitle('Debug'));
  await waitFor(() => expect(global.fetch).toHaveBeenCalledTimes(2));
  const asked = global.fetch.mock.calls.map(([u]) => new URLSearchParams(u.split('?')[1]).get('file_path'));
  expect(asked).toEqual([ROW.log_file, ROW.debug_log_file]);
});

test('a row without a log path does not get one built from its config', async () => {
  serve([{ ...ROW, log_file: undefined, debug_log_file: undefined }]);
  await renderQueue();
  userEvent.click(screen.getByTitle('Log'));
  expect(await screen.findByText('Log file not available')).toBeInTheDocument();
  userEvent.click(screen.getByTitle('Debug'));
  expect(global.fetch).not.toHaveBeenCalled();
});
