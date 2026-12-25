#!/bin/sh
set -eu

cd /var/www/dataserver

# Escape '\', '|' and '&' for safe use as a sed replacement (delimiter is '|')
esc() { printf '%s' "$1" | sed -e 's/[\\|&]/\\&/g'; }

# Install composer dependencies if needed
if [ ! -f vendor/autoload.php ]; then
    echo "Installing composer dependencies..."
    composer install --no-dev --no-interaction
fi

# Generate config files if missing (both are .gitignored)
# Values come from env vars set in docker-compose.yml; sensible defaults if unset.
ZOTERO_BASE_URL="${ZOTERO_BASE_URL:-http://localhost:8080/}"
ZOTERO_API_SUPER_USERNAME="${ZOTERO_API_SUPER_USERNAME:-admin}"
ZOTERO_API_SUPER_PASSWORD="${ZOTERO_API_SUPER_PASSWORD:-admin}"
ZOTERO_AUTH_SALT="${ZOTERO_AUTH_SALT:-zotero_self_hosted_salt}"
# Must match the 'zotero' user created by docker/init-db/00-create-databases.sql.
# If you change it in .env, also change the MySQL user's password.
ZOTERO_DB_PASSWORD="${ZOTERO_DB_PASSWORD:-zotero_app_pw}"
export ZOTERO_DB_PASSWORD
# File/PDF sync storage (optional). Leave ZOTERO_S3_BUCKET empty for metadata-only.
ZOTERO_S3_BUCKET="${ZOTERO_S3_BUCKET:-}"
# Full-text content synced by clients (extracted PDF text). Defaults to <bucket>-fulltext.
ZOTERO_S3_BUCKET_FULLTEXT="${ZOTERO_S3_BUCKET_FULLTEXT:-${ZOTERO_S3_BUCKET:+${ZOTERO_S3_BUCKET}-fulltext}}"
ZOTERO_S3_ENDPOINT="${ZOTERO_S3_ENDPOINT:-http://garage:3900}"
ZOTERO_S3_PUBLIC_ENDPOINT="${ZOTERO_S3_PUBLIC_ENDPOINT:-}"
ZOTERO_S3_REGION="${ZOTERO_S3_REGION:-garage}"
ZOTERO_S3_ACCESS_KEY="${ZOTERO_S3_ACCESS_KEY:-dummy}"
ZOTERO_S3_SECRET_KEY="${ZOTERO_S3_SECRET_KEY:-dummy}"
# Default per-user file storage quota in MB (10 GB)
ZOTERO_STORAGE_DEFAULT_QUOTA="${ZOTERO_STORAGE_DEFAULT_QUOTA:-10240}"
case "$ZOTERO_STORAGE_DEFAULT_QUOTA" in
    ''|*[!0-9]*)
        echo "WARNING: ZOTERO_STORAGE_DEFAULT_QUOTA='$ZOTERO_STORAGE_DEFAULT_QUOTA' is not a number of MB; using 10240."
        ZOTERO_STORAGE_DEFAULT_QUOTA=10240 ;;
esac

if [ ! -f include/config/config.inc.php ]; then
    echo "Generating include/config/config.inc.php from docker template..."
    sed -e "s|@@BASE_URL@@|$(esc "$ZOTERO_BASE_URL")|g" \
        -e "s|@@SUPER_USERNAME@@|$(esc "$ZOTERO_API_SUPER_USERNAME")|g" \
        -e "s|@@SUPER_PASSWORD@@|$(esc "$ZOTERO_API_SUPER_PASSWORD")|g" \
        -e "s|@@AUTH_SALT@@|$(esc "$ZOTERO_AUTH_SALT")|g" \
        -e "s|@@S3_BUCKET@@|$(esc "$ZOTERO_S3_BUCKET")|g" \
        -e "s|@@S3_BUCKET_FULLTEXT@@|$(esc "$ZOTERO_S3_BUCKET_FULLTEXT")|g" \
        -e "s|@@S3_ENDPOINT@@|$(esc "$ZOTERO_S3_ENDPOINT")|g" \
        -e "s|@@S3_PUBLIC_ENDPOINT@@|$(esc "$ZOTERO_S3_PUBLIC_ENDPOINT")|g" \
        -e "s|@@S3_REGION@@|$(esc "$ZOTERO_S3_REGION")|g" \
        -e "s|@@S3_ACCESS_KEY@@|$(esc "$ZOTERO_S3_ACCESS_KEY")|g" \
        -e "s|@@S3_SECRET_KEY@@|$(esc "$ZOTERO_S3_SECRET_KEY")|g" \
        -e "s|@@STORAGE_DEFAULT_QUOTA@@|$ZOTERO_STORAGE_DEFAULT_QUOTA|g" \
        docker/config.inc.php.template > include/config/config.inc.php
