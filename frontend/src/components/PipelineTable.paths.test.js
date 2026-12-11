/**
 * Pipeline tab: image requests carry the row's image_config, the yml the
 * backend has PathHandler place for the row (masterframe rows and their
 * sub-buttons included), an empty answer shows why with the row's
 * status, white rows sit beside the science rows, and a row's comment count
 * follows the comments its popup reads.
 */

import React from 'react';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axios from 'axios';
import PipelineTable from './PipelineTable';

// axios v1 ships ESM, which the CRA jest transform will not parse.
jest.mock('axios', () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn() },
}));

const MASTER_ROW = {
  id: 1,
  unit: '7DT13',
  nightdate: '2026-04-18',
  status: 'completed',
  bias: true,
  dark: [],
  flat: [],
  comments: 0,
  config_file: '/home/pipeline/processed_debug/2026-04-18/2026-04-18_7DT13.yml',
  image_config: '/balmer/data1/processed/2026-04-18/2026-04-18_7DT13.yml',
  comments_file: '/balmer/data1/processed/2026-04-18/2026-04-18_7DT13.txt',
};

const SCIENCE_ROW = {
  id: 2,
  object: 'T00138',
  filter: 'm400',
  nightdate: '2025-03-23',
  config_type: 'science',
  status: 'completed',
  progress: 100,
  config_file: '/lyman/data2/processed/2025-03-23/T00138/m400/T00138_m400_2025-03-23.yml',
};

const WHITE_ROW = {
  id: 3,
  object: 'T00138',
  filter: 'white',
  unit: null,
  nightdate: '2025-03-23',
  config_type: 'crossfilter',
  status: 'white_coadd-configured',
  progress: 0,
  config_file: '/lyman/data2/processed/2025-03-23/T00138/white/T00138_white_2025-03-23.yml',
  image_config: '/lyman/data2/processed/2025-03-23/T00138/white/T00138_white_2025-03-23.yml',
};

let imagesAnswer;
let imageAnswer;
let commentsAnswer;

beforeEach(() => {
  imagesAnswer = { success: true, images: [] };
  imageAnswer = Promise.resolve({ data: new Blob() });
  commentsAnswer = { comments: [] };
  axios.get.mockImplementation((url) => {
    if (url.includes('/masterframe-status')) return Promise.resolve({ data: [MASTER_ROW] });
    if (url.includes('/pipeline-status')) return Promise.resolve({ data: [SCIENCE_ROW, WHITE_ROW] });
    if (url.includes('/images?')) return Promise.resolve({ data: imagesAnswer });
    if (url.includes('/image?')) return imageAnswer;
    if (url.includes('/comments')) return Promise.resolve({ data: commentsAnswer });
    return Promise.resolve({ data: [] });
  });
  jest.spyOn(console, 'error').mockImplementation(() => {});
  global.fetch = jest.fn(() =>
    Promise.resolve({ ok: true, json: () => Promise.resolve({ content: 'x' }) })
  );
  global.URL.createObjectURL = jest.fn(() => 'blob:x');
  jest.spyOn(window, 'open').mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
  delete global.fetch;
});

const calledUrls = (part) => axios.get.mock.calls.map(([u]) => u).filter((u) => u.includes(part));
const query = (url) => new URLSearchParams(url.split('?')[1]);

async function renderTable() {
  render(<PipelineTable initialDate="2025-03-23" />);
  await screen.findByText('T00138');
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
}

/** The action buttons of the expanded detail row whose filter cell reads `filter`. */
async function detailRow(filter) {
  userEvent.click(screen.getByText('T00138'));
  const cell = await screen.findByText(filter, { selector: '.filter-cell-row span' });
  return cell.closest('tr');
}

test('the masterframe Images button and sub-button send the image_config', async () => {
  await renderTable();
  const [masterImages] = screen.getAllByTitle('Images');
  userEvent.click(masterImages);
  await waitFor(() => expect(calledUrls('/images?')).toHaveLength(1));
  expect(Object.fromEntries(query(calledUrls('/images?')[0]))).toEqual({ config: MASTER_ROW.image_config });

  userEvent.click(screen.getByText('Available'));
  await waitFor(() => expect(calledUrls('/image?')).toHaveLength(1));
  expect(Object.fromEntries(query(calledUrls('/image?')[0]))).toEqual({
    config: MASTER_ROW.image_config, dtype: 'bias', target: '',
  });
});

test('a sub-button with no image shows the reason the backend gives', async () => {
  const body = { success: false, error: 'No image found', reason: 'the figure directory does not exist yet' };
  imageAnswer = Promise.reject({ response: { status: 404, data: { text: () => Promise.resolve(JSON.stringify(body)) } } });
  imageAnswer.catch(() => {});
  await renderTable();
  userEvent.click(screen.getByText('Available'));
  expect(await screen.findByText('No images: the figure directory does not exist yet')).toBeInTheDocument();
  expect(screen.getByText('Status: completed')).toBeInTheDocument();
  expect(window.open).not.toHaveBeenCalled();
});

test('a white row is listed with the science rows and its image button sends its config', async () => {
  imagesAnswer = {
    success: false,
    images: [],
    reason: 'the figure directory does not exist yet',
    figure_dir: '/lyman/data2/processed/2025-03-23/T00138/white/figures',
  };
  await renderTable();
  const row = await detailRow('white');
  userEvent.click(row.querySelector('[title="Images"]'));
  expect(await screen.findByText('No images: the figure directory does not exist yet')).toBeInTheDocument();
  expect(screen.getByText('Status: white_coadd-configured')).toBeInTheDocument();
  expect(query(calledUrls('/images?')[0]).get('config')).toBe(WHITE_ROW.image_config);
});

test('a row with no recorded log path opens no made-up path', async () => {
  await renderTable();
  const row = await detailRow('m400');
  userEvent.click(row.querySelector('[title="Log"]'));
  expect(await screen.findByText('No log file is recorded for this row')).toBeInTheDocument();
  expect(global.fetch).not.toHaveBeenCalled();
});

test('the comment count follows the comments the popup reads', async () => {
  commentsAnswer = {
    comments: [
      { author: 'a', datetime: '2026-04-18T00:00:00Z', text: 'one' },
      { author: 'b', datetime: '2026-04-18T00:00:00Z', text: 'two' },
    ],
  };
  await renderTable();
  const [masterComments] = screen.getAllByTitle('Comments');
  userEvent.click(masterComments);
  await screen.findByText('one');
  userEvent.click(screen.getByText('✕'));
  expect(await screen.findByRole('button', { name: 'View comments' })).toHaveTextContent('2');
});
