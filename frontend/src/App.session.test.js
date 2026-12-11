/**
 * The session in the page: /api/session read at start and after login and
 * logout, the header's login control and form, the Stale tab by role, and the
 * login form opening when an action finds the session ended, over the open tab.
 */

import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import axios from 'axios';
import App from './App';
import { LOGOUT_FAILED, SESSION_ENDED, SessionProvider, useSession } from './session';

// axios v1 ships ESM, which the CRA jest transform will not parse.
jest.mock('axios', () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn() },
}));

const tab = (name) => ({ __esModule: true, default: () => <div>{name} content</div> });
jest.mock('./components/Dashboard', () => tab('Dashboard'));
jest.mock('./components/Overview', () => tab('Overview'));
jest.mock('./components/Queue', () => tab('Queue'));
jest.mock('./components/PipelineTable', () => tab('Pipeline'));
jest.mock('./components/QA', () => tab('QA'));
// Stale keeps a count of clicks, to show whether the tab and its state survive an ended session.
jest.mock('./components/Stale', () => ({
  __esModule: true,
  default: function MockStale() {
    const [clicks, setClicks] = require('react').useState(0);
    return <button type="button" onClick={() => setClicks(clicks + 1)}>Stale content {clicks}</button>;
  },
}));

const ANONYMOUS = { authenticated: false, user: null, role: null };
const MEMBER = { authenticated: true, user: 'test-member', role: 'member' };
const OPERATOR = { authenticated: true, user: 'test-operator', role: 'operator' };

let current;
const sessionReads = () => axios.get.mock.calls.filter(([url]) => url === '/pipeline/api/session').length;

