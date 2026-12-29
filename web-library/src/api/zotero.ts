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
  return (await fetchChildrenWithVersion(type, id, itemKey)).items;
}

// All children (the API returns at most 100 per request, 25 by default), with
// the library version they were read at.
export async function fetchChildrenWithVersion(
  type: 'user' | 'group',
  id: number,
  itemKey: string,
): Promise<{ items: ZoteroItem[]; version: number }> {
  const prefix = type === 'user' ? `/users/${id}` : `/groups/${id}`;
  const items: ZoteroItem[] = [];
  let version = 0;
  for (;;) {
    const res = await authFetch(
      `${prefix}/items/${itemKey}/children?format=json&limit=100&start=${items.length}`,
    );
    if (!res.ok) throw new Error(`API error: ${res.status}`);
    // The oldest version read, so that a write based on it is refused if
    // anything changed between two pages
    version = version || Number(res.headers.get('Last-Modified-Version'));
    const page: ZoteroItem[] = await res.json();
    items.push(...page);
    if (!page.length || items.length >= Number(res.headers.get('Total-Results'))) break;
  }
  return { items, version };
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

// Whether the signed-in user may replace files and edit items in a library.
// The server checks again on every write; this only decides what to offer.
export async function canEditFiles(type: 'user' | 'group', id: number): Promise<boolean> {
  const userID = getStoredUser()?.userID;
  if (!isSignedIn() || !userID) return false;
  if (type === 'user') return id === userID;
  const res = await authFetch(`/groups/${id}?format=json`);
  if (!res.ok) return false;
  const { data } = await res.json();
  if (data.fileEditing === 'none') return false;
  if (data.owner === userID || (data.admins || []).includes(userID)) return true;
  return (
    (data.members || []).includes(userID) &&
    data.fileEditing === 'members' &&
    data.libraryEditing === 'members'
  );
}

async function writeError(res: Response, fallback: string): Promise<Error> {
  if (res.status === 403) return new Error("You don't have permission to change this library.");
  if (res.status === 412) return new Error('It was changed by someone else in the meantime. Close the PDF and open it again.');
  if (res.status === 413) return new Error('Not enough file storage left for the new file.');
  return new Error(`${fallback} (error ${res.status}).`);
}

// Replaces an attachment's stored file, the way the Zotero client uploads one:
// get an upload authorization, send the file to the object store, register it.
// `oldHash` makes the server refuse if the file was changed meanwhile.
export async function replaceAttachmentFile(
  type: 'user' | 'group',
  id: number,
  item: ZoteroItem,
  data: Uint8Array,
  hash: string,
  oldHash: string,
): Promise<void> {
  const prefix = type === 'user' ? `/users/${id}` : `/groups/${id}`;
  const post = (params: Record<string, string>) =>
    fetch(`${prefix}/items/${item.key}/file`, {
      method: 'POST',
      headers: { ...authHeaders(), 'If-Match': oldHash },
      body: new URLSearchParams(params),
    });

  const auth = await post({
    md5: hash,
    filename: item.data.filename,
    filesize: String(data.length),
    mtime: String(Date.now()),
    contentType: item.data.contentType,
    params: '1',
  });
  if (!auth.ok) throw await writeError(auth, "Couldn't save the new file");
  const upload = await auth.json();
  if (upload.exists) return;

  const form = new FormData();
  for (const [name, value] of Object.entries(upload.params)) form.append(name, String(value));
  form.append('file', new Blob([data as Uint8Array<ArrayBuffer>]));
  // no-cors: the bucket's CORS rule only covers reading. The response can't be
  // read this way, but registering the upload fails if the file didn't arrive.
  try {
    await fetch(upload.url, { method: 'POST', mode: 'no-cors', body: form });
  } catch {
    throw new Error("Couldn't reach the file storage. Nothing was changed.");
  }
  const registered = await post({ upload: upload.uploadKey });
  if (!registered.ok) throw await writeError(registered, "The file storage didn't accept the new file");
}

const MAX_WRITE_ITEMS = 50;

// Partial updates ({ key, version, ...fields }). Returns the keys that are now
// up to date; the others were changed by someone else or refused.
export async function updateItems(
  type: 'user' | 'group',
  id: number,
  updates: Record<string, unknown>[],
): Promise<string[]> {
  const prefix = type === 'user' ? `/users/${id}` : `/groups/${id}`;
  const done: string[] = [];
  for (let i = 0; i < updates.length; i += MAX_WRITE_ITEMS) {
    const batch = updates.slice(i, i + MAX_WRITE_ITEMS);
    const res = await fetch(`${prefix}/items`, {
      method: 'POST',
      headers: { ...authHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify(batch),
    });
    if (!res.ok) throw await writeError(res, "Couldn't update the annotations");
    const { success, unchanged } = await res.json();
    done.push(...Object.values<string>(success || {}), ...Object.values<string>(unchanged || {}));
  }
  return done;
}

export async function deleteItems(
  type: 'user' | 'group',
  id: number,
  keys: string[],
  libraryVersion: number,
): Promise<void> {
  const prefix = type === 'user' ? `/users/${id}` : `/groups/${id}`;
  let version = String(libraryVersion);
  for (let i = 0; i < keys.length; i += MAX_WRITE_ITEMS) {
    const res = await fetch(`${prefix}/items?itemKey=${keys.slice(i, i + MAX_WRITE_ITEMS).join(',')}`, {
      method: 'DELETE',
      headers: { ...authHeaders(), 'If-Unmodified-Since-Version': version },
    });
    if (!res.ok) throw await writeError(res, "Couldn't delete the annotations");
    version = res.headers.get('Last-Modified-Version') || version;
  }
}
