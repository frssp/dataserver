<?
/*
 * Self-hosted: keeps files encrypted by corporate document-security (DRM)
 * software out of file sync. Such files open only on PCs with the DRM agent.
 *
 * Clients upload straight to the object store, so the server can look at a file
 * only after the upload, when the client registers it. It then answers as if the
 * file was saved, but doesn't keep it, and moves the attachment to the trash if
 * the DRM product is known (see ItemsController). Any error would
 * show up in Zotero as a generic failure on every sync, and Zotero 11 stops
 * uploading after 5 failures in a row.
 */
class Zotero_DRMFiles {
	const HEAD_LENGTH = 4096;
	
	// Text near the start of files encrypted by known products
	private static $signatures = [
		'DRMONE' => 'Fasoo',
		'NASCA DRM FILE' => 'NASCA',
		'SCDSA00' => 'SoftCamp',
		'DOCUMENT SAFER' => 'MarkAny'
	];
	
	/**
	 * Name of the DRM product that encrypted a file, 'unknown' if a PDF or Office
	 * file isn't in its own format, or false if the file looks normal
	 *
	 * Only a named product is certain. An 'unknown' file can also be a damaged one.
	 *
	 * @param string $head - First HEAD_LENGTH bytes of the file
	 */
	public static function detect($head, $filename, $contentType = '') {
		// Encrypted contents are binary. Text can mention a product, and a web page
		// saved as .pdf is broken but not DRM.
		if (!preg_match('/[\x00-\x08\x0E-\x1A\x1C-\x1F]/', $head)
				|| preg_match('/^(\xFF\xFE|\xFE\xFF)/', $head)) {
			return false;
		}
		
		$start = substr($head, 0, 64);
		foreach (self::$signatures as $signature => $product) {
			if (strpos($start, $signature) !== false) {
				return $product;
			}
		}
		
		// Other products: the original format is gone
		$ext = strtolower(pathinfo($filename, PATHINFO_EXTENSION));
		if ($ext == 'pdf' || $contentType == 'application/pdf') {
			// PDF readers accept a header anywhere in the first 1024 bytes
			$valid = strpos(substr($head, 0, 1024), '%PDF-') !== false;
		}
		else if (in_array($ext, ['doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx'])) {
			// ZIP, OLE, or Word and Excel formats from before OLE
			$valid = preg_match(
				'/^(PK\x03\x04|\xD0\xCF\x11\xE0|\xDB\xA5|\x31\xBE|\x09[\x00\x02\x04\x08])/', $head
			);
		}
		else {
			return false;
		}
		return $valid ? false : 'unknown';
	}
	
	/**
	 * Check a file that is already in the object store
	 *
	 * ZIP uploads (web snapshots, attachments with several files) aren't unpacked.
	 */
	public static function detectStored($item, Zotero_StorageFileInfo $info) {
		if ($info->zip) {
			return false;
		}
		$head = Zotero_Storage::getFileStart($info->hash, self::HEAD_LENGTH);
		return self::detect($head, $info->filename, $item->attachmentMIMEType);
	}
	
	/**
	 * Whether the client's DRM-encrypted copy of a file should be overwritten with the
	 * normal file that the item already has on the server
	 *
	 * PDFs only: a Word file edited on a PC with DRM is saved encrypted, and overwriting it
	 * would lose the edits. The DRM product doesn't have to be known: a file without a PDF
	 * header can't be opened, so the normal copy is better even if it's only damaged. Once a day per item, in case the DRM agent encrypts the new copy
	 * right away.
	 *
	 * @param {Array|false} $storedFile - From Zotero_Storage::getLocalFileItemInfo()
	 */
	public static function shouldReplace($item, Zotero_StorageFileInfo $info, $storedFile) {
		if (!$storedFile || $storedFile['zip']
				|| strtolower(pathinfo($info->filename, PATHINFO_EXTENSION)) != 'pdf') {
			return false;
		}
		// Files stored before the DRM check existed can be encrypted themselves
		$head = Zotero_Storage::getFileStart($storedFile['hash'], 1024);
		if (strpos($head, '%PDF-') === false || self::detect($head, $storedFile['filename'])) {
			return false;
		}
		$cacheKey = "drmFileReplaced_" . $item->id;
		if (Z_Core::$MC->get($cacheKey)) {
			return false;
		}
		Z_Core::$MC->set($cacheKey, 1, 86400);
		return true;
	}
}