else
    # admin.php can rewrite the super-password inside config.inc.php without
    # touching .env; detect the drift so a future regeneration doesn't
    # silently revert the password.
    config_pw=$(php -r 'include "include/config/config.inc.php"; echo Z_CONFIG::$API_SUPER_PASSWORD;' 2>/dev/null || true)
    if [ -n "$config_pw" ] && [ "$config_pw" != "$ZOTERO_API_SUPER_PASSWORD" ]; then
        echo "WARNING: \$API_SUPER_PASSWORD in include/config/config.inc.php differs from"
        echo "         ZOTERO_API_SUPER_PASSWORD in the environment (docker/.env)."
        echo "         The config file wins while it exists, but regenerating it would"
        echo "         silently revert the password. Update docker/.env to match."
    fi
    # Likewise, S3 settings in .env have no effect until the config is regenerated
    config_bucket=$(php -r 'include "include/config/config.inc.php"; echo Z_CONFIG::$S3_BUCKET;' 2>/dev/null || true)
    if [ "$config_bucket" != "$ZOTERO_S3_BUCKET" ]; then
        echo "WARNING: \$S3_BUCKET in include/config/config.inc.php ('$config_bucket') differs from"
        echo "         ZOTERO_S3_BUCKET in the environment ('$ZOTERO_S3_BUCKET'). The config file wins,"
        echo "         so file sync settings in docker/.env are NOT active. Regenerate"
        echo "         config.inc.php to apply them (see SELF_HOSTED_GUIDE.md section 11)."
    fi
fi

# Warn about insecure defaults (whether or not the config file existed)
case "$ZOTERO_BASE_URL" in
    *localhost*|*127.0.0.1*)
        echo "WARNING: ZOTERO_BASE_URL is '$ZOTERO_BASE_URL'. Zotero clients on other machines"
        echo "         will try to open this URL during sign-in and fail. Set ZOTERO_BASE_URL"
        echo "         in docker-compose.yml to a URL reachable from client machines." ;;
esac
if [ "$ZOTERO_API_SUPER_PASSWORD" = "admin" ]; then
    echo "WARNING: Using default super-user password 'admin'. Set ZOTERO_API_SUPER_PASSWORD."
fi
if [ -n "$ZOTERO_S3_BUCKET" ]; then
    case "$ZOTERO_S3_PUBLIC_ENDPOINT" in
        ""|*localhost*|*127.0.0.1*)
            echo "WARNING: File sync is enabled but ZOTERO_S3_PUBLIC_ENDPOINT is '$ZOTERO_S3_PUBLIC_ENDPOINT'."
            echo "         Zotero clients upload/download files directly to this address, so it"
            echo "         must be reachable from client machines (e.g. http://192.168.1.10:3900)." ;;
    esac
fi
if [ "$ZOTERO_AUTH_SALT" = "zotero_self_hosted_salt" ]; then
    echo "WARNING: Using default AUTH_SALT. Set ZOTERO_AUTH_SALT to a random secret."
fi

if [ ! -f include/config/dbconnect.inc.php ]; then
    echo "Creating include/config/dbconnect.inc.php for docker..."
    sed -e "s|@@DB_PASSWORD@@|$(esc "$ZOTERO_DB_PASSWORD")|g" \
        > include/config/dbconnect.inc.php <<'EOCFG'
<?
function Zotero_DBConnectAuth($db) {
	$charset = '';

	if ($db == 'master') {
		$host = 'mysql';
		$port = 3306;
		$replicas = [];
		$db = 'zotero_master';
		$user = 'zotero';
		$pass = '@@DB_PASSWORD@@';
		$state = 'up';
	}
	else if ($db == 'shard') {
		$host = false;
		$port = false;
		$db = false;
		$user = 'zotero';
		$pass = '@@DB_PASSWORD@@';
	}
	else if ($db == 'id1' || $db == 'id2') {
		$host = 'mysql';
		$port = 3306;
		$db = 'zotero_ids';
		$user = 'zotero';
		$pass = '@@DB_PASSWORD@@';
	}
	else if ($db == 'www1' || $db == 'www2') {
		$host = 'mysql';
		$port = 3306;
		$db = 'zotero_www_dev';
		$user = 'zotero';
		$pass = '@@DB_PASSWORD@@';
	}
	else {
		throw new Exception("Invalid db '$db'");
	}
	return [
		'host' => $host,
		'replicas' => !empty($replicas) ? $replicas : [],
		'port' => $port,
		'db' => $db,
		'user' => $user,
		'pass' => $pass,
		'charset' => $charset,
		'state' => !empty($state) ? $state : 'up'
	];
}
?>
EOCFG
fi

# Initialize git submodule if needed
if [ ! -f htdocs/zotero-schema/schema.json ]; then
    echo "Initializing zotero-schema submodule..."
    git submodule update --init htdocs/zotero-schema 2>/dev/null || \
        echo "WARNING: Could not init submodule. Clone it manually if needed."
fi

# Ensure tmp directory is writable
mkdir -p tmp
chmod 777 tmp

# Wait for MySQL to be ready before running schema update
echo "Waiting for MySQL..."
max_wait=30
waited=0
while ! php -r 'new mysqli("mysql", "zotero", getenv("ZOTERO_DB_PASSWORD"), "zotero_master");' 2>/dev/null; do
    sleep 1
    waited=$((waited + 1))
    if [ "$waited" -ge "$max_wait" ]; then
        echo "WARNING: MySQL not ready after ${max_wait}s, skipping schema update."
        break
    fi
done

# Run schema update if MySQL is ready
if [ "$waited" -lt "$max_wait" ]; then
    echo "Running schema update..."
    cd /var/www/dataserver/admin && php schema_update 2>&1 || echo "WARNING: schema_update failed (may already be up to date)."
    cd /var/www/dataserver
fi

exec php-fpm
