<?
/**
 * Temporary read-only tokens that let the self-hosted admin panel open a user's
 * library in the web library (issued by htdocs/admin.php, accepted by
 * ApiController in place of an API key).
 *
 * They live only in memcached, so they expire by themselves and never show up
 * among the user's own API keys.
 */
class Zotero_AdminViewTokens {
	const PREFIX = 'adminview_';
	// Seconds since the last request made with the token
	const LIFETIME = 3600;
	
	
	public static function isToken($key) {
		return is_string($key) && strpos($key, self::PREFIX) === 0;
	}
	
	
	public static function generate() {
		return self::PREFIX . bin2hex(random_bytes(20));
	}
	
	
	/**
	 * Start (or extend) a token's lifetime
	 *
	 * @return bool - False if memcached is disabled or unavailable
	 */
	public static function activate($token, $userID) {
		return (bool) Z_Core::$MC->set($token, (int) $userID, self::LIFETIME);
	}
	
	
	/**
	 * @return int|false - The user whose library the token opens, or false if expired
	 */
	public static function getUserID($token) {
		$userID = Z_Core::$MC->get($token);
		if (!$userID) {
			return false;
		}
		self::activate($token, $userID);
		return (int) $userID;
	}
	
	
	public static function revoke($token) {
		Z_Core::$MC->delete($token);
	}
}
?>
