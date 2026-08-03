/**
 * Queue filter panel: what the checkboxes actually ask the server for.
 *
 * The filters are applied by SQL now, so the only thing standing between a
 * ticked box and the rows on screen is the query this component builds. These
 * tests assert that query directly - they render the real component, click the
 * real checkboxes, and read the params off the mocked axios call.
 *
 * Written after a report that ticking Completed/Failed/Stashed/Rejected showed
 * no list. The API was fine; the query the UI sent was not.
 */

import React from 'react';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axios from 'axios';
import Queue from './Queue';

// A factory, not jest.mock('axios') on its own: axios v1 ships ESM, which the
// CRA jest transform will not parse, and automock still loads the real module
// to read its shape. This never touches it.
jest.mock('axios', () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(() => Promise.resolve({ data: {} })) },
}));

// The live shape, trimmed. Note what the server actually reports: exactly one
// config_type ("science"), and input_type values that are capitalised.
const COUNTS_ALL = {
  Completed: 244, Failed: 42369, Processing: 21,
  Ready: 107334, Rejected: 687, Stashed: 6937,
};
const BY_INPUT_TYPE = { Daily: 6859, Reprocess: 569, ToO: 322, 'User-input': 149842 };
const BY_CONFIG_TYPE = { science: 157592 };

const row = (index, status) => ({
  index,
  status,
  config: `/cfg/${index}.yml`,
  config_type: 'science',
  input_type: 'Daily',
  duration: 1,
  process_start: null,
});

let lastParams;

beforeEach(() => {
  lastParams = undefined;
  axios.get.mockImplementation((url, opts) => {
    lastParams = opts && opts.params;
    return Promise.resolve({
      data: {
        success: true,
        data: [row(1, 'Completed'), row(2, 'Failed')],
        count: 2,
        total: 50237,
        total_all: 157592,
        limit: 100,
        offset: 0,
        has_more: true,
        counts: COUNTS_ALL,
        counts_all: COUNTS_ALL,
        counts_all_by_input_type: BY_INPUT_TYPE,
        counts_all_by_config_type: BY_CONFIG_TYPE,
        counts_by_input_type: BY_INPUT_TYPE,
        counts_by_config_type: BY_CONFIG_TYPE,
      },
    });
  });
});

afterEach(() => jest.clearAllMocks());

/** The checkbox for `label` inside the filter group titled `groupTitle`. */
function boxIn(groupTitle, label) {
  const title = screen.getByText(groupTitle, { selector: '.filter-group-title' });
  const group = title.closest('.filter-group');
  const box = boxesIn(groupTitle).find((cb) =>
    cb.closest('label').textContent.trim().toLowerCase().startsWith(label.toLowerCase())
  );
  if (!box) {
    throw new Error(
      `no "${label}" checkbox in ${groupTitle}; found: ` +
        boxesIn(groupTitle).map((c) => JSON.stringify(c.closest('label').textContent)).join(', ') +
        ` (group html present: ${Boolean(group)})`
    );
  }
  return box;
}

function boxesIn(groupTitle) {
  const title = screen.getByText(groupTitle, { selector: '.filter-group-title' });
  return Array.from(title.closest('.filter-group').querySelectorAll('input[type=checkbox]'));
}

/** Let pending promises and the effects they trigger settle. */
async function flush(ms = 60) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

async function renderQueue() {
  render(<Queue />);
  await waitFor(() => expect(axios.get).toHaveBeenCalled());
  // The panel appears only once counts_all has arrived and seeded the boxes.
  await flush();
  // user-event v13: no .setup(), the API is called directly and is synchronous.
  return userEvent;
}

describe('status filter', () => {
  test('the four terminal statuses are sent to the server', async () => {
    const user = await renderQueue();

    // Default is Processing/Ready/Completed/Failed ticked. Reach the reported
    // selection by unticking the two active ones - Stashed and Rejected start
    // unticked, so tick those.
    await user.click(boxIn('Status', 'Processing'));
    await user.click(boxIn('Status', 'Ready'));
    await user.click(boxIn('Status', 'Stashed'));
    await user.click(boxIn('Status', 'Rejected'));

    await flush();
    await waitFor(() => {
      const sent = String(lastParams.status || '').split(',').sort();
      expect(sent).toEqual(['completed', 'failed', 'rejected', 'stashed']);
    });
  });

  test('unticking every status asks for nothing, rather than everything', async () => {
    const user = await renderQueue();

    for (const s of ['Processing', 'Ready', 'Completed', 'Failed']) {
      await user.click(boxIn('Status', s));
    }

    // An empty selection means "show me no rows". Dropping the constraint
    // instead - which is what returning null did - showed the entire table,
    // the exact opposite of what was asked for.
    await flush();
    await waitFor(() => {
      expect(lastParams.status).toBe('');
    });
  });
});

describe('group filter', () => {
  test('only offers config types the server actually reports', async () => {
    await renderQueue();

    // "preprocess" was hardcoded into both the checkbox list and the initial
    // state, but no such config_type exists. Unticking the only real option
    // therefore sent config_type=preprocess and matched zero rows - the
    // reported empty list.
    const labels = boxesIn('Group').map((c) => c.closest('label').textContent.trim());
    expect(labels).toEqual(['science']);
  });

  test('unticking the only group does not ask for a config type that cannot exist', async () => {
    const user = await renderQueue();
    await user.click(boxIn('Group', 'science'));

    await flush();
    await waitFor(() => {
      expect(lastParams.config_type).not.toBe('preprocess');
    });
  });
});

describe('run filter', () => {
  test('offers the input types the server reports, ticked', async () => {
    await renderQueue();
    for (const label of Object.keys(BY_INPUT_TYPE)) {
      expect(boxIn('Run', label)).toBeChecked();
    }
  });

  test('unticking one run sends the rest', async () => {
    const user = await renderQueue();
    await user.click(boxIn('Run', 'Daily'));

    await flush();
    await waitFor(() => {
      const sent = String(lastParams.input_type || '').split(',').sort();
      expect(sent).toEqual(['reprocess', 'too', 'user-input']);
    });
  });
});

describe('paging', () => {
  test('changing a filter never requests a page beyond the new result set', async () => {
    const user = await renderQueue();

    await user.click(screen.getByRole('button', { name: /last page/i }));
    await waitFor(() => expect(lastParams.offset).toBeGreaterThan(0));

    await user.click(boxIn('Status', 'Failed'));

    // Every request that lands after a filter change must start at the top.
    // Keeping the old offset asked for row 50,000 of a set that no longer had
    // one, and the reply was an empty page.
    await waitFor(() => expect(lastParams.offset).toBe(0));
    expect(axios.get.mock.calls.every(([, o]) => (o.params.offset || 0) === 0
      || o.params.status === undefined
      || o.params.offset < 50237)).toBe(true);
  });
});
