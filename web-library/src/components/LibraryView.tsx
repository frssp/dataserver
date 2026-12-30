import { useState, useEffect, useCallback } from 'react';
import type { ZoteroItem, ZoteroCollection, ZoteroTag, UserInfo, LibraryContext } from '../types/zotero';
import { fetchCollections, fetchItems, fetchTags } from '../api/zotero';
import SearchBar from './SearchBar';
import CollectionTree from './CollectionTree';
import ItemsTable from './ItemsTable';
import ItemDetail from './ItemDetail';
import TagFilter from './TagFilter';
import PdfViewer from './PdfViewer';

interface Props {
  userInfo?: UserInfo;
  onLogout?: () => void;
  publicGroup?: { id: number; name: string };
  // An admin is viewing userInfo's library read-only
  adminView?: boolean;
}

const PAGE_SIZE_OPTIONS = [50, 100, 200];
const DEFAULT_PAGE_SIZE = 50;

// The API returns parent and child items in one flat list, so the item list has
// to filter the children out itself. Attachments and notes hang off regular
// items; annotations hang off attachments (see Zotero_Item::save() — an
// annotation's parent must be a PDF/EPUB/HTML attachment). Without `annotation`
// here, highlights leak into the list as top-level rows titled "(Untitled)",
// since annotation items have no `title` field.
//
// Leading `-` negates the whole ` || ` list server-side, i.e.
// `itemTypeID NOT IN (...)`. The spaces around `||` are required — the server
// splits on /\s+\|\|\s+/ and rejects the value as an invalid itemType without
// them.
const ITEM_TYPE_FILTER = '-attachment || note || annotation';

