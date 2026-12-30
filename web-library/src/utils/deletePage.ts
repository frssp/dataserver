import type { PDFDocumentProxy } from 'pdfjs-dist';
import {
  deleteItems,
  fetchChildrenWithVersion,
  fetchItemByKey,
  replaceAttachmentFile,
  updateItems,
} from '../api/zotero';
import { openDocument, type OpenPdf } from './pdfjs';
import type { LibraryContext, ZoteroItem } from '../types/zotero';

export type AnnotationChange = 'keep' | 'delete' | Record<string, string>;

// What has to happen to an annotation when page `deleted` (0-based) is removed
// from its PDF. Annotations live in the database, not in the file, and point at
// a page by index in both annotationPosition and annotationSortIndex.
export function annotationChange(
  item: ZoteroItem,
  deleted: number,
  hasPageLabels: boolean,
): AnnotationChange {
  let pos;
  try {
    pos = JSON.parse(String(item.data.annotationPosition || ''));
  } catch {
    return 'keep';
  }
  if (typeof pos?.pageIndex !== 'number') return 'keep';
  const page: number = pos.pageIndex;

  // A highlight can run on to the next page (nextPageRects)
  if (page === deleted - 1 && pos.nextPageRects) {
    delete pos.nextPageRects;
    return { annotationPosition: JSON.stringify(pos) };
  }
  if (page < deleted) return 'keep';

  const change: Record<string, string> = {};
  let newPage = page - 1;
  if (page === deleted) {
    if (!pos.nextPageRects) return 'delete';
    // Keep the part on the following page, which moves up to this index
    pos.rects = pos.nextPageRects;
    delete pos.nextPageRects;
    newPage = page;
  }
  pos.pageIndex = newPage;
  change.annotationPosition = JSON.stringify(pos);
  const sortIndex = String(item.data.annotationSortIndex || '');
  if (/^\d{5}\|/.test(sortIndex)) {
    change.annotationSortIndex = String(newPage).padStart(5, '0') + sortIndex.slice(5);
  }
  // The label is what the user sees as the page number. Follow the shift only
  // when it's plain page counting; labels from the PDF ("iv", "101") stay with
  // their page.
  const label = item.data.annotationPageLabel;
  if (!hasPageLabels && page !== deleted && label === String(page + 1)) {
    change.annotationPageLabel = String(newPage + 1);
  }
  return change;
}

export interface PageDeletion {
  // The new PDF, which has replaced the stored file
  next: OpenPdf;
  // Moves annotations to match the new file. Can be called again after a
  // failure: annotations that are already done are skipped.
  updateAnnotations: () => Promise<ZoteroItem[]>;
}

// Removes a page and stores the result as the attachment's file. Throws before
// anything has changed on the server; annotations are a second step because
// the API can't change them in the same request as the file.
export async function deletePage(
  library: LibraryContext,
  attachmentKey: string,
  doc: PDFDocumentProxy,
  pageIndex: number,
): Promise<PageDeletion> {
  const [{ md5 }, item, original, labels] = await Promise.all([
    import('js-md5'),
    fetchItemByKey(library.type, library.id, attachmentKey),
    doc.getData(),
    doc.getPageLabels(),
  ]);
  const oldHash = md5(original);
  if (item.data.md5 !== oldHash) {
    throw new Error('The file on the server has changed since you opened it. Close it and open it again.');
  }
  // Annotations must be readable, or they'd silently end up on the wrong page
  await fetchChildrenWithVersion(library.type, library.id, attachmentKey);

  const data = new Uint8Array(await doc.extractPages([{ document: null, excludePages: [pageIndex] }]));
  // Never store a file that doesn't open or lost more than the one page
  const next = await openDocument(data.slice());
  try {
    if (next.pages.length !== doc.numPages - 1) {
      throw new Error("The page couldn't be removed from this PDF. Nothing was changed.");
    }
    await replaceAttachmentFile(library.type, library.id, item, data, md5(data), oldHash);
  } catch (e) {
    next.doc.loadingTask.destroy();
    throw e;
  }

  const done = new Set<string>();
  const updateAnnotations = async () => {
    let lastError: unknown;
    // Someone else may be syncing at the same time, so re-read and retry
    for (let attempt = 0; attempt < 4; attempt++) {
      if (attempt) await new Promise((r) => setTimeout(r, 1000 * attempt));
      try {
        const { items, version } = await fetchChildrenWithVersion(library.type, library.id, attachmentKey);
        const pending = items.filter((i) => i.data.itemType === 'annotation' && !done.has(i.key));
        const toDelete: string[] = [];
        const updates: Record<string, unknown>[] = [];
        for (const a of pending) {
          const change = annotationChange(a, pageIndex, !!labels);
          if (change === 'keep') done.add(a.key);
          else if (change === 'delete') toDelete.push(a.key);
          else updates.push({ key: a.key, version: a.version, ...change });
        }
        // Deletions go first: they're checked against the library version,
        // which the updates would raise
        if (toDelete.length) {
          await deleteItems(library.type, library.id, toDelete, version);
          toDelete.forEach((k) => done.add(k));
        }
        const updated = updates.length ? await updateItems(library.type, library.id, updates) : [];
        updated.forEach((k) => done.add(k));
        if (updated.length < updates.length) {
          throw new Error(`${updates.length - updated.length} annotations couldn't be updated.`);
        }
        return (await fetchChildrenWithVersion(library.type, library.id, attachmentKey)).items;
      } catch (e) {
        lastError = e;
      }
    }
    throw lastError;
  };
  return { next, updateAnnotations };
}
