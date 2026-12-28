import type { ZoteroItem, ZoteroCollection, ZoteroTag, UserInfo, AdminUser } from '../types/zotero';

const API_KEY_STORAGE = 'zotero_api_key';
const USER_INFO_STORAGE = 'zotero_user_info';

// Set while an admin is looking at a user's library. The token replaces the API
// key for this page only, so the browser's own sign-in is left alone.
let adminView: UserInfo | null = null;

function getApiKey(): string | null {
  if (adminView) return adminView.apiKey;
  return localStorage.getItem(API_KEY_STORAGE);
}

function getStoredUser(): UserInfo | null {
  const raw = localStorage.getItem(USER_INFO_STORAGE);
  return raw ? JSON.parse(raw) : null;
}

function storeAuth(userInfo: UserInfo) {
  localStorage.setItem(API_KEY_STORAGE, userInfo.apiKey);
  localStorage.setItem(USER_INFO_STORAGE, JSON.stringify(userInfo));
}

function clearAuth() {
  localStorage.removeItem(API_KEY_STORAGE);
  localStorage.removeItem(USER_INFO_STORAGE);
}

function authHeaders(): Record<string, string> {
  // No key → anonymous request. The server allows anonymous reads of public
  // group libraries (libraryReading='all'), which powers the public group view.
  const apiKey = getApiKey();
  return apiKey ? { 'Zotero-API-Key': apiKey } : {};
}

// GET with the current key. An admin view token expires when left idle, so it
// is renewed once before a 403 is taken as the answer.
async function authFetch(url: string): Promise<Response> {
  const res = await fetch(url, { headers: authHeaders() });
  if (res.status === 403 && adminView) {
    try {
      await startAdminView(adminView.userID);
    } catch {
      return res;
    }
    return fetch(url, { headers: authHeaders() });
  }
  return res;
}

export class AdminError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

