import { useState } from 'react';
import type { AdminUser } from '../types/zotero';
import SearchBar from './SearchBar';

interface Props {
  users: AdminUser[];
  onLogout: () => void;
}

export default function AdminUserPicker({ users, onLogout }: Props) {
  const [filter, setFilter] = useState('');
  const needle = filter.trim().toLowerCase();
  const shown = users.filter((u) =>
    `${u.username} ${u.email ?? ''}`.toLowerCase().includes(needle),
  );

  return (
    <div className="library-view">
      <SearchBar onLogout={onLogout} adminMode />
      <div className="admin-picker">
        <h2>User libraries</h2>
        <p>
          You’re signed in as admin. Choose a user to view their library (read-only), or{' '}
          <a href="/library/?login=1">sign in with a user account</a>.
        </p>
        <input
          type="text"
          placeholder="Filter by username or email"
          aria-label="Filter users"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          autoFocus
        />
        <ul>
          {shown.map((u) => (
            <li key={u.userID}>
              <a href={`/library/?user=${u.userID}`}>
                <strong>{u.username}</strong>
                <span>{u.email}</span>
              </a>
            </li>
          ))}
        </ul>
        {shown.length === 0 && <p>No matching users.</p>}
      </div>
    </div>
  );
}
