/** The QA criteria of master frames are asked for as `preprocess` (the pipeline's file name). */

import React from 'react';
import { render, waitFor } from '@testing-library/react';
import QA from './QA';

jest.mock('../utils/Plotting', () => ({ ChartRenderer: () => null }));
jest.mock('jspdf', () => function jsPDF() {});

beforeEach(() => {
  global.fetch = jest.fn(() => Promise.resolve({ ok: true, json: () => Promise.resolve({}) }));
});

afterEach(() => {
  delete global.fetch;
});

test('QA asks for the preprocess and science criteria', async () => {
  render(<QA />);
  await waitFor(() => expect(global.fetch).toHaveBeenCalledWith('/pipeline/api/qa-config?type=science'));
  const asked = global.fetch.mock.calls.map(([u]) => u).filter((u) => u.includes('/qa-config'));
  expect(asked.sort()).toEqual(['/pipeline/api/qa-config?type=preprocess', '/pipeline/api/qa-config?type=science']);
});
