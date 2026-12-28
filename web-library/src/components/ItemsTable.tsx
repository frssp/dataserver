import { useState, useRef, useEffect } from 'react';
import ItemTypeIcon from './ItemTypeIcon';
import { RichText } from '../utils/richText';
import Chevron from './Chevron';
import { attachmentFileURL, fetchChildren } from '../api/zotero';
import { attachmentIconType, fileLabel, hasStoredFile, notePreview } from '../utils/attachments';
import type { ZoteroItem, LibraryContext } from '../types/zotero';

interface Column {
  field: string;
  label: string;
  getValue: (item: ZoteroItem) => string;
  // The API rejects sorting by this field, so its header isn't clickable.
  unsortable?: boolean;
}

const ALL_COLUMNS: Column[] = [
  { field: 'creator', label: 'Creator', getValue: (item) => item.meta.creatorSummary || formatCreators(item) },
  { field: 'date', label: 'Date', getValue: (item) => item.meta.parsedDate || item.data.date || '' },
  { field: 'itemType', label: 'Item Type', getValue: (item) => item.data.itemType },
  { field: 'year', label: 'Year', getValue: (item) => (item.meta.parsedDate || item.data.date || '').substring(0, 4) },
  { field: 'publisher', label: 'Publisher', getValue: (item) => item.data.publisher || '' },
  { field: 'publicationTitle', label: 'Publication Title', getValue: (item) => item.data.publicationTitle || '' },
  { field: 'dateAdded', label: 'Date Added', getValue: (item) => item.data.dateAdded ? new Date(item.data.dateAdded).toLocaleDateString() : '' },
  { field: 'dateModified', label: 'Date Modified', getValue: (item) => item.data.dateModified ? new Date(item.data.dateModified).toLocaleDateString() : '' },
  { field: 'extra', label: 'Extra', getValue: (item) => item.data.extra || '' },
  { field: 'DOI', label: 'DOI', getValue: (item) => item.data.DOI || '', unsortable: true },
  { field: 'volume', label: 'Volume', getValue: (item) => item.data.volume || '', unsortable: true },
  { field: 'issue', label: 'Issue', getValue: (item) => item.data.issue || '', unsortable: true },
  { field: 'pages', label: 'Pages', getValue: (item) => item.data.pages || '', unsortable: true },
  { field: 'journalAbbreviation', label: 'Journal Abbr', getValue: (item) => item.data.journalAbbreviation || '' },
];

const DEFAULT_VISIBLE = ['creator', 'date', 'itemType'];

function formatCreators(item: ZoteroItem): string {
  const creators = item.data.creators;
  if (!creators || creators.length === 0) return '';
  if (creators.length === 1) return creators[0].lastName || creators[0].name || '';
  return `${creators[0].lastName || creators[0].name || ''} et al.`;
}

interface Props {
  items: ZoteroItem[];
  totalResults: number;
  page: number;
  pageSize: number;
  sortField: string;
  sortDirection: 'asc' | 'desc';
  selectedItemKey: string | null;
  library: LibraryContext;
  onSelectItem: (item: ZoteroItem) => void;
  onSort: (field: string) => void;
  onPageChange: (page: number) => void;
  onOpenPdf?: (attachment: ZoteroItem) => void;
  loading: boolean;
}

