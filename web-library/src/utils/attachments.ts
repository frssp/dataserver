import type { ZoteroItem } from '../types/zotero';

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
