import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { PDFDocumentProxy, PDFPageProxy, PageViewport, RenderTask } from 'pdfjs-dist';
import { attachmentFileURL, canEditFiles, fetchChildren, fetchFileViewURL, isSignedIn } from '../api/zotero';
import { zoteroAppURL } from '../utils/attachments';
import { annotationChange, deletePage, type PageDeletion } from '../utils/deletePage';
import { loadPdfJs, openDocument, type OpenPdf } from '../utils/pdfjs';
import { Annotation, bySortIndex } from './ItemDetail';
import type { LibraryContext, ZoteroItem } from '../types/zotero';

// CSS pixels per PDF point at 100% zoom, as in pdf.js's own viewer.
const CSS_UNITS = 96 / 72;
const ZOOM_STEPS = [0.5, 0.67, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3];
const PAGE_GAP = 12;

interface Position {
  pageIndex: number;
  rects?: number[][];
  paths?: number[][];
  width?: number;
}

function parsePosition(item: ZoteroItem): Position | null {
  try {
    const pos = JSON.parse(String(item.data.annotationPosition || ''));
    return typeof pos?.pageIndex === 'number' ? pos : null;
  } catch {
    return null;
  }
}

// Zotero stores rects in PDF user space (origin bottom-left, unrotated);
// the viewport maps them to CSS pixels for the current zoom and rotation.
function toBox(viewport: PageViewport, r: number[]) {
  const [x1, y1] = viewport.convertToViewportPoint(r[0], r[1]);
  const [x2, y2] = viewport.convertToViewportPoint(r[2], r[3]);
  return {
    left: Math.min(x1, x2),
    top: Math.min(y1, y2),
    width: Math.abs(x2 - x1),
    height: Math.abs(y2 - y1),
  };
}

interface Props {
  library: LibraryContext;
  attachment: ZoteroItem;
  focusAnnotationKey?: string | null;
  onClose: () => void;
  // The file and its annotations were changed on the server
  onChanged?: () => void;
}