export default function ItemsTable({
  items,
  totalResults,
  page,
  pageSize,
  sortField,
  sortDirection,
  selectedItemKey,
  library,
  onSelectItem,
  onSort,
  onPageChange,
  onOpenPdf,
  loading,
}: Props) {
  const [visibleFields, setVisibleFields] = useState<string[]>(() => {
    const saved = localStorage.getItem('zotero_visible_columns');
    return saved ? JSON.parse(saved) : DEFAULT_VISIBLE;
  });
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  // Child rows (attachments + notes) are fetched on first expand and kept
  // until the item list reloads, so collapsing and re-expanding is free.
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [childrenByKey, setChildrenByKey] = useState<Record<string, ZoteroItem[] | 'loading' | 'error'>>({});
  // A new item list (page, sort, filter, library) starts fully collapsed.
  // Reset while rendering, React's pattern for state derived from a prop.
  const [itemsSeen, setItemsSeen] = useState(items);
  if (itemsSeen !== items) {
    setItemsSeen(items);
    setExpanded(new Set());
    setChildrenByKey({});
  }

  const toggleExpanded = (item: ZoteroItem) => {
    const key = item.key;
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
    if (childrenByKey[key]) return;
    setChildrenByKey((prev) => ({ ...prev, [key]: 'loading' }));
    fetchChildren(library.type, library.id, key)
      .then((children) => {
        // Attachments first, then notes, each by title: the client's order.
        const rank = (c: ZoteroItem) => (c.data.itemType === 'attachment' ? 0 : 1);
        const sorted = children
          .filter((c) => c.data.itemType === 'attachment' || c.data.itemType === 'note')
          .sort((a, b) => rank(a) - rank(b) || String(a.data.title || '').localeCompare(String(b.data.title || '')));
        setChildrenByKey((prev) => ({ ...prev, [key]: sorted }));
      })
      .catch(() => setChildrenByKey((prev) => ({ ...prev, [key]: 'error' })));
  };

  const openFile = (item: ZoteroItem) => {
    if (!hasStoredFile(item)) return;
    if (onOpenPdf && item.data.contentType === 'application/pdf') {
      onOpenPdf(item);
      return;
    }
    window.open(attachmentFileURL(library.type, library.id, item.key), '_blank', 'noopener,noreferrer');
  };

  useEffect(() => {
    localStorage.setItem('zotero_visible_columns', JSON.stringify(visibleFields));
  }, [visibleFields]);

  useEffect(() => {
    function handleClick(e: MouseEvent) {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    }
    if (menuOpen) document.addEventListener('mousedown', handleClick);
    return () => document.removeEventListener('mousedown', handleClick);
  }, [menuOpen]);

  const toggleColumn = (field: string) => {
    setVisibleFields((prev) =>
      prev.includes(field) ? prev.filter((f) => f !== field) : [...prev, field],
    );
  };

  const restoreDefaults = () => {
    setVisibleFields(DEFAULT_VISIBLE);
  };

  const visibleColumns = ALL_COLUMNS.filter((c) => visibleFields.includes(c.field));
  const titleWidth = Math.max(30, 90 - visibleColumns.length * 15);
  const colWidth = visibleColumns.length > 0 ? `${(100 - titleWidth) / visibleColumns.length}%` : '0';

  const totalPages = Math.max(1, Math.ceil(totalResults / pageSize));
  const colSpan = 1 + visibleColumns.length;

  return (
    <div className="items-table-wrapper">
      <div className="items-table-container">
      <table className="items-table">
        <thead>
          <tr>
            <th
              style={{ width: `${titleWidth}%` }}
              className={sortField === 'title' ? 'sorted' : ''}
              onClick={() => onSort('title')}
            >
              Title
              {sortField === 'title' && (
                <span className="sort-arrow">{sortDirection === 'asc' ? ' ▲' : ' ▼'}</span>
              )}
            </th>
            {visibleColumns.map((col) => (
              <th
                key={col.field}
                style={{ width: colWidth }}
                className={col.unsortable ? 'unsortable' : sortField === col.field ? 'sorted' : ''}
                onClick={col.unsortable ? undefined : () => onSort(col.field)}
              >
                {col.label}
                {sortField === col.field && (
                  <span className="sort-arrow">{sortDirection === 'asc' ? ' ▲' : ' ▼'}</span>
                )}
              </th>
            ))}
            <th style={{ width: '32px', padding: '0' }} className="col-menu-th">
              <div className="col-menu-wrapper" ref={menuRef}>
                <button
                  className="col-menu-btn"
                  onClick={(e) => { e.stopPropagation(); setMenuOpen(!menuOpen); }}
                  title="Choose columns"
                >
                  <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor">
                    <rect x="1" y="1" width="4" height="14" rx="1" opacity="0.6"/>
                    <rect x="6" y="1" width="4" height="14" rx="1" opacity="0.8"/>
                    <rect x="11" y="1" width="4" height="14" rx="1" opacity="1"/>
                  </svg>
                </button>
                {menuOpen && (
                  <div className="col-menu-dropdown">
                    {ALL_COLUMNS.map((col) => (
                      <label key={col.field} className="col-menu-item" onClick={() => toggleColumn(col.field)}>
                        <span className="col-check">{visibleFields.includes(col.field) ? '✓' : ''}</span>
                        {col.label}
                      </label>
                    ))}
                    <div className="col-menu-divider" />
                    <label className="col-menu-item" onClick={restoreDefaults}>
                      <span className="col-check" />
                      Restore Column Order
                    </label>
                  </div>
                )}
              </div>
            </th>
          </tr>
        </thead>
        <tbody>
          {loading ? (
            <tr><td colSpan={colSpan + 1} className="loading-cell">Loading...</td></tr>
          ) : items.length === 0 ? (
            <tr><td colSpan={colSpan + 1} className="empty-cell">No items</td></tr>
          ) : (
            items.flatMap((item) => {
              const hasChildren = !!item.meta.numChildren;
              const isOpen = expanded.has(item.key);
              const children = childrenByKey[item.key];
              const rows = [
                <tr
                  key={item.key}
                  className={selectedItemKey === item.key ? 'selected' : ''}
                  onClick={() => onSelectItem(item)}
                >
                  <td className="item-title">
                    <span className="item-title-content">
                      {hasChildren ? (
                        <button
                          className="twisty"
                          aria-label={isOpen ? 'Collapse' : 'Expand'}
                          aria-expanded={isOpen}
                          onClick={(e) => { e.stopPropagation(); toggleExpanded(item); }}
                        >
                          <Chevron open={isOpen} />
                        </button>
                      ) : (
                        <span className="twisty-spacer" />
                      )}
                      <ItemTypeIcon itemType={item.data.itemType} />
                      <RichText value={item.data.title || '(Untitled)'} />
                      {hasChildren && !isOpen && (
                        <span className="child-count" title="Attachments and notes">{item.meta.numChildren}</span>
                      )}
                    </span>
                  </td>
                  {visibleColumns.map((col) => (
                    <td key={col.field}>{col.getValue(item)}</td>
                  ))}
                  <td style={{ width: '32px', padding: '0' }} />
                </tr>,
              ];
              if (isOpen) {
                if (children === 'loading' || children === undefined || children === 'error') {
                  rows.push(
                    <tr key={`${item.key}-status`} className="child-row child-status">
                      <td colSpan={colSpan + 1}>
                        {children === 'error' ? 'Could not load attachments' : 'Loading…'}
                      </td>
                    </tr>,
                  );
                } else {
                  for (const child of children) {
                    const label = fileLabel(child);
                    const canOpen = hasStoredFile(child);
                    rows.push(
                      <tr
                        key={child.key}
                        className={`child-row ${selectedItemKey === child.key ? 'selected' : ''}`}
                        onClick={() => onSelectItem(child)}
                        onDoubleClick={() => openFile(child)}
                        title={canOpen ? 'Double-click to open' : undefined}
                      >
                        <td className="item-title" colSpan={colSpan}>
                          <span className="item-title-content">
                            <ItemTypeIcon itemType={attachmentIconType(child)} />
                            <span className="child-title">
                              {child.data.itemType === 'note'
                                ? notePreview(child) || '(Empty note)'
                                : child.data.title || child.data.filename || '(Untitled)'}
                            </span>
                            {label && (
                              <span className={`file-badge ${canOpen ? '' : 'missing'}`}>{label}</span>
                            )}
                          </span>
                        </td>
                        <td style={{ width: '32px', padding: '0' }} />
                      </tr>,
                    );
                  }
                }
              }
              return rows;
            })
          )}
        </tbody>
      </table>
      </div>

      {totalPages > 1 && (
        <div className="pagination">
          <button disabled={page <= 1} onClick={() => onPageChange(page - 1)}>‹ Prev</button>
          <span className="page-info">{page} / {totalPages} ({totalResults} items)</span>
          <button disabled={page >= totalPages} onClick={() => onPageChange(page + 1)}>Next ›</button>
        </div>
      )}
    </div>
  );
}
