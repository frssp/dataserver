<?
/*
 * Self-hosted file storage helpers (quota, group file permissions).
 * Shared by htdocs/admin.php, htdocs/account.php and admin/manage.
 */

// Z_ERROR_* codes thrown by Zotero_Storage (normally loaded by ApiController)
require_once(dirname(__DIR__) . '/model/Error.inc.php');

function fileSyncEnabled() {
	return !empty(Z_CONFIG::$S3_BUCKET);
}

// Default fileEditing for a new group: members can sync files when file sync
// is enabled. PublicOpen groups can't have file storage (Zotero_Group rule).
function defaultGroupFileEditing($type) {
	return (fileSyncEnabled() && $type !== 'PublicOpen') ? 'members' : 'none';
}

// Apply type/fileEditing changes to a Zotero_Group (type must be set first).
// A PublicOpen group can't store files, so switching to it turns file editing off.
function applyGroupTypeAndFileEditing(Zotero_Group $group, $type, $fileEditing) {
	if ($type !== null) $group->type = $type;
	if ($group->type === 'PublicOpen') {
		if ($fileEditing !== null && $fileEditing !== 'none') {
			throw new Exception("File editing can't be enabled for a public group with open membership.", 400);
		}
		$group->fileEditing = 'none';
		return;
	}
	if ($fileEditing !== null) {
		if (!in_array($fileEditing, ['none', 'admins', 'members'], true)) {
			throw new Exception("Invalid fileEditing '$fileEditing'.", 400);
		}
		$group->fileEditing = $fileEditing;
	}
}

// Storage usage and quota in MB for a user (group files count against the owner)
function storageInfo($userID) {
	$usage = Zotero_Storage::getUserUsage($userID, 'mb', true);
	$values = Zotero_Storage::getUserValues($userID);
	return [
		'usageMB' => (float) $usage['total'],
		'quotaMB' => (int) Zotero_Storage::getEffectiveUserQuota($userID),
		'customQuota' => $values ? (int) $values['quota'] : null,
		'defaultQuotaMB' => Zotero_Storage::getDefaultQuota(),
	];
}
?>