beforeEach(() => {
  current = ANONYMOUS;
  axios.get.mockImplementation((url) => (url === '/pipeline/api/session'
    ? Promise.resolve({ data: current })
    : Promise.reject(new Error(`unexpected GET ${url}`))));
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => jest.restoreAllMocks());

async function renderApp() {
  render(<SessionProvider><App /></SessionProvider>);
  await waitFor(() => expect(sessionReads()).toBe(1));
  await act(async () => {});
}

const tabNames = () => Array.from(document.querySelectorAll('.tab-button')).map((b) => b.textContent);

test('anonymous: the four public tabs and "Log in", and no other call than the session', async () => {
  await renderApp();
  expect(tabNames()).toEqual(['Overview', 'Queue', 'Pipeline', 'QA']);
  expect(screen.getByRole('button', { name: 'Log in' })).toBeInTheDocument();
  expect(await screen.findByText('Overview content')).toBeInTheDocument();
  expect(axios.get.mock.calls.map(([url]) => url)).toEqual(['/pipeline/api/session']);
  expect(console.error).not.toHaveBeenCalled();
});

test.each([['member', MEMBER], ['operator', OPERATOR]])('%s: the Stale tab, the account and its role, and "Log out"', async (_, session) => {
  current = session;
  await renderApp();
  expect(await screen.findByText(`${session.user} (${session.role})`)).toBeInTheDocument();
  expect(tabNames()).toEqual(['Overview', 'Queue', 'Pipeline', 'QA', 'Stale']);
  expect(screen.getByRole('button', { name: 'Log out' })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Stale' }));
  expect(await screen.findByText('Stale content 0')).toBeInTheDocument();
});

async function logIn(answer) {
  axios.post.mockImplementation(answer);
  fireEvent.click(screen.getByRole('button', { name: 'Log in' }));
  const dialog = await screen.findByRole('dialog');
  fireEvent.change(within(dialog).getByLabelText(/user name/i), { target: { value: 'test-member' } });
  fireEvent.change(within(dialog).getByLabelText(/password/i), { target: { value: 'not-a-real-pw' } });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Log in' }));
  return dialog;
}

test('logging in posts the name and password, then reads the session again', async () => {
  await renderApp();
  await logIn(() => {
    current = MEMBER;
    return Promise.resolve({ data: { success: true, user: 'test-member', role: 'member' } });
  });
  expect(await screen.findByText('test-member (member)')).toBeInTheDocument();
  expect(axios.post).toHaveBeenCalledWith('/pipeline/api/validate-password',
    { username: 'test-member', password: 'not-a-real-pw' }, { withCredentials: true });
  expect(sessionReads()).toBe(2);
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(tabNames()).toContain('Stale');
});

test('a refused login shows the server sentence and keeps the form open', async () => {
  await renderApp();
  const dialog = await logIn(() => Promise.reject({
    response: { status: 401, data: { success: false, error: 'Wrong user name or password.' } },
  }));
  expect(await within(dialog).findByText('Wrong user name or password.')).toBeInTheDocument();
  expect(screen.getByRole('dialog')).toBeInTheDocument();
  expect(sessionReads()).toBe(1);
});

test('a server without accounts answers 503, and its sentence is shown', async () => {
  await renderApp();
  const sentence = 'No accounts are set up on this server; create one with backend/manage_users.py.';
  const dialog = await logIn(() => Promise.reject({ response: { status: 503, data: { error: sentence } } }));
  expect(await within(dialog).findByText(sentence)).toBeInTheDocument();
});

test('logging out posts /logout and reads the session again', async () => {
  current = OPERATOR;
  await renderApp();
  axios.post.mockImplementation(() => {
    current = ANONYMOUS;
    return Promise.resolve({ data: { success: true } });
  });
  fireEvent.click(screen.getByRole('button', { name: 'Log out' }));
  expect(await screen.findByRole('button', { name: 'Log in' })).toBeInTheDocument();
  expect(axios.post).toHaveBeenCalledWith('/pipeline/api/logout', null, { withCredentials: true });
  expect(sessionReads()).toBe(2);
  expect(tabNames()).toEqual(['Overview', 'Queue', 'Pipeline', 'QA']);
});

function EndSession() {
  const { sessionEnded, refresh } = useSession();
  return (
    <>
      <button type="button" onClick={sessionEnded}>end</button>
      <button type="button" onClick={refresh}>reread</button>
    </>
  );
}

async function openStaleAndEndSession() {
  current = OPERATOR;
  render(<SessionProvider><App /><EndSession /></SessionProvider>);
  await screen.findByText('test-operator (operator)');
  fireEvent.click(screen.getByRole('button', { name: 'Stale' }));
  fireEvent.click(await screen.findByText('Stale content 0'));
  fireEvent.click(screen.getByText('Stale content 1'));
  fireEvent.click(screen.getByRole('button', { name: 'end' }));
  return screen.findByRole('dialog');
}

test('an ended session opens the login form with a sentence that says so, over the open tab and its state', async () => {
  const dialog = await openStaleAndEndSession();
  expect(within(dialog).getByText(SESSION_ENDED)).toBeInTheDocument();
  expect(screen.getByText('Stale content 2')).toBeInTheDocument();
});

test('logging in again after an ended session returns to the same tab with its state', async () => {
  const dialog = await openStaleAndEndSession();
  axios.post.mockResolvedValue({ data: { success: true, user: 'test-operator', role: 'operator' } });
  fireEvent.change(within(dialog).getByLabelText(/user name/i), { target: { value: 'test-operator' } });
  fireEvent.change(within(dialog).getByLabelText(/password/i), { target: { value: 'not-a-real-pw' } });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Log in' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(screen.getByText('Stale content 2')).toBeInTheDocument();
  expect(screen.getByText('test-operator (operator)')).toBeInTheDocument();
});

test('cancelling the form after an ended session reads the session, and anonymous falls back to Overview', async () => {
  const dialog = await openStaleAndEndSession();
  current = ANONYMOUS;
  fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
  expect(await screen.findByRole('button', { name: 'Log in' })).toBeInTheDocument();
  expect(tabNames()).toEqual(['Overview', 'Queue', 'Pipeline', 'QA']);
  expect(await screen.findByText('Overview content')).toBeInTheDocument();
});

test('reading the session again makes the role and the tabs follow the server', async () => {
  current = OPERATOR;
  render(<SessionProvider><App /><EndSession /></SessionProvider>);
  await screen.findByText('test-operator (operator)');
  current = { ...OPERATOR, role: 'member' };
  fireEvent.click(screen.getByRole('button', { name: 'reread' }));
  expect(await screen.findByText('test-operator (member)')).toBeInTheDocument();
});

test('a failed logout says so and keeps the account shown', async () => {
  current = OPERATOR;
  await renderApp();
  jest.spyOn(window, 'alert').mockImplementation(() => {});
  axios.post.mockRejectedValue(new Error('Network Error'));
  fireEvent.click(await screen.findByRole('button', { name: 'Log out' }));
  await waitFor(() => expect(window.alert).toHaveBeenCalledWith(LOGOUT_FAILED));
  expect(await screen.findByText('test-operator (operator)')).toBeInTheDocument();
  expect(sessionReads()).toBe(2);
});
