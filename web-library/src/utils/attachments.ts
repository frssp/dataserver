import type { ZoteroItem, LibraryContext } from '../types/zotero';

// Which icon an attachment row gets, like the Zotero client: PDF, other
// stored file, or link (linked_url/linked_file, never on the server).
export function attachmentIconType(item: ZoteroItem): string {
  if (item.data.itemType !== 'attachment') return item.data.itemType;
  if (item.data.linkMode === 'linked_url') return 'attachmentLink';
  if (item.data.contentType === 'application/pdf') return 'attachmentPDF';
  return 'attachmentFile';
}

// Stored-file attachments carry links.enclosure only when the file is on the
// server; linked files and URLs never have one.
export function hasStoredFile(item: ZoteroItem): boolean {
  return item.data.itemType === 'attachment' && !!item.links?.enclosure;
}

export function formatFileSize(bytes: number | undefined): string {
  if (!bytes) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

// First line of a note as plain text. DOMParser builds an inert document
// (no scripts run, no images load), and textContent drops the markup.
export function notePreview(item: ZoteroItem): string {
  const doc = new DOMParser().parseFromString(String(item.data.note || ''), 'text/html');
  return (doc.body.textContent || '').trim().split('\n')[0].slice(0, 120);
}

export function fileLabel(item: ZoteroItem): string {
  if (hasStoredFile(item)) {
    const kind = item.data.contentType === 'application/pdf' ? 'PDF' : 'File';
    return `${kind} · ${formatFileSize(item.links?.enclosure?.length)}`;
  }
  if (item.data.linkMode === 'imported_file' || item.data.linkMode === 'imported_url') {
    return 'No file on server';
  }
  return '';
}

// Links into the Zotero desktop app (handled by ZoteroProtocolHandler in the
// client). Item keys are the same on every synced device, so these land on
// the right item as long as it has synced to that computer. "select" shows the
// item in the main window; "open-pdf" opens a PDF in the built-in reader.
export function zoteroAppURL(
  action: 'select' | 'open-pdf',
  library: LibraryContext,
  itemKey: string,
): string {
  const lib = library.type === 'user' ? 'library' : `groups/${library.id}`;
  return `zotero://${action}/${lib}/items/${itemKey}`;
}

// The app can open a PDF from its own local copy, so this doesn't need the
// file to be on the server; only link attachments can't be opened.
export function isPDFAttachment(item: ZoteroItem): boolean {
  return (
    item.data.itemType === 'attachment' &&
    item.data.contentType === 'application/pdf' &&
    item.data.linkMode !== 'linked_url'
  );
}
