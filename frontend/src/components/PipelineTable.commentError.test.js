/**
 * A comment the server refuses (400 "Comment too long", 413 body cap) must
 * reach the user; it used to go to console.error only.
 */

import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axios from 'axios';
import PipelineTable from './PipelineTable';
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
};

beforeEach(() => {
  axios.get.mockImplementation((url) => {
    if (url.includes('/masterframe-status')) return Promise.resolve({ data: [MASTER_ROW] });
    if (url.includes('/comments')) return Promise.resolve({ data: { comments: [] } });
    return Promise.resolve({ data: [] });
  });
  jest.spyOn(window, 'alert').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => jest.restoreAllMocks());

async function postComment() {
  render(withSession(signedIn('member'), <PipelineTable initialDate="2025-01-01" />));
  const [button] = await screen.findAllByTitle('Comments');
  userEvent.click(button);
  userEvent.type(await screen.findByPlaceholderText('Add a comment...'), 'x');
  userEvent.click(screen.getByText('Post Comment'));
}

test('a refused comment shows the server message', async () => {
  axios.post.mockRejectedValue({ response: { status: 400, data: { error: 'Comment too long' } } });
  await postComment();
  await waitFor(() => expect(window.alert).toHaveBeenCalledWith('Comment too long'));
});

test('a refusal without a JSON body still shows a message', async () => {
  axios.post.mockRejectedValue({ response: { status: 413, data: '<html>' } });
  await postComment();
  await waitFor(() => expect(window.alert).toHaveBeenCalledWith('Could not add the comment'));
});