export default function LibraryView({ userInfo, onLogout, publicGroup, adminView }: Props) {
  const publicMode = !!publicGroup;
  const userLibraryName = adminView ? `${userInfo!.username}’s Library` : 'My Library';
  // "?view=groups" (from the Group Library nav item) starts focused on the
  // user's first group library instead of My Library.
  const wantGroups =
    !publicMode && new URLSearchParams(window.location.search).get('view') === 'groups';
  const firstGroup = userInfo?.groups?.[0];
  const [library, setLibrary] = useState<LibraryContext>(
    publicGroup
      ? { type: 'group', id: publicGroup.id, name: publicGroup.name }
      : wantGroups && firstGroup
        ? { type: 'group', id: firstGroup.groupID, name: firstGroup.name }
        : { type: 'user', id: userInfo!.userID, name: userLibraryName },
  );

  const [collections, setCollections] = useState<ZoteroCollection[]>([]);
  const [items, setItems] = useState<ZoteroItem[]>([]);
  const [totalResults, setTotalResults] = useState(0);
  const [libraryItemCount, setLibraryItemCount] = useState<number | null>(null);
  const [tags, setTags] = useState<ZoteroTag[]>([]);
  const [selectedCollection, setSelectedCollection] = useState<string | null>(null);
  const [selectedItemKey, setSelectedItemKey] = useState<string | null>(null);
  // Child rows (attachments, notes) aren't in `items`, so the selected object
  // is kept as well; it only counts while its key is still the selected one.
  const [selectedChild, setSelectedChild] = useState<ZoteroItem | null>(null);
  const [selectedTags, setSelectedTags] = useState<string[]>([]);
  const [pdfView, setPdfView] = useState<{ attachment: ZoteroItem; annotationKey?: string } | null>(null);
  const openPdf = useCallback(
    (attachment: ZoteroItem, annotationKey?: string) => setPdfView({ attachment, annotationKey }),
    [],
  );
  // Bumped when the PDF viewer changed a file, to reload the item pane
  const [revision, setRevision] = useState(0);
  const [searchQuery, setSearchQuery] = useState('');
  const [sortField, setSortField] = useState('title');
  const [sortDirection, setSortDirection] = useState<'asc' | 'desc'>('asc');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<number>(() => {
    const saved = parseInt(localStorage.getItem('zotero_page_size') || '', 10);
    return PAGE_SIZE_OPTIONS.includes(saved) ? saved : DEFAULT_PAGE_SIZE;
  });
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    localStorage.setItem('zotero_page_size', String(pageSize));
  }, [pageSize]);

  // Total item count for the user's own library, shown next to "My Library"
  // in the sidebar (same itemType filter as the items view, so it matches).
  useEffect(() => {
    if (!userInfo) return;
    fetchItems('user', userInfo.userID, { limit: '1', itemType: ITEM_TYPE_FILTER })
      .then((r) => setLibraryItemCount(r.totalResults))
      .catch(() => setLibraryItemCount(null));
  }, [userInfo?.userID]);
  const [accessDenied, setAccessDenied] = useState(false);

  // Load collections and tags when library changes
  useEffect(() => {
    setCollections([]);
    setTags([]);
    setSelectedCollection(null);
    setSelectedItemKey(null);
    setSelectedTags([]);
    setPage(1);

    fetchCollections(library.type, library.id)
      .then((cols) => setCollections(cols.filter((c) => !c.data.deleted)))
      .catch(console.error);

    fetchTags(library.type, library.id)
      .then(setTags)
      .catch(console.error);
  }, [library.type, library.id]);

  // Load items when filters change
  const loadItems = useCallback(async () => {
    setLoading(true);
    try {
      const params: Record<string, string> = {
        limit: String(pageSize),
        start: String((page - 1) * pageSize),
        // The API has no 'year' sort; dates sort year-first, so 'date' is equivalent.
        sort: sortField === 'year' ? 'date' : sortField,
        direction: sortDirection,
        itemType: ITEM_TYPE_FILTER,
      };
      if (searchQuery) {
        params.q = searchQuery;
        params.qmode = 'titleCreatorYear';
      }
      if (selectedTags.length > 0) {
        params.tag = selectedTags.join(' || ');
      }
      const result = await fetchItems(library.type, library.id, params, selectedCollection);
      setItems(result.items);
      setTotalResults(result.totalResults);
      // Keep the "My Library" count live while browsing the unfiltered root.
      if (library.type === 'user' && !selectedCollection && !searchQuery && selectedTags.length === 0) {
        setLibraryItemCount(result.totalResults);
      }
    } catch (err) {
      console.error('Failed to load items:', err);
      // A public viewer hitting a members-only group gets 403 — show a notice
      // instead of empty panels.
      if (publicMode && String(err).includes('403')) setAccessDenied(true);
      setItems([]);
      setTotalResults(0);
    } finally {
      setLoading(false);
    }
  }, [library.type, library.id, page, pageSize, sortField, sortDirection, selectedCollection, searchQuery, selectedTags]);

  useEffect(() => {
    loadItems();
  }, [loadItems]);

  const handleSort = (field: string) => {
    if (field === sortField) {
      setSortDirection((d) => (d === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortField(field);
      setSortDirection('asc');
    }
    setPage(1);
  };

  const handleSearch = (query: string) => {
    setSearchQuery(query);
    setPage(1);
    setSelectedItemKey(null);
  };

  const handleSelectCollection = (key: string | null) => {
    setSelectedCollection(key);
    setPage(1);
    setSelectedItemKey(null);
  };

  const handleToggleTag = (tag: string) => {
    setSelectedTags((prev) =>
      prev.includes(tag) ? prev.filter((t) => t !== tag) : [...prev, tag],
    );
    setPage(1);
  };

  const handleChangeLibrary = (lib: LibraryContext) => {
    setLibrary(lib);
  };

  const handlePageSize = (size: number) => {
    setPageSize(size);
    setPage(1);
  };

  const totalPages = Math.max(1, Math.ceil(totalResults / pageSize));
  const selectedItem =
    items.find((i) => i.key === selectedItemKey) ||
    (selectedChild && selectedChild.key === selectedItemKey ? selectedChild : null);

  const handleSelectItem = (item: ZoteroItem) => {
    setSelectedItemKey(item.key);
    setSelectedChild(item);
  };

  return (
    <div className="library-view">
      <SearchBar onSearch={handleSearch} username={userInfo?.username} onLogout={onLogout} publicMode={publicMode} adminMode={adminView} />
      {adminView && (
        <div className="admin-view-bar">
          <span>Viewing <strong>{userInfo!.username}</strong>’s library as admin (read-only)</span>
          <a href="/library/?admin=1">Switch user</a>
        </div>
      )}
      {accessDenied ? (
        <div className="access-denied">
          <h2>This group library is private</h2>
          <p>It’s restricted to members. If you’re a member, <a href="/library/">sign in</a> to view it.</p>
        </div>
      ) : (
      <div className="library-body">
        <div className="left-panel">
          <CollectionTree
            collections={collections}
            library={library}
            userInfo={userInfo}
            userLibraryName={userLibraryName}
            libraryItemCount={libraryItemCount}
            publicMode={publicMode}
            selectedCollection={selectedCollection}
            onSelectCollection={handleSelectCollection}
            onChangeLibrary={handleChangeLibrary}
          />
          <TagFilter
            tags={tags}
            selectedTags={selectedTags}
            onToggleTag={handleToggleTag}
          />
        </div>
        <div className="center-panel">
          <div className="library-breadcrumb">
            <span>{library.name}</span>
            {selectedCollection && (
              <>
                <span className="breadcrumb-sep">/</span>
                <span>
                  {collections.find((c) => c.key === selectedCollection)?.data.name || ''}
                </span>
              </>
            )}
            {searchQuery && <span className="breadcrumb-search">Search: "{searchQuery}"</span>}
          </div>
          <div className="items-toolbar">
            <span className="items-count">
              {totalResults.toLocaleString()} item{totalResults === 1 ? '' : 's'}
            </span>
            <div className="items-toolbar-right">
              {totalPages > 1 && (
                <div className="pagination toolbar-pag">
                  <button disabled={page <= 1} onClick={() => setPage(page - 1)}>‹ Prev</button>
                  <span className="page-info">{page} / {totalPages}</span>
                  <button disabled={page >= totalPages} onClick={() => setPage(page + 1)}>Next ›</button>
                </div>
              )}
              <label className="page-size">
                Per page
                <select value={pageSize} onChange={(e) => handlePageSize(Number(e.target.value))}>
                  {PAGE_SIZE_OPTIONS.map((n) => (
                    <option key={n} value={n}>{n}</option>
                  ))}
                </select>
              </label>
            </div>
          </div>
          <ItemsTable
            items={items}
            totalResults={totalResults}
            page={page}
            pageSize={pageSize}
            sortField={sortField}
            sortDirection={sortDirection}
            selectedItemKey={selectedItemKey}
            library={library}
            onSelectItem={handleSelectItem}
            onSort={handleSort}
            onPageChange={setPage}
            onOpenPdf={openPdf}
            loading={loading}
          />
        </div>
        <div className="right-panel">
          <ItemDetail key={revision} item={selectedItem} library={library} onOpenPdf={openPdf} />
        </div>
      </div>
      )}
      {pdfView && (
        <PdfViewer
          key={pdfView.attachment.key}
          library={library}
          attachment={pdfView.attachment}
          focusAnnotationKey={pdfView.annotationKey}
          onClose={() => setPdfView(null)}
          onChanged={() => setRevision((r) => r + 1)}
        />
      )}
    </div>
  );
}
