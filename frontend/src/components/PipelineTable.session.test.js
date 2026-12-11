/**
 * The Pipeline tab by role: comments are public to read, the comment form is
 * for a member or an operator, Rerun is for an operator; a 401 on posting
 * ends the session (the login form opens) and a 403 says the role is short.
 */

import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axios from 'axios';
import PipelineTable from './PipelineTable';
import { ROLE_REFUSED } from '../session';
import { signedIn, withSession } from '../testSession';

// axios v1 ships ESM, which the CRA jest transform will not parse.
jest.mock('axios', () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn() },
}));

const MASTER_ROW = {
  unit: '7DT01',
  nightdate: '2025-01-01',
  config_file: '/data/2025-01-01/7DT01/c.yml',
  comments_file: '/data/2025-01-01/7DT01/c.txt',
  comments: 1,
};

const COMMENT = { author: 'test-member', datetime: '2025-01-01T00:00:00Z', text: 'flat looks odd' };

beforeEach(() => {
  axios.get.mockImplementation((url) => {
    if (url.includes('/masterframe-status')) return Promise.resolve({ data: [MASTER_ROW] });
    if (url.includes('/comments')) return Promise.resolve({ data: { comments: [COMMENT] } });
    return Promise.resolve({ data: [] });
  });
  jest.spyOn(window, 'alert').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => jest.restoreAllMocks());

async function openComments(session) {
  render(session ? withSession(session, <PipelineTable initialDate="2025-01-01" />)
    : <PipelineTable initialDate="2025-01-01" />);
  const [button] = await screen.findAllByTitle('Comments');
  userEvent.click(button);
  await screen.findByText('flat looks odd');
}

test('anonymous: comments are readable, with no form and no Rerun', async () => {
  await openComments(null);
  expect(screen.queryByPlaceholderText('Add a comment...')).toBeNull();
  expect(screen.queryByText('Post Comment')).toBeNull();
  expect(screen.queryByTitle('Rerun')).toBeNull();
});

test('member: the form posts the text only, and there is no Rerun', async () => {
  axios.post.mockResolvedValue({ data: { success: true } });
  await openComments(signedIn('member'));
  expect(screen.queryByPlaceholderText('Your name')).toBeNull();
  expect(screen.queryByTitle('Rerun')).toBeNull();
  userEvent.type(screen.getByPlaceholderText('Add a comment...'), 'x');
  userEvent.click(screen.getByText('Post Comment'));
  await waitFor(() => expect(axios.post).toHaveBeenCalledTimes(1));
  expect(axios.post.mock.calls[0][1]).toEqual({ comment: 'x' });
});

test('operator: Rerun is shown', async () => {
  await openComments(signedIn('operator'));
  expect(screen.getAllByTitle('Rerun').length).toBeGreaterThan(0);
});

test('a 401 on posting ends the session', async () => {
  axios.post.mockRejectedValue({ response: { status: 401, data: {} } });
  const session = signedIn('member');
  await openComments(session);
  userEvent.type(screen.getByPlaceholderText('Add a comment...'), 'x');
  userEvent.click(screen.getByText('Post Comment'));
  await waitFor(() => expect(session.sessionEnded).toHaveBeenCalledTimes(1));
  expect(window.alert).not.toHaveBeenCalled();
});

test('a 403 on posting says the role does not allow it and reads the session again', async () => {
  axios.post.mockRejectedValue({ response: { status: 403, data: {} } });
  const session = signedIn('member');
  await openComments(session);
  userEvent.type(screen.getByPlaceholderText('Add a comment...'), 'x');
  userEvent.click(screen.getByText('Post Comment'));
  await waitFor(() => expect(window.alert).toHaveBeenCalledWith(ROLE_REFUSED));
  expect(session.refresh).toHaveBeenCalledTimes(1);
});
