<?
/*
 * Self-hosted: keeps files encrypted by corporate document-security (DRM)
 * software out of file sync. Such files open only on PCs with the DRM agent.
 *
 * Clients upload straight to the object store, so the server can look at a file
 * only after the upload, when the client registers it. The Zotero plugin
 * (client-plugin/bootstrap.js) applies the same rules before uploading: keep
 * the two in sync, and bump RULES_VERSION when they change.
 */
class Zotero_DRMFiles {
	// Part of the cache key, so files rejected under older rules are checked again
	const RULES_VERSION = 1;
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
	 * @param string $head - First HEAD_LENGTH bytes of the file
	 */
	public static function detect($head, $filename, $contentType = '') {
		$start = substr($head, 0, 64);
		foreach (self::$signatures as $signature => $product) {
			if (strpos($start, $signature) !== false) {
				return $product;
			}
		}
		
		// Other products: the original format is gone and the contents are binary.
		// Text is left alone, since a web page saved as .pdf is broken but not DRM.
		$ext = strtolower(pathinfo($filename, PATHINFO_EXTENSION));
		if ($ext == 'pdf' || $contentType == 'application/pdf') {
			// PDF readers accept a header anywhere in the first 1024 bytes
			$valid = strpos(substr($head, 0, 1024), '%PDF-') !== false;
		}
		else if (in_array($ext, ['doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx'])) {
			$valid = strpos($head, "PK\x03\x04") === 0 || strpos($head, "\xD0\xCF\x11\xE0") === 0;
		}
		else {
			return false;
		}
		$binary = preg_match('/[\x00-\x08\x0E-\x1A\x1C-\x1F]/', $head)
			&& !preg_match('/^(\xFF\xFE|\xFE\xFF)/', $head);
		return !$valid && $binary ? 'unknown' : false;
	}
	
	/**
	 * Check a file that is already in the object store
	 *
	 * ZIP uploads (attachments with several files) aren't unpacked. The plugin
	 * checks those before they are zipped.
	 */
	public static function detectStored($item, Zotero_StorageFileInfo $info) {
		if ($info->zip) {
			return false;
		}
		$head = Zotero_Storage::getFileStart($info->hash, self::HEAD_LENGTH);
		return self::detect($head, $info->filename, $item->attachmentMIMEType);
	}
	
	// Remember rejected files, so that a client that keeps retrying is refused
	// before it uploads the whole file again
	public static function isKnown($hash) {
		return Z_Core::$MC->get(self::cacheKey($hash));
	}
	
	public static function remember($hash, $product) {
		Z_Core::$MC->set(self::cacheKey($hash), $product, 86400 * 30);
	}
	
	private static function cacheKey($hash) {
		return "drmFile_" . self::RULES_VERSION . "_" . $hash;
	}
}
