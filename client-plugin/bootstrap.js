/*
 * Points Zotero at a self-hosted sync server: the two hidden prefs the user
 * guide otherwise has people set by hand in the Config Editor. The server
 * fills in API_URL when it serves the plugin (htdocs/zotero-plugin.php).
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

function install() {}

function startup(data, reason) {
	setPrefs();
}

function shutdown(data, reason) {}

function uninstall(data, reason) {
	// Only a real uninstall goes back to zotero.org, not an update
	if (reason == ADDON_UNINSTALL) {
		Services.prefs.clearUserPref("extensions.zotero.api.url");
		Services.prefs.clearUserPref("extensions.zotero.streaming.enabled");
	}
}