async function adminFetch(action: string, params: Record<string, string> = {}, method = 'GET') {
  const res = await fetch(`/admin.php?${new URLSearchParams({ action, ...params })}`, {
    method,
    headers: { 'X-Requested-With': 'XMLHttpRequest' },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new AdminError(data.error || `Request failed: ${res.status}`, res.status);
  return data;
}

// All users, for the admin's user picker. Fails with a 401 AdminError unless
// this browser is signed in to the admin panel.
export function fetchAdminUsers(): Promise<AdminUser[]> {
  return adminFetch('user.list');
}

export async function startAdminView(userID: number): Promise<UserInfo> {
  adminView = (await adminFetch('user.view', { userID: String(userID) }, 'POST')) as UserInfo;
  return adminView;
}

export async function adminLogout(): Promise<void> {
  await adminFetch('logout', {}, 'POST');
}

async function apiFetch<T>(path: string, params: Record<string, string> = {}): Promise<T> {
  const query = new URLSearchParams({ ...params, format: 'json' });
  const res = await authFetch(`${path}?${query}`);

  if (res.status === 403 || res.status === 401) {
    if (!adminView) clearAuth();
    throw new Error('Authentication expired');
  }
  if (!res.ok) throw new Error(`API error: ${res.status}`);
  return res.json();
}

export async function login(username: string, password: string): Promise<UserInfo> {
  const res = await fetch('/library-auth.php', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });

  if (!res.ok) {
    const data = await res.json().catch(() => ({ error: 'Login failed' }));
    throw new Error(data.error || 'Login failed');
  }

  const { userID, username: name, apiKey } = await res.json();

  // Fetch groups to complete user info
  const meRes = await fetch('/library-auth.php?action=me', {
    headers: { 'Zotero-API-Key': apiKey },
  });
  const meData = meRes.ok ? await meRes.json() : { groups: [] };

  const userInfo: UserInfo = { userID, username: name, apiKey, groups: meData.groups || [] };
  storeAuth(userInfo);
  return userInfo;
}

export async function verifySession(): Promise<UserInfo | null> {
  const apiKey = getApiKey();
  const stored = getStoredUser();
  if (!apiKey || !stored) return null;

  try {
    const res = await fetch('/library-auth.php?action=me', {
      headers: { 'Zotero-API-Key': apiKey },
    });
    if (!res.ok) {
      clearAuth();
      return null;
    }
    const data = await res.json();
    const userInfo: UserInfo = {
      userID: data.userID,
      username: data.username,
      apiKey,
      groups: data.groups || [],
    };
    storeAuth(userInfo);
    return userInfo;
  } catch {
    clearAuth();
    return null;
  }
}

// Anonymous viewers of a public group can't have that library in their own
// Zotero app, so app links are only offered to signed-in users. The same goes
// for an admin viewing someone else's library.
export function isSignedIn(): boolean {
  return !adminView && !!getApiKey();
}

export function logout() {
  clearAuth();
}

export async function fetchCollections(
  type: 'user' | 'group',
  id: number,
): Promise<ZoteroCollection[]> {
  const prefix = type === 'user' ? `/users/${id}` : `/groups/${id}`;
  return apiFetch<ZoteroCollection[]>(`${prefix}/collections`);
}

export async function fetchItems(
  type: 'user' | 'group',
  id: number,
  params: Record<string, string> = {},
  collectionKey?: string | null,
): Promise<{ items: ZoteroItem[]; totalResults: number }> {
  const prefix = type === 'user' ? `/users/${id}` : `/groups/${id}`;
  const path = collectionKey
    ? `${prefix}/collections/${collectionKey}/items`
    : `${prefix}/items`;
  const query = new URLSearchParams({ format: 'json', ...params });
  const res = await authFetch(`${path}?${query}`);

  if (!res.ok) throw new Error(`API error: ${res.status}`);
  const items: ZoteroItem[] = await res.json();
  const totalResults = parseInt(res.headers.get('Total-Results') || '0', 10);
  return { items, totalResults };
}

export async function fetchTags(
  type: 'user' | 'group',
  id: number,
): Promise<ZoteroTag[]> {
  const prefix = type === 'user' ? `/users/${id}` : `/groups/${id}`;
  return apiFetch<ZoteroTag[]>(`${prefix}/tags`);
}

// Direct children of an item: notes and attachments for a regular item,
// annotations for a PDF/EPUB/HTML attachment. Grandchildren (an item's
// annotations) need a second call against the attachment.
//
// Deliberately not routed through apiFetch(): annotations are gated on the
// key's note permission, so a 403 here is a normal "you can't see these"
// answer rather than an expired session, and must not log the user out.
export async function fetchChildren(
  type: 'user' | 'group',
  id: number,
  itemKey: string,
): Promise<ZoteroItem[]> {
  const prefix = type === 'user' ? `/users/${id}` : `/groups/${id}`;
  const res = await authFetch(`${prefix}/items/${itemKey}/children?format=json`);
  if (!res.ok) throw new Error(`API error: ${res.status}`);
  return res.json();
}

export async function fetchItemByKey(
  type: 'user' | 'group',
  id: number,
  itemKey: string,
): Promise<ZoteroItem> {
  const prefix = type === 'user' ? `/users/${id}` : `/groups/${id}`;
  return apiFetch<ZoteroItem>(`${prefix}/items/${itemKey}`);
}

// Browser-openable URL for an attachment's stored file. /file answers with a
// 302 to a short-lived signed URL on the object store (another origin), so a
// fetch() with the key header can't read the body without CORS on the store.
// A plain link can, which means the key has to ride in the query string.
// Anonymous viewers of a public group get no key and rely on its permissions.
export function attachmentFileURL(type: 'user' | 'group', id: number, itemKey: string): string {
  const prefix = type === 'user' ? `/users/${id}` : `/groups/${id}`;
  const apiKey = getApiKey();
  return `${prefix}/items/${itemKey}/file${apiKey ? `?key=${encodeURIComponent(apiKey)}` : ''}`;
}

// Short-lived signed URL for an attachment's stored file, fetched with the key
// in a header (unlike attachmentFileURL). /file/view/url answers with the URL
// as plain text. Used by the in-app PDF viewer, which then downloads the file
// itself; that needs CORS on the bucket (admin/storage_cors).
export async function fetchFileViewURL(
  type: 'user' | 'group',
  id: number,
  itemKey: string,
): Promise<string> {
  const prefix = type === 'user' ? `/users/${id}` : `/groups/${id}`;
  const res = await authFetch(`${prefix}/items/${itemKey}/file/view/url`);
  if (res.status === 404) throw new Error('The file is not on the server.');
  if (res.status === 403) throw new Error("You don't have access to this file.");
  if (!res.ok) throw new Error(`Couldn't get the file (error ${res.status}).`);
  return (await res.text()).trim();
}
