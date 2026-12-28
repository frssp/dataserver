<?php
/*
 * Serves the Zotero desktop plugin that points Zotero at this server
 * (client-plugin/), with this server's address filled in from
 * Z_CONFIG::$API_BASE_URI (ZOTERO_BASE_URL in docker/.env).
 *
 *   GET /zotero-plugin.php           the .xpi (install via Tools → Plugins)
 *   GET /zotero-plugin.php?updates   update manifest for Zotero's add-on updater
 *
 * The .xpi is a plain zip, written here without the PHP zip extension
 * (entries are stored uncompressed; the files are tiny).
 */

require_once(dirname(__DIR__) . "/include/config/config.inc.php");

// Bump when client-plugin/ changes, so installed copies update themselves
$version = '1.0.0';

$apiURL = rtrim(Z_CONFIG::$API_BASE_URI, '/') . '/';
$self = $apiURL . 'zotero-plugin.php';
$addonID = 'selfhosted-server@zotero-dataserver';
// Zotero requires an update_url, and disables plugins whose update_url isn't
// HTTPS. On an http-only server the update check then just fails quietly;
// once the server has HTTPS, installed copies update themselves.
$updateURL = preg_replace('#^http://#', 'https://', $self) . '?updates';

function buildXpi($src, $version, $apiURL, $updateURL) {
	$json = function ($v) { return json_encode($v, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE); };
	$files = [
		'manifest.json' => strtr(file_get_contents("$src/manifest.json"), [
			'@@VERSION@@' => $version,
			'@@API_URL_TEXT@@' => trim($json($apiURL), '"'),
			'@@UPDATE_URL@@' => $json($updateURL),
		]),
		'bootstrap.js' => strtr(file_get_contents("$src/bootstrap.js"), [
			'@@API_URL@@' => $json($apiURL),
		]),
	];
	// Minimal zip writer: stored entries, fixed 1980-01-01 timestamp, so the
	// same settings always give the same bytes (update_hash relies on it)
	$zip = '';
	$central = '';
	foreach ($files as $name => $data) {
		$crc = crc32($data);
		$len = strlen($data);
		$offset = strlen($zip);
		$zip .= pack('VvvvvvVVVvv', 0x04034b50, 20, 0, 0, 0, 0x21, $crc, $len, $len, strlen($name), 0) . $name . $data;
		$central .= pack('VvvvvvvVVVvvvvvVV', 0x02014b50, 20, 20, 0, 0, 0, 0x21, $crc, $len, $len, strlen($name), 0, 0, 0, 0, 0, $offset) . $name;
	}
	return $zip . $central . pack('VvvvvVVv', 0x06054b50, 0, 0, count($files), count($files), strlen($central), strlen($zip), 0);
}

$xpi = buildXpi(dirname(__DIR__) . '/client-plugin', $version, $apiURL, $updateURL);

if (isset($_GET['updates'])) {
	header('Content-Type: application/json');
	header('Cache-Control: no-cache');
	echo json_encode([
		'addons' => [
			$addonID => [
				'updates' => [[
					'version' => $version,
					'update_link' => $self,
					// Lets Zotero accept the download even over http
					'update_hash' => 'sha256:' . hash('sha256', $xpi),
					'applications' => ['zotero' => ['strict_min_version' => '6.999']],
				]],
			],
		],
	], JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES);
	exit;
}

// Not application/x-xpinstall: Firefox would try to install it as a Firefox add-on
header('Content-Type: application/octet-stream');
header('Content-Disposition: attachment; filename="zotero-selfhosted-server.xpi"');
header('Content-Length: ' . strlen($xpi));
header('Cache-Control: no-cache');
echo $xpi;
