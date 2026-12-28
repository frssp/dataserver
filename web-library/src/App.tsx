import { useState, useEffect } from 'react';
import type { AdminUser, UserInfo } from './types/zotero';
import {
  AdminError, adminLogout, fetchAdminUsers, login, logout, startAdminView, verifySession,
} from './api/zotero';
import AdminUserPicker from './components/AdminUserPicker';
import LoginPage from './components/LoginPage';
import LibraryView from './components/LibraryView';

export default function App() {
  const params = new URLSearchParams(window.location.search);
  // Public group view: /library/?group=<id>&name=<name> — no login required.
  const groupParam = params.get('group');
  // Admin views, which need an admin panel session: ?user=<id> opens that
  // user's library, ?admin=1 lists the users.
  const viewUserID = parseInt(params.get('user') || '', 10) || null;
  const wantPicker = params.has('admin');
  const wantLogin = params.has('login');

  const [userInfo, setUserInfo] = useState<UserInfo | null>(null);
  const [adminUsers, setAdminUsers] = useState<AdminUser[] | null>(null);
  const [adminError, setAdminError] = useState<AdminError | null>(null);
  const [checking, setChecking] = useState(!groupParam);

  useEffect(() => {
    if (groupParam) return; // public group mode skips the session check
    const load = async () => {
      if (viewUserID) {
        setUserInfo(await startAdminView(viewUserID));
        return;
      }
      if (!wantPicker) {
        const info = await verifySession();
        setUserInfo(info);
        if (info || wantLogin) return;
      }
      // Nobody signed in as a user: an admin gets the list of users
      setAdminUsers(await fetchAdminUsers());
    };
    load()
      .catch((e) => {
        // Without an explicit admin URL this is just a signed-out visitor
        if (viewUserID || wantPicker) setAdminError(e);
      })
      .finally(() => setChecking(false));
  }, [groupParam, viewUserID, wantPicker, wantLogin]);

  if (groupParam) {
    const gid = parseInt(groupParam, 10);
    const gname = params.get('name') || `Group ${gid}`;
    return <LibraryView publicGroup={{ id: gid, name: gname }} />;
  }

  const handleLogin = async (username: string, password: string) => {
    const info = await login(username, password);
    setUserInfo(info);
  };

  const handleLogout = () => {
    logout();
    setUserInfo(null);
  };

  const handleAdminLogout = () => {
    adminLogout().finally(() => { window.location.href = '/'; });
  };

  if (checking) {
    return (
      <div className="app-loading">
        <div className="spinner" />
        <p>Loading...</p>
      </div>
    );
  }

  if (adminError) {
    const signedOut = adminError.status === 401;
    return (
      <div className="access-denied">
        <h2>{signedOut ? 'Admin sign-in required' : 'Can’t open this library'}</h2>
        <p>
          {signedOut ? 'To view user libraries, sign in to the ' : `${adminError.message} Go to the `}
          <a href="/admin.php">admin panel</a>.
        </p>
      </div>
    );
  }

  if (adminUsers) {
    return <AdminUserPicker users={adminUsers} onLogout={handleAdminLogout} />;
  }

  if (!userInfo) {
    return <LoginPage onLogin={handleLogin} />;
  }

  return (
    <LibraryView
      userInfo={userInfo}
      onLogout={viewUserID ? handleAdminLogout : handleLogout}
      adminView={!!viewUserID}
    />
  );
}
