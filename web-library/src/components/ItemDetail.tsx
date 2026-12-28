import { useState, useEffect, useMemo } from 'react';
import DOMPurify from 'dompurify';
import { RichText } from '../utils/richText';
import { attachmentFileURL, fetchChildren, isSignedIn } from '../api/zotero';
import { hasStoredFile, formatFileSize, isPDFAttachment, zoteroAppURL } from '../utils/attachments';
import type { ZoteroItem, LibraryContext } from '../types/zotero';

interface Props {
  item: ZoteroItem | null;
  library: LibraryContext;
  // Opens the in-app PDF viewer, optionally scrolled to one annotation
  onOpenPdf?: (attachment: ZoteroItem, annotationKey?: string) => void;
}

type Tab = 'info' | 'notes' | 'annotations' | 'tags';

// Annotations belong to the attachment they were made on, not to the item, so
// they're kept grouped by source rather than flattened.
interface AnnotationGroup {
  attachment: ZoteroItem;
  annotations: ZoteroItem[];
}

const ANNOTATION_TYPE_LABELS: Record<string, string> = {
  highlight: 'Highlight',
  underline: 'Underline',
  note: 'Note',
  image: 'Image',
  ink: 'Ink',
};

const DISPLAY_FIELDS: { key: string; label: string }[] = [
  { key: 'itemType', label: 'Item Type' },
  { key: 'title', label: 'Title' },
  { key: 'publicationTitle', label: 'Publication' },
  { key: 'publisher', label: 'Publisher' },
  { key: 'place', label: 'Place' },
  { key: 'date', label: 'Date' },
  { key: 'volume', label: 'Volume' },
  { key: 'issue', label: 'Issue' },
  { key: 'pages', label: 'Pages' },
  { key: 'series', label: 'Series' },
  { key: 'seriesTitle', label: 'Series Title' },
  { key: 'seriesText', label: 'Series Text' },
  { key: 'journalAbbreviation', label: 'Journal Abbr' },
  { key: 'DOI', label: 'DOI' },
  { key: 'ISSN', label: 'ISSN' },
  { key: 'ISBN', label: 'ISBN' },
  { key: 'url', label: 'URL' },
  { key: 'abstractNote', label: 'Abstract' },
  { key: 'accessDate', label: 'Accessed' },
  { key: 'extra', label: 'Extra' },
];

function formatCreatorName(creator: {
  creatorType: string;
  firstName?: string;
  lastName?: string;
  name?: string;
}): string {
  if (creator.name) return creator.name;
  return [creator.lastName, creator.firstName].filter(Boolean).join(', ');
}

// annotationSortIndex is zero-padded ("00015|000000|00000"), so plain string
// ordering puts annotations in reading order.
export function bySortIndex(a: ZoteroItem, b: ZoteroItem): number {
  return String(a.data.annotationSortIndex || '').localeCompare(
    String(b.data.annotationSortIndex || ''),
  );
}

export function Annotation({
  item,
  selected,
  onClick,
}: {
  item: ZoteroItem;
  selected?: boolean;
  onClick?: () => void;
}) {
  const text = String(item.data.annotationText || '').trim();
  const comment = String(item.data.annotationComment || '').trim();
  const page = item.data.annotationPageLabel;
  const type = item.data.annotationType;
  // Image and ink annotations have no text of their own — the type line is all
  // there is to show for them without the PDF.
  const typeLabel = ANNOTATION_TYPE_LABELS[type] || type || 'Annotation';

  return (
    <div
      className={`annotation ${onClick ? 'clickable' : ''} ${selected ? 'selected' : ''}`}
      style={{ borderLeftColor: item.data.annotationColor || 'var(--border)' }}
      onClick={onClick}
      title={onClick ? 'Show in the PDF' : undefined}
    >
      {text && <div className="annotation-text">{text}</div>}
      {comment && <div className="annotation-comment">{comment}</div>}
      <div className="annotation-meta">
        {typeLabel}
        {page ? ` · p. ${page}` : ''}
      </div>
    </div>
  );
}

