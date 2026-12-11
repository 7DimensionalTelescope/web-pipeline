/**
 * Queue tab by role: the list is public, Stash, Remove and Rerun are for an
 * operator and go to the server once confirmed (no password prompt); a 401 ends
 * the session (the login form opens) and a 403 says the role is short.
 */

import React from 'react';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axios from 'axios';
import Queue from './Queue';
import { ROLE_REFUSED } from '../session';
import { signedIn, withSession } from '../testSession';

// axios v1 ships ESM, which the CRA jest transform will not parse.
jest.mock('axios', () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn() },
}));

const ROW = {
  index: 1089833,
  status: 'Failed',
  config: '/lyman/data2/processed/2025-03-23/T00138/white/T00138_white_2025-03-23.yml',
  config_type: 'science',
  input_type: 'Daily',
};

const QUEUE = {
  data: {
    success: true, data: [ROW], count: 1, total: 1, total_all: 1,
    limit: 100, offset: 0, has_more: false,
    counts: { Failed: 1 }, counts_all: { Failed: 1 },
    counts_by_input_type: {}, counts_all_by_input_type: {},
    counts_by_config_type: {}, counts_all_by_config_type: {},
  },
};

async function renderQueue(session) {
  render(session ? withSession(session, <Queue />) : <Queue />);
  await screen.findByTitle('Image');
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 60));
  });
}

beforeEach(() => {
  axios.get.mockResolvedValue(QUEUE);
  jest.spyOn(window, 'alert').mockImplementation(() => {});
  jest.spyOn(window, 'confirm').mockImplementation(() => true);
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => jest.restoreAllMocks());

const ACTIONS = ['Stash', 'Remove', 'Rerun'];

test.each([['anonymous', null], ['member', signedIn('member')]])(
  '%s: the list is shown without Stash, Remove and Rerun', async (_, session) => {
    await renderQueue(session);
    expect(screen.getByTitle('Config')).toBeInTheDocument();
    for (const title of ACTIONS) expect(screen.queryByTitle(title)).toBeNull();
  });

const CONFIRMS = [
  ['Stash', '/stash-task', `Are you sure you want to stash ${ROW.config}?`],
  ['Remove', '/remove-task', `Are you sure you want to remove ${ROW.config} from the queue?`],
  ['Rerun', '/rerun-task', `Are you sure you want to rerun ${ROW.config}?`],
];

test.each(CONFIRMS)(
  'operator: %s, once confirmed, posts with no password prompt', async (title, path, question) => {
    axios.post.mockResolvedValue({ data: { success: true } });
    await renderQueue(signedIn('operator'));
    userEvent.click(screen.getByTitle(title));
    await waitFor(() => expect(axios.post).toHaveBeenCalledTimes(1));
    expect(window.confirm).toHaveBeenCalledWith(question);
    expect(axios.post.mock.calls[0][0]).toBe(`/pipeline/api${path}?index=${ROW.index}`);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

test.each(CONFIRMS)(
  'operator: %s cancelled at the confirmation sends nothing', async (title, _, question) => {
    window.confirm.mockImplementation(() => false);
    await renderQueue(signedIn('operator'));
    userEvent.click(screen.getByTitle(title));
    expect(window.confirm).toHaveBeenCalledWith(question);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
    });
    expect(axios.post).not.toHaveBeenCalled();
  });

test('a 401 on an action ends the session', async () => {
  axios.post.mockRejectedValue({ response: { status: 401, data: {} } });
  const session = signedIn('operator');
  await renderQueue(session);
  userEvent.click(screen.getByTitle('Rerun'));
  await waitFor(() => expect(session.sessionEnded).toHaveBeenCalledTimes(1));
  expect(window.alert).not.toHaveBeenCalled();
});

test('a 403 on an action says the role does not allow it and reads the session again', async () => {
  axios.post.mockRejectedValue({ response: { status: 403, data: {} } });
  const session = signedIn('operator');
  await renderQueue(session);
  userEvent.click(screen.getByTitle('Remove'));
  await waitFor(() => expect(window.alert).toHaveBeenCalledWith(ROLE_REFUSED));
  expect(session.refresh).toHaveBeenCalledTimes(1);
});
