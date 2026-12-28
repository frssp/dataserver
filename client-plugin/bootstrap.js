/*
 * Points Zotero at a self-hosted sync server: the two hidden prefs the user
 * guide otherwise has people set by hand in the Config Editor. The server
 * fills in API_URL when it serves the plugin (htdocs/zotero-plugin.php).
 * It also keeps files encrypted by corporate DRM software out of file sync.
 *
 * The prefs are user prefs, so they stay set even if Zotero later disables
 * the plugin (e.g. a Zotero version above strict_max_version).
 */
var API_URL = @@API_URL@@;

var ADDON_UNINSTALL = 6;

function setPrefs() {
	Services.prefs.setStringPref("extensions.zotero.api.url", API_URL);
	// The self-hosted server has no streaming (WebSocket) server
	Services.prefs.setBoolPref("extensions.zotero.streaming.enabled", false);
}

/*
 * DRM-encrypted files: the server refuses them (model/DRMFiles.inc.php), but
 * Zotero shows only a generic sync error for that, on every sync, and Zotero 11
 * stops uploading after 5 failures in a row. So skip them here, before the
 * upload. A skipped file stays marked for upload and syncs once it is decrypted.
 *
 * Keep the rules the same as in model/DRMFiles.inc.php.
 */
var DRM_HEAD_LENGTH = 4096;
var DRM_SIGNATURES = {
	"DRMONE": "Fasoo",
	"NASCA DRM FILE": "NASCA",
	"SCDSA00": "SoftCamp",
	"DOCUMENT SAFER": "MarkAny"
};

// `head` is a string with one character per byte
function detectDRM(head, filename, contentType) {
	var start = head.substring(0, 64);
	for (let signature in DRM_SIGNATURES) {
		if (start.includes(signature)) {
			return DRM_SIGNATURES[signature];
		}
	}
	
	var valid;
	if (/\.pdf$/i.test(filename) || contentType == "application/pdf") {
		valid = head.substring(0, 1024).includes("%PDF-");
	}
	else if (/\.(doc|xls|ppt)x?$/i.test(filename)) {
		valid = head.startsWith("PK\x03\x04") || head.startsWith("\xD0\xCF\x11\xE0");
	}
	else {
		return false;
	}
	var binary = /[\x00-\x08\x0E-\x1A\x1C-\x1F]/.test(head) && !/^(\xFF\xFE|\xFE\xFF)/.test(head);
	return !valid && binary ? "unknown" : false;
}

var originalUploadFile = null;
var skippedKeys = new Set();
var skippedNames = [];

async function isDRMFile(item) {
	var path = await item.getFilePathAsync();
	if (!path) {
		return false;
	}
	var bytes = await IOUtils.read(path, { maxBytes: DRM_HEAD_LENGTH });
	var head = Array.from(bytes, b => String.fromCharCode(b)).join("");
	return !!detectDRM(head, PathUtils.filename(path), item.attachmentContentType);
}

// Tell the user once per file and Zotero session, in one popup for the whole sync
function reportSkipped(item) {
	if (skippedKeys.has(item.libraryKey)) {
		return;
	}
	skippedKeys.add(item.libraryKey);
	if (skippedNames.push(item.attachmentFilename) > 1) {
		return;
	}
	setTimeout(() => {
		var names = skippedNames;
		skippedNames = [];
		var ko = Zotero.locale.startsWith("ko");
		var win = new Zotero.ProgressWindow({ closeOnClick: true });
		win.changeHeadline(ko
			? `DRM 문서 ${names.length}개는 동기화하지 않았습니다`
			: `Not synced: ${names.length} DRM-protected file(s)`);
		win.addDescription(names.slice(0, 5).join(", ") + (names.length > 5 ? ", …" : ""));
		win.addDescription(ko
			? "DRM을 해제하면 다음 동기화 때 올라갑니다."
			: "They will sync once the DRM protection is removed.");
		win.show();
		win.startCloseTimer(10000);
	}, 3000);
}

function startSkippingDRMFiles() {
	var mode = Zotero.Sync.Storage.Mode.ZFS.prototype;
	originalUploadFile = mode.uploadFile;
	mode.uploadFile = async function (request) {
		try {
			let item = Zotero.Sync.Storage.Utilities.getItemFromRequest(request);
			if (await isDRMFile(item)) {
				Zotero.debug(`Skipping upload of DRM-encrypted file ${item.libraryKey}`);
				reportSkipped(item);
				return new Zotero.Sync.Storage.Result;
			}
		}
		catch (e) {
			// Upload as usual; the server checks too
			Zotero.logError(e);
		}
		return originalUploadFile.apply(this, arguments);
	};
}

function install() {}

function startup(data, reason) {
	setPrefs();
	try {
		startSkippingDRMFiles();
	}
	catch (e) {
		Zotero.logError(e);
	}
}

function shutdown(data, reason) {
	if (originalUploadFile) {
		Zotero.Sync.Storage.Mode.ZFS.prototype.uploadFile = originalUploadFile;
	}
}

function uninstall(data, reason) {
	// Only a real uninstall goes back to zotero.org, not an update
	if (reason == ADDON_UNINSTALL) {
		Services.prefs.clearUserPref("extensions.zotero.api.url");
		Services.prefs.clearUserPref("extensions.zotero.streaming.enabled");
	}
}
