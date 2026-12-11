import React, { Suspense, createContext, lazy, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import axios from 'axios';
import { baseurl } from './config';

// Its own chunk: the MUI dialog would otherwise add ~40 kB to every first page load.
const LoginForm = lazy(() => import('./components/LoginForm'));

const ANONYMOUS = { authenticated: false, user: null, role: null };

export const SESSION_ENDED = 'Your session has ended. Please log in again.';
export const ROLE_REFUSED = "Your account's role does not allow this action.";
export const LOGOUT_FAILED = 'Logging out failed. Please try again.';

/** Session fields plus what the role allows; the server enforces the same table. */
export function sessionState({ authenticated, user, role } = ANONYMOUS) {
  const signedIn = Boolean(authenticated);
  return {
    authenticated: signedIn,
    user: signedIn ? user : null,
    role: signedIn ? role : null,
    isMember: signedIn && (role === 'member' || role === 'operator'),
    isOperator: signedIn && role === 'operator',
  };
}

const noop = () => {};

const SessionContext = createContext({
  ...sessionState(ANONYMOUS),
  openLogin: noop,
  logout: noop,
  sessionEnded: noop,
  refresh: noop,
});

export const useSession = () => useContext(SessionContext);

/** Reads /api/session at start and after login and logout; holds the one login form. */
export function SessionProvider({ children }) {
  const [session, setSession] = useState(ANONYMOUS);
  const [login, setLogin] = useState(null); // null: closed; otherwise { notice }

  const refresh = useCallback(async () => {
    try {
      const response = await axios.get(`${baseurl}/session`, { withCredentials: true });
      setSession(response.data || ANONYMOUS);
    } catch (err) {
      console.error('Error reading the session:', err);
      setSession(ANONYMOUS);
    }
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const openLogin = useCallback(() => setLogin({ notice: null }), []);

  // The role stays until the form closes, so the open tab and its state survive a new login.
  const sessionEnded = useCallback(() => setLogin({ notice: SESSION_ENDED }), []);

  const logout = useCallback(async () => {
    try {
      await axios.post(`${baseurl}/logout`, null, { withCredentials: true });
    } catch (err) {
      console.error('Error logging out:', err);
      alert(LOGOUT_FAILED);
    }
    await refresh();
  }, [refresh]);

  const closeLogin = useCallback(() => {
    setLogin(null);
    refresh();
  }, [refresh]);

  const value = useMemo(() => ({
    ...sessionState(session),
    openLogin,
    logout,
    sessionEnded,
    refresh,
  }), [session, openLogin, logout, sessionEnded, refresh]);

  return (
    <SessionContext.Provider value={value}>
      {children}
      {login !== null && (
        <Suspense fallback={null}>
          <LoginForm
            open
            notice={login.notice}
            onLoggedIn={closeLogin}
            onCancel={closeLogin}
          />
        </Suspense>
      )}
    </SessionContext.Provider>
  );
}

export default SessionContext;