export default function PdfViewer({ library, attachment, focusAnnotationKey, onClose, onChanged }: Props) {
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [error, setError] = useState('');
  const [progress, setProgress] = useState<number | null>(null);
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
  const [pages, setPages] = useState<PDFPageProxy[]>([]);
  const [annotations, setAnnotations] = useState<ZoteroItem[]>([]);
  const [zoom, setZoom] = useState<number | 'fit'>('fit');
  const [fitScale, setFitScale] = useState(1);
  const [fitReady, setFitReady] = useState(false);
  const [currentPage, setCurrentPage] = useState(1);
  const [pageInput, setPageInput] = useState('1');
  const [selectedKey, setSelectedKey] = useState<string | null>(focusAnnotationKey || null);
  const [showSidebar, setShowSidebar] = useState(true);
  const [canEdit, setCanEdit] = useState(false);
  // Page (0-based) the "Delete page" dialog is about
  const [deleting, setDeleting] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const pageRefs = useRef<(HTMLDivElement | null)[]>([]);
  const sidebarRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const pendingFocus = useRef<string | null>(focusAnnotationKey || null);

  const scale = zoom === 'fit' ? fitScale : zoom;
  const title = attachment.data.title || attachment.data.filename || 'PDF';
  const downloadURL = attachmentFileURL(library.type, library.id, attachment.key);

  // Load: signed URL → bytes (with progress) → pdf.js document. The signed URL
  // only lives for a minute, so the whole file is fetched up front rather than
  // letting pdf.js make range requests later.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [url] = await Promise.all([
          fetchFileViewURL(library.type, library.id, attachment.key),
          loadPdfJs(),
        ]);
        let res: Response;
        try {
          res = await fetch(url);
        } catch {
          throw new Error(
            "The browser couldn't read the file from file storage. The server administrator " +
              'may need to run `php admin/storage_cors` (SELF_HOSTED_GUIDE.md §11).',
          );
        }
        if (!res.ok) throw new Error(`File storage answered ${res.status}.`);
        const total = Number(res.headers.get('Content-Length')) || 0;
        let data: Uint8Array;
        if (res.body && total) {
          const reader = res.body.getReader();
          data = new Uint8Array(total);
          let received = 0;
          for (;;) {
            const { done, value } = await reader.read();
            if (done || cancelled) break;
            data.set(value, received);
            received += value.length;
            setProgress(received / total);
          }
        } else {
          data = new Uint8Array(await res.arrayBuffer());
        }
        if (cancelled) return;
        const loaded = await openDocument(data);
        if (cancelled) {
          loaded.doc.loadingTask.destroy();
          return;
        }
        setDoc(loaded.doc);
        setPages(loaded.pages);
        setStatus('ready');
      } catch (e) {
        if (cancelled) return;
        setError(e instanceof Error ? e.message : String(e));
        setStatus('error');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [library.type, library.id, attachment.key]);

  // Free the document when it's replaced (page deleted) or the viewer closes
  useEffect(() => () => { doc?.loadingTask.destroy(); }, [doc]);

  useEffect(() => {
    let cancelled = false;
    canEditFiles(library.type, library.id)
      .then((ok) => !cancelled && setCanEdit(ok))
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [library.type, library.id]);

  // Annotations are optional: a key without note access gets a 403, and the
  // PDF is still worth showing without them.
  useEffect(() => {
    if (!attachment.meta.numChildren) return;
    let cancelled = false;
    fetchChildren(library.type, library.id, attachment.key)
      .then((children) => {
        if (cancelled) return;
        setAnnotations(
          children.filter((c) => c.data.itemType === 'annotation').sort(bySortIndex),
        );
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [library.type, library.id, attachment.key, attachment.meta.numChildren]);

  const byPage = useMemo(() => {
    const map = new Map<number, { item: ZoteroItem; pos: Position }[]>();
    for (const item of annotations) {
      const pos = parsePosition(item);
      if (!pos) continue;
      if (!map.has(pos.pageIndex)) map.set(pos.pageIndex, []);
      map.get(pos.pageIndex)!.push({ item, pos });
    }
    return map;
  }, [annotations]);

  // Fit width: the widest page fills the scroll area.
  const updateFit = useCallback(() => {
    const el = scrollRef.current;
    if (!el || !pages.length) return;
    const widest = Math.max(...pages.map((p) => p.getViewport({ scale: 1 }).width));
    const avail = el.clientWidth - 48;
    setFitScale(Math.max(0.25, Math.min(4, avail / (widest * CSS_UNITS))));
    setFitReady(true);
  }, [pages]);

  useLayoutEffect(() => {
    updateFit();
    const el = scrollRef.current;
    if (!el) return;
    const ro = new ResizeObserver(updateFit);
    ro.observe(el);
    return () => ro.disconnect();
  }, [updateFit, showSidebar]);

  // Keep the reading position when zooming: remember which page and how far
  // into it, then restore after the new layout.
  const anchor = useRef<{ page: number; frac: number } | null>(null);
  const changeZoom = (next: number | 'fit') => {
    const el = scrollRef.current;
    const idx = currentPage - 1;
    const pageEl = pageRefs.current[idx];
    if (el && pageEl) {
      anchor.current = {
        page: idx,
        frac: (el.scrollTop - pageEl.offsetTop) / Math.max(1, pageEl.offsetHeight),
      };
    }
    setZoom(next);
  };
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const a = anchor.current;
    if (!el || !a) return;
    const pageEl = pageRefs.current[a.page];
    if (pageEl) el.scrollTop = pageEl.offsetTop + a.frac * pageEl.offsetHeight;
    anchor.current = null;
  }, [scale]);

  const zoomStep = (dir: 1 | -1) => {
    const steps = dir > 0 ? ZOOM_STEPS : [...ZOOM_STEPS].reverse();
    const next = steps.find((s) => (dir > 0 ? s > scale + 0.001 : s < scale - 0.001));
    if (next) changeZoom(next);
  };

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const mid = el.scrollTop + el.clientHeight / 3;
    let page = 1;
    pageRefs.current.forEach((p, i) => {
      if (p && p.offsetTop <= mid) page = i + 1;
    });
    if (page !== currentPage) {
      setCurrentPage(page);
      setPageInput(String(page));
    }
  };

  const goToPage = (n: number) => {
    const target = Math.min(Math.max(1, n), pages.length);
    const pageEl = pageRefs.current[target - 1];
    if (pageEl && scrollRef.current) scrollRef.current.scrollTop = pageEl.offsetTop - PAGE_GAP;
    setPageInput(String(target));
  };

  const scrollToAnnotation = useCallback(
    (item: ZoteroItem, smooth = true) => {
      const pos = parsePosition(item);
      const el = scrollRef.current;
      if (!pos || !el || !pages[pos.pageIndex]) return;
      const pageEl = pageRefs.current[pos.pageIndex];
      if (!pageEl) return;
      const viewport = pages[pos.pageIndex].getViewport({ scale: scale * CSS_UNITS });
      let top = 0;
      if (pos.rects?.length) top = toBox(viewport, pos.rects[0]).top;
      else if (pos.paths?.length) {
        // Topmost point of the drawing
        top = Infinity;
        for (const path of pos.paths) {
          for (let j = 0; j + 1 < path.length; j += 2) {
            top = Math.min(top, viewport.convertToViewportPoint(path[j], path[j + 1])[1]);
          }
        }
      }
      el.scrollTo({ top: pageEl.offsetTop + top - 80, behavior: smooth ? 'smooth' : 'auto' });
    },
    [pages, scale],
  );

  const selectAnnotation = (item: ZoteroItem, from: 'sidebar' | 'page') => {
    setSelectedKey(item.key);
    if (from === 'sidebar') scrollToAnnotation(item);
    else sidebarRefs.current[item.key]?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  };

  // Opened from an annotation in the item pane: jump to it once the pages
  // have their final (fit-width) size.
  useEffect(() => {
    if (status !== 'ready' || !fitReady || !pendingFocus.current) return;
    const item = annotations.find((a) => a.key === pendingFocus.current);
    if (!item) return;
    const frame = requestAnimationFrame(() => {
      pendingFocus.current = null;
      scrollToAnnotation(item, false);
      sidebarRefs.current[item.key]?.scrollIntoView({ block: 'nearest' });
    });
    return () => cancelAnimationFrame(frame);
  }, [status, fitReady, annotations, scrollToAnnotation]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (deleting === null) onClose();
        else if (!busy) setDeleting(null);
      }
      else if ((e.ctrlKey || e.metaKey) && (e.key === '+' || e.key === '=')) {
        e.preventDefault();
        zoomStep(1);
      } else if ((e.ctrlKey || e.metaKey) && e.key === '-') {
        e.preventDefault();
        zoomStep(-1);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  // The new file is on the server: show it, staying at the same place
  const showWithoutPage = (next: OpenPdf, removed: number) => {
    setDoc(next.doc);
    setPages(next.pages);
    const page = Math.min(removed + 1, next.pages.length);
    setCurrentPage(page);
    setPageInput(String(page));
  };

  return (
    <div className="pdf-viewer" role="dialog" aria-label={title}>
      <div className="pdf-toolbar">
        <button
          className={`pdf-btn ${showSidebar ? 'active' : ''}`}
          onClick={() => setShowSidebar((s) => !s)}
          title="Show or hide annotations"
          disabled={!annotations.length}
        >
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><rect x="1.5" y="2.5" width="13" height="11" rx="1.5"/><path d="M5.5 2.5v11"/></svg>
          {annotations.length > 0 && <span className="pdf-count">{annotations.length}</span>}
        </button>
        <div className="pdf-title" title={title}>{title}</div>
        {status === 'ready' && (
          <>
            <div className="pdf-group">
              <button className="pdf-btn" onClick={() => goToPage(currentPage - 1)} disabled={currentPage <= 1} title="Previous page">‹</button>
              <input
                className="pdf-page-input"
                value={pageInput}
                onChange={(e) => setPageInput(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && goToPage(parseInt(pageInput, 10) || 1)}
                onBlur={() => setPageInput(String(currentPage))}
                aria-label="Page"
              />
              <span className="pdf-muted">/ {pages.length}</span>
              <button className="pdf-btn" onClick={() => goToPage(currentPage + 1)} disabled={currentPage >= pages.length} title="Next page">›</button>
            </div>
            <div className="pdf-group">
              <button className="pdf-btn" onClick={() => zoomStep(-1)} title="Zoom out (Ctrl -)">−</button>
              <span className="pdf-zoom">{Math.round(scale * 100)}%</span>
              <button className="pdf-btn" onClick={() => zoomStep(1)} title="Zoom in (Ctrl +)">+</button>
              <button className={`pdf-btn text ${zoom === 'fit' ? 'active' : ''}`} onClick={() => changeZoom('fit')}>Fit width</button>
            </div>
            {canEdit && (
              <button
                className="pdf-btn text"
                onClick={() => setDeleting(currentPage - 1)}
                disabled={pages.length < 2}
                title={pages.length < 2 ? "The only page can't be deleted" : `Delete page ${currentPage} from the PDF`}
              >
                Delete page
              </button>
            )}
          </>
        )}
        <div className="pdf-group right">
          <a className="pdf-btn text" href={downloadURL} target="_blank" rel="noopener noreferrer" title="Open the file in a new browser tab">Open in tab</a>
          {isSignedIn() && (
            <a className="pdf-btn text" href={zoteroAppURL('open-pdf', library, attachment.key)} title="Open in the Zotero desktop app (it must have synced to this computer)">Open in Zotero</a>
          )}
          <button className="pdf-btn close" onClick={onClose} disabled={busy} title="Close (Esc)" aria-label="Close">×</button>
        </div>
      </div>

      <div className="pdf-body">
        {showSidebar && annotations.length > 0 && (
          <div className="pdf-sidebar">
            {annotations.map((a) => (
              <div key={a.key} ref={(el) => { sidebarRefs.current[a.key] = el; }}>
                <Annotation item={a} selected={selectedKey === a.key} onClick={() => selectAnnotation(a, 'sidebar')} />
              </div>
            ))}
          </div>
        )}
        <div className="pdf-scroll" ref={scrollRef} onScroll={onScroll}>
          {status === 'loading' && (
            <div className="pdf-message">
              Loading PDF…
              {progress !== null && (
                <div className="pdf-progress"><div style={{ width: `${Math.round(progress * 100)}%` }} /></div>
              )}
            </div>
          )}
          {status === 'error' && (
            <div className="pdf-message error">
              <p>{error}</p>
              <p><a href={downloadURL} target="_blank" rel="noopener noreferrer">Open the file in a new tab instead</a></p>
            </div>
          )}
          {status === 'ready' && doc &&
            pages.map((page, i) => (
              <PdfPage
                key={i}
                page={page}
                scale={scale}
                root={scrollRef}
                pageRef={(el) => { pageRefs.current[i] = el; }}
                annotations={byPage.get(i) || []}
                selectedKey={selectedKey}
                onSelect={(item) => selectAnnotation(item, 'page')}
              />
            ))}
        </div>
      </div>
      {deleting !== null && doc && (
        <DeletePageDialog
          library={library}
          attachmentKey={attachment.key}
          doc={doc}
          pages={pages}
          pageIndex={deleting}
          annotations={annotations}
          onBusy={setBusy}
          onFileReplaced={(next) => showWithoutPage(next, deleting)}
          onDone={(updated) => {
            if (updated) {
              setAnnotations(
                updated.filter((c) => c.data.itemType === 'annotation').sort(bySortIndex),
              );
            }
            setDeleting(null);
          }}
          onChanged={onChanged}
        />
      )}
    </div>
  );
}

interface DeletePageDialogProps {
  library: LibraryContext;
  attachmentKey: string;
  doc: PDFDocumentProxy;
  pages: PDFPageProxy[];
  pageIndex: number;
  annotations: ZoteroItem[];
  onBusy: (busy: boolean) => void;
  onFileReplaced: (next: OpenPdf) => void;
  // With the updated annotations, or without if nothing was deleted
  onDone: (annotations?: ZoteroItem[]) => void;
  onChanged?: () => void;
}

function DeletePageDialog({
  library,
  attachmentKey,
  doc,
  pages,
  pageIndex,
  annotations,
  onBusy,
  onFileReplaced,
  onDone,
  onChanged,
}: DeletePageDialogProps) {
  const [phase, setPhase] = useState<'confirm' | 'working' | 'annotations-failed'>('confirm');
  const [error, setError] = useState('');
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const deletion = useRef<PageDeletion | null>(null);
  // The document changes under the dialog once the page is gone, so remember
  // what was asked about
  const [page] = useState(() => pages[pageIndex]);
  const [total] = useState(pages.length);
  const [lost] = useState(
    () => annotations.filter((a) => annotationChange(a, pageIndex, false) === 'delete').length,
  );
  const working = phase === 'working';

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const base = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({
      scale: (Math.min(180 / base.width, 220 / base.height)) * (window.devicePixelRatio || 1),
    });
    canvas.width = Math.floor(viewport.width);
    canvas.height = Math.floor(viewport.height);
    const task = page.render({ canvas, viewport });
    task.promise.catch(() => {});
    return () => task.cancel();
  }, [page]);

  // Leaving halfway would put annotations on the wrong pages
  useEffect(() => {
    if (phase === 'confirm') return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [phase]);

  const run = async () => {
    setPhase('working');
    setError('');
    onBusy(true);
    try {
      if (!deletion.current) {
        const result = await deletePage(library, attachmentKey, doc, pageIndex);
        deletion.current = result;
        onChanged?.();
        onFileReplaced(result.next);
      }
      const updated = await deletion.current.updateAnnotations();
      onChanged?.();
      onBusy(false);
      onDone(updated);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setPhase(deletion.current ? 'annotations-failed' : 'confirm');
      if (!deletion.current) onBusy(false);
    }
  };

  return (
    <div className="pdf-dialog-backdrop">
      <div
        className="pdf-dialog"
        role="alertdialog"
        aria-modal="true"
        aria-label="Delete page"
      >
        <canvas ref={canvasRef} aria-hidden="true" />
        <div className="pdf-dialog-text">
          {phase === 'annotations-failed' ? (
            <>
              <h3>Annotations not updated yet</h3>
              <p>
                Page {pageIndex + 1} was deleted, but the annotations after it still point to their
                old pages. Try again before closing this PDF.
              </p>
            </>
          ) : (
            <>
              <h3>Delete page {pageIndex + 1} of {total}?</h3>
              <p>
                The PDF on the server is replaced, and Zotero on{' '}
                {library.type === 'group' ? "every member's computers" : 'your computers'} downloads
                the new file at the next sync. This can't be undone here.
              </p>
              {lost > 0 && (
                <p>
                  <strong>
                    {lost === 1 ? '1 annotation on this page is' : `${lost} annotations on this page are`} deleted too.
                  </strong>
                </p>
              )}
            </>
          )}
          {error && <p className="pdf-dialog-error" role="alert">{error}</p>}
          <div className="pdf-dialog-buttons">
            <button
              className="pdf-btn text"
              onClick={() => {
                onBusy(false);
                onDone();
              }}
              disabled={working}
              autoFocus
            >
              {phase === 'annotations-failed' ? 'Leave as is' : 'Cancel'}
            </button>
            <button className="pdf-btn text danger" onClick={run} disabled={working}>
              {working ? 'Deleting…' : phase === 'annotations-failed' ? 'Try again' : 'Delete page'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

interface PageProps {
  page: PDFPageProxy;
  scale: number;
  root: React.RefObject<HTMLDivElement | null>;
  pageRef: (el: HTMLDivElement | null) => void;
  annotations: { item: ZoteroItem; pos: Position }[];
  selectedKey: string | null;
  onSelect: (item: ZoteroItem) => void;
}

// One page: a placeholder of the right size, rendered (canvas + selectable
// text) only while near the visible area, so long PDFs stay light.
function PdfPage({ page, scale, root, pageRef, annotations, selectedKey, onSelect }: PageProps) {
  const ref = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const textRef = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(false);
  const viewport = useMemo(() => page.getViewport({ scale: scale * CSS_UNITS }), [page, scale]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const io = new IntersectionObserver(([entry]) => setNear(entry.isIntersecting), {
      root: root.current,
      rootMargin: '600px 0px',
    });
    io.observe(el);
    return () => io.disconnect();
  }, [root]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const textDiv = textRef.current;
    if (!near || !canvas || !textDiv) return;
    let task: RenderTask | null = null;
    let cancelled = false;
    const ratio = window.devicePixelRatio || 1;
    canvas.width = Math.floor(viewport.width * ratio);
    canvas.height = Math.floor(viewport.height * ratio);
    task = page.render({
      canvas,
      viewport,
      transform: ratio !== 1 ? [ratio, 0, 0, ratio, 0, 0] : undefined,
    });
    task.promise.catch(() => {});
    textDiv.replaceChildren();
    loadPdfJs().then((pdfjs) => {
      if (cancelled) return;
      const layer = new pdfjs.TextLayer({
        textContentSource: page.streamTextContent(),
        container: textDiv,
        viewport,
      });
      layer.render().catch(() => {});
    });
    return () => {
      cancelled = true;
      task?.cancel();
    };
  }, [near, page, viewport]);

  return (
    <div
      className="pdf-page"
      ref={(el) => {
        ref.current = el;
        pageRef(el);
      }}
      style={{
        width: viewport.width,
        height: viewport.height,
        // Read by pdf.js's text layer CSS to size and place the text spans
        ['--scale-factor' as string]: viewport.scale,
        ['--total-scale-factor' as string]: viewport.scale,
      }}
    >
      {near && (
        <>
          <canvas ref={canvasRef} style={{ width: viewport.width, height: viewport.height }} />
          <div className="textLayer" ref={textRef} />
        </>
      )}
      <div className="pdf-annotations">
        {annotations.map(({ item, pos }) => (
          <AnnotationShape
            key={item.key}
            item={item}
            pos={pos}
            viewport={viewport}
            selected={selectedKey === item.key}
            onSelect={() => onSelect(item)}
          />
        ))}
      </div>
    </div>
  );
}

function AnnotationShape({
  item,
  pos,
  viewport,
  selected,
  onSelect,
}: {
  item: ZoteroItem;
  pos: Position;
  viewport: PageViewport;
  selected: boolean;
  onSelect: () => void;
}) {
  const type = item.data.annotationType;
  const color = item.data.annotationColor || '#ffd400';
  const label = [item.data.annotationText, item.data.annotationComment].filter(Boolean).join('\n\n');
  const cls = `pdf-ann pdf-ann-${type} ${selected ? 'selected' : ''}`;

  if (type === 'ink' && pos.paths) {
    const w = (pos.width || 2) * viewport.scale;
    return (
      <svg className={cls} width={viewport.width} height={viewport.height} onClick={onSelect}>
        {pos.paths.map((path, i) => {
          const pts: string[] = [];
          for (let j = 0; j + 1 < path.length; j += 2) {
            const [x, y] = viewport.convertToViewportPoint(path[j], path[j + 1]);
            pts.push(`${x},${y}`);
          }
          return <polyline key={i} points={pts.join(' ')} stroke={color} strokeWidth={w} fill="none" strokeLinecap="round" strokeLinejoin="round" />;
        })}
      </svg>
    );
  }

  return (
    <>
      {(pos.rects || []).map((r, i) => {
        const box = toBox(viewport, r);
        return (
          <div
            key={i}
            className={cls}
            style={{ ...box, ['--ann-color' as string]: color }}
            title={label || undefined}
            onClick={onSelect}
          >
            {type === 'note' && i === 0 && (
              <svg viewBox="0 0 22 22" width="100%" height="100%" aria-hidden="true">
                <path d="M2 2h18v12l-6 6H2z" fill={color} stroke="rgba(0,0,0,.35)" />
                <path d="M14 20v-6h6" fill="rgba(0,0,0,.15)" />
              </svg>
            )}
          </div>
        );
      })}
    </>
  );
}