export default function ItemDetail({ item, library, onOpenPdf }: Props) {
  const [activeTab, setActiveTab] = useState<Tab>('info');
  const [children, setChildren] = useState<ZoteroItem[] | null>(null);
  const [groups, setGroups] = useState<AnnotationGroup[] | null>(null);
  const [loadingAnnotations, setLoadingAnnotations] = useState(false);

  const itemKey = item?.key ?? null;
  // numChildren comes back as `false`, not 0, when the key can't see notes, so
  // this has to be a falsy check rather than a comparison against 0.
  const hasChildren = !!item?.meta.numChildren;

  // Stage 1, on selection: one request yields the child notes in full plus the
  // attachment list, and each attachment reports its own annotation count in
  // meta.numChildren. That's enough to label both tabs without fetching any
  // annotation bodies. Items with no children skip the request entirely.
  useEffect(() => {
    setChildren(null);
    setGroups(null);
    // An in-flight stage 2 for the previous item bails out on its cancelled
    // flag without clearing this, so it has to be reset here or the new item
    // is stuck showing "Loading…".
    setLoadingAnnotations(false);
    if (!itemKey || !hasChildren) return;
    let cancelled = false;
    fetchChildren(library.type, library.id, itemKey)
      .then((c) => !cancelled && setChildren(c))
      .catch(() => !cancelled && setChildren([]));
    return () => {
      cancelled = true;
    };
  }, [itemKey, hasChildren, library.type, library.id]);

  // The first stored PDF among the children, for a "View PDF" button on the
  // parent item, like double-clicking an item in the Zotero client.
  const firstPdf = useMemo(
    () => (children || []).find((c) => hasStoredFile(c) && c.data.contentType === 'application/pdf'),
    [children],
  );

  const childNotes = useMemo(
    () => (children || []).filter((c) => c.data.itemType === 'note'),
    [children],
  );

  // Only PDF attachments report an annotation count (Zotero_Item::
  // getUncachedResponseProps), so EPUB and snapshot annotations stay invisible
  // here. Reaching them would mean a speculative request per attachment.
  const annotatedAttachments = useMemo(
    () =>
      (children || []).filter(
        (c) => c.data.itemType === 'attachment' && c.meta.numChildren,
      ),
    [children],
  );

  const annotationCount = annotatedAttachments.reduce(
    (n, a) => n + (a.meta.numChildren || 0),
    0,
  );

  // Stage 2: annotation bodies, fetched only once the tab is opened and only
  // for attachments already known to have some.
  useEffect(() => {
    if (activeTab !== 'annotations' || groups !== null || !annotatedAttachments.length) {
      return;
    }
    let cancelled = false;
    setLoadingAnnotations(true);
    Promise.all(
      annotatedAttachments.map((attachment) =>
        fetchChildren(library.type, library.id, attachment.key)
          .then((annotations) => ({ attachment, annotations }))
          .catch(() => ({ attachment, annotations: [] as ZoteroItem[] })),
      ),
    ).then((res) => {
      if (cancelled) return;
      setGroups(
        res
          .filter((g) => g.annotations.length > 0)
          .map((g) => ({ ...g, annotations: [...g.annotations].sort(bySortIndex) })),
      );
      setLoadingAnnotations(false);
    });
    return () => {
      cancelled = true;
    };
  }, [activeTab, annotatedAttachments, groups, library.type, library.id]);

  if (!item) {
    return (
      <div className="item-detail empty">
        <p>Select an item to view details</p>
      </div>
    );
  }

  const childrenPending = hasChildren && children === null;

  const tabs: { key: Tab; label: string; count: number }[] = [
    { key: 'info', label: 'Info', count: 0 },
    { key: 'notes', label: 'Notes', count: childNotes.length },
    { key: 'annotations', label: 'Annotations', count: annotationCount },
    { key: 'tags', label: 'Tags', count: item.data.tags?.length || 0 },
  ];

  return (
    <div className="item-detail">
      <div className="detail-tabs">
        {tabs.map((tab) => (
          <button
            key={tab.key}
            className={`detail-tab ${activeTab === tab.key ? 'active' : ''}`}
            onClick={() => setActiveTab(tab.key)}
          >
            {tab.label}
            {tab.count > 0 && <span className="detail-tab-count">{tab.count}</span>}
          </button>
        ))}
      </div>

      <div className="detail-content">
        {activeTab === 'info' && (
          <div className="detail-info">
            {item.data.itemType !== 'attachment' && (isSignedIn() || (firstPdf && onOpenPdf)) && (
              <div className="detail-actions">
                {firstPdf && onOpenPdf && (
                  <button className="app-link primary" onClick={() => onOpenPdf(firstPdf)}>
                    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" aria-hidden="true"><path d="M3.5 1.5h6l3 3v10h-9z"/><path d="M9.5 1.5v3h3"/></svg>
                    View PDF
                  </button>
                )}
                {isSignedIn() && (
                <a
                  className="app-link"
                  href={zoteroAppURL('select', library, item.key)}
                  title="Select this item in the Zotero desktop app (it must have synced to this computer)"
                >
                  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="1.5" y="2.5" width="13" height="11" rx="1.5"/><path d="M1.5 5.5h13"/><path d="M6.5 11l3-3M7 8h2.5v2.5"/></svg>
                  Show in Zotero
                </a>
                )}
              </div>
            )}
            {item.data.itemType === 'attachment' && (
              <div className="attachment-file">
                {hasStoredFile(item) ? (
                  <>
                    <div className="attachment-file-name">
                      {item.data.filename || item.links?.enclosure?.title}
                    </div>
                    <div className="attachment-file-meta">
                      {item.data.contentType}
                      {item.links?.enclosure?.length
                        ? ` · ${formatFileSize(item.links.enclosure.length)}`
                        : ''}
                    </div>
                    {item.data.contentType === 'application/pdf' && onOpenPdf ? (
                      <button className="attachment-open" onClick={() => onOpenPdf(item)}>
                        View PDF
                      </button>
                    ) : (
                      <a
                        className="attachment-open"
                        href={attachmentFileURL(library.type, library.id, item.key)}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        {item.data.contentType === 'application/pdf' ? 'Open PDF' : 'Open file'}
                      </a>
                    )}
                  </>
                ) : item.data.linkMode === 'linked_url' ? (
                  <div className="attachment-file-meta">Link attachment (no stored file)</div>
                ) : item.data.linkMode === 'linked_file' ? (
                  <div className="attachment-file-meta">
                    Linked file: stays on the computer that added it, not synced
                  </div>
                ) : (
                  <div className="attachment-file-meta">
                    No file on the server yet. Turn on file syncing in the Zotero
                    client and sync.
                  </div>
                )}
                {isSignedIn() && isPDFAttachment(item) && (
                  <a
                    className={`attachment-open ${hasStoredFile(item) ? 'secondary' : ''}`}
                    href={zoteroAppURL('open-pdf', library, item.key)}
                    title="Open in the Zotero desktop app's reader (it must have synced to this computer)"
                  >
                    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="1.5" y="2.5" width="13" height="11" rx="1.5"/><path d="M1.5 5.5h13"/><path d="M6.5 11l3-3M7 8h2.5v2.5"/></svg>
                    Open in Zotero
                  </a>
                )}
              </div>
            )}
            {/* Creators */}
            {item.data.creators && item.data.creators.length > 0 && (
              <div className="detail-section">
                {item.data.creators.map((c, i) => (
                  <div key={i} className="detail-row">
                    <span className="detail-label">
                      {c.creatorType.charAt(0).toUpperCase() + c.creatorType.slice(1)}
                    </span>
                    <span className="detail-value">{formatCreatorName(c)}</span>
                  </div>
                ))}
              </div>
            )}
            {/* Fields */}
            {DISPLAY_FIELDS.map((field) => {
              const val = item.data[field.key];
              if (!val || (typeof val === 'string' && !val.trim())) return null;
              return (
                <div key={field.key} className="detail-row">
                  <span className="detail-label">{field.label}</span>
                  <span className="detail-value">
                    {field.key === 'title' ? (
                      <RichText value={String(val)} />
                    ) : field.key === 'DOI' ? (
                      <a href={`https://doi.org/${val}`} target="_blank" rel="noreferrer">
                        {val}
                      </a>
                    ) : field.key === 'url' ? (
                      <a href={val} target="_blank" rel="noreferrer">
                        {val}
                      </a>
                    ) : (
                      String(val)
                    )}
                  </span>
                </div>
              );
            })}
            {/* Date Added / Modified */}
            <div className="detail-row">
              <span className="detail-label">Date Added</span>
              <span className="detail-value">
                {new Date(item.data.dateAdded).toLocaleDateString()}
              </span>
            </div>
            <div className="detail-row">
              <span className="detail-label">Date Modified</span>
              <span className="detail-value">
                {new Date(item.data.dateModified).toLocaleDateString()}
              </span>
            </div>
          </div>
        )}

        {activeTab === 'notes' && (
          <div className="detail-notes">
            {/* A note item selected directly carries its own body; a regular
                item's notes are children fetched above. */}
            {item.data.note && (
              <div
                className="note-content"
                dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(item.data.note) }}
              />
            )}
            {childNotes.map((note) => (
              <div key={note.key} className="note-card">
                <div
                  className="note-content"
                  dangerouslySetInnerHTML={{
                    __html: DOMPurify.sanitize(String(note.data.note || '')),
                  }}
                />
              </div>
            ))}
            {!item.data.note && childNotes.length === 0 && (
              <p className="empty-message">{childrenPending ? 'Loading…' : 'No notes'}</p>
            )}
          </div>
        )}

        {activeTab === 'annotations' && (
          <div className="detail-annotations">
            {childrenPending || loadingAnnotations ? (
              <p className="empty-message">Loading…</p>
            ) : groups && groups.length > 0 ? (
              groups.map((group) => (
                <div key={group.attachment.key} className="annotation-group">
                  {/* Naming the source only earns its space when annotations
                      come from more than one attachment. */}
                  {groups.length > 1 && (
                    <div className="annotation-source">
                      {group.attachment.data.title || 'Attachment'}
                    </div>
                  )}
                  {group.annotations.map((annotation) => (
                    <Annotation
                      key={annotation.key}
                      item={annotation}
                      onClick={
                        onOpenPdf && hasStoredFile(group.attachment)
                          ? () => onOpenPdf(group.attachment, annotation.key)
                          : undefined
                      }
                    />
                  ))}
                </div>
              ))
            ) : (
              <p className="empty-message">No annotations</p>
            )}
          </div>
        )}

        {activeTab === 'tags' && (
          <div className="detail-tags">
            {item.data.tags && item.data.tags.length > 0 ? (
              <div className="tag-list">
                {item.data.tags.map((t, i) => (
                  <span key={i} className="tag-badge">
                    {t.tag}
                  </span>
                ))}
              </div>
            ) : (
              <p className="empty-message">No tags</p>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
