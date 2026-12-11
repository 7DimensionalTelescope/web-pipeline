// Test helper: a session context value for one role, with spies for its actions.
import React from 'react';
import SessionContext, { sessionState } from './session';

export const signedIn = (role) => ({
  ...sessionState({ authenticated: true, user: `test-${role}`, role }),
  openLogin: jest.fn(),
  logout: jest.fn(),
  sessionEnded: jest.fn(),
  refresh: jest.fn(),
});

export const withSession = (session, ui) => (
  <SessionContext.Provider value={session}>{ui}</SessionContext.Provider>
);
