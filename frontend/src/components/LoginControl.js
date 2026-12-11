import React from 'react';
import { useSession } from '../session';

/** "Log in", or the account, its role and "Log out". */
function LoginControl() {
  const { authenticated, user, role, openLogin, logout } = useSession();

  if (!authenticated) {
    return (
      <div className="login-control">
        <button type="button" className="login-btn" onClick={openLogin}>Log in</button>
      </div>
    );
  }
  return (
    <div className="login-control">
      <span className="login-account">{user} ({role})</span>
      <button type="button" className="login-btn" onClick={logout}>Log out</button>
    </div>
  );
}

export default LoginControl;
