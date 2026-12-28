#!/bin/sh
# One-time setup of the Garage object store used for attachment/PDF file sync.
#
# Run from the docker/ directory after `docker compose --profile files up -d`:
#
#   ./storage-init.sh
#
# Safe to re-run: every step is skipped if already done.
# Reads ZOTERO_S3_BUCKET, ZOTERO_S3_ACCESS_KEY, ZOTERO_S3_SECRET_KEY and
# GARAGE_CAPACITY from the environment or docker/.env.
set -eu

cd "$(dirname "$0")"

# Print a setting from the environment, else from .env. The file is parsed the
# way docker compose reads it, not sourced: other values in it (passwords) may
# contain characters that are shell syntax.
setting() {
	eval "value=\${$1:-}"
	if [ -z "$value" ] && [ -f .env ]; then
		value=$(tr -d '\r' < .env \
			| sed -n "s/^[[:space:]]*\(export[[:space:]]\{1,\}\)\{0,1\}$1[[:space:]]*=[[:space:]]*//p" \
			| tail -n 1 \
			| sed -e "s/^'\([^']*\)'.*/\1/;t" -e 's/^"\([^"]*\)".*/\1/;t' \
				-e 's/^#.*//' -e 's/[[:space:]]\{1,\}#.*//' -e 's/[[:space:]]*$//')
	fi
	printf '%s' "$value"
}

ZOTERO_S3_BUCKET=$(setting ZOTERO_S3_BUCKET)
ZOTERO_S3_BUCKET_FULLTEXT=$(setting ZOTERO_S3_BUCKET_FULLTEXT)
ZOTERO_S3_ACCESS_KEY=$(setting ZOTERO_S3_ACCESS_KEY)
ZOTERO_S3_SECRET_KEY=$(setting ZOTERO_S3_SECRET_KEY)
GARAGE_CAPACITY=$(setting GARAGE_CAPACITY)

: "${ZOTERO_S3_BUCKET:?Set ZOTERO_S3_BUCKET in docker/.env}"
: "${ZOTERO_S3_ACCESS_KEY:?Set ZOTERO_S3_ACCESS_KEY in docker/.env}"
: "${ZOTERO_S3_SECRET_KEY:?Set ZOTERO_S3_SECRET_KEY in docker/.env}"
GARAGE_CAPACITY="${GARAGE_CAPACITY:-100G}"
GARAGE_CONTAINER="${GARAGE_CONTAINER:-}"

if [ -n "$GARAGE_CONTAINER" ]; then
	garage() { docker exec "$GARAGE_CONTAINER" /garage "$@"; }
else
	garage() { docker compose exec -T garage /garage "$@"; }
fi

echo "Waiting for Garage..."
i=0
until garage status >/dev/null 2>&1; do
	i=$((i + 1))
	if [ "$i" -ge 30 ]; then
		echo "ERROR: Garage is not responding. Is the 'garage' service running?" >&2
		echo "       docker compose --profile files up -d" >&2
		exit 1
	fi
	sleep 1
done

# 1. Cluster layout (single node)
if garage status 2>/dev/null | grep -q "NO ROLE ASSIGNED"; then
	node_id=$(garage node id -q | cut -d@ -f1)
	echo "Assigning layout (capacity $GARAGE_CAPACITY)..."
	garage layout assign -z dc1 -c "$GARAGE_CAPACITY" "$node_id"
	garage layout apply --version 1
else
	echo "Layout already applied."
fi

# 2. Access key used by the dataserver
if garage key info "$ZOTERO_S3_ACCESS_KEY" >/dev/null 2>&1; then
	echo "Access key already exists."
else
	echo "Importing access key..."
	garage key import --yes -n zotero-dataserver "$ZOTERO_S3_ACCESS_KEY" "$ZOTERO_S3_SECRET_KEY"
fi

# 3. Buckets + permissions: attachment files, and full-text content
# (ZOTERO_S3_BUCKET_FULLTEXT defaults to <bucket>-fulltext, as in entrypoint.sh)
ZOTERO_S3_BUCKET_FULLTEXT="${ZOTERO_S3_BUCKET_FULLTEXT:-${ZOTERO_S3_BUCKET}-fulltext}"
for bucket in "$ZOTERO_S3_BUCKET" "$ZOTERO_S3_BUCKET_FULLTEXT"; do
	if garage bucket info "$bucket" >/dev/null 2>&1; then
		echo "Bucket '$bucket' already exists."
	else
		echo "Creating bucket '$bucket'..."
		garage bucket create "$bucket"
	fi
	garage bucket allow --read --write --owner "$bucket" --key "$ZOTERO_S3_ACCESS_KEY" >/dev/null
done
# Let the web library's PDF viewer read files from its signed URLs (CORS).
# Needs php-fpm running with a config.inc.php that has the S3 settings.
PHP_CONTAINER="${PHP_CONTAINER:-}"
if [ -n "$PHP_CONTAINER" ]; then
	php_cli() { docker exec "$PHP_CONTAINER" php "$@"; }
else
	php_cli() { docker compose exec -T php-fpm php "$@"; }
fi
if ! php_cli admin/storage_cors 2>/dev/null; then
	# Usual on first setup: config.inc.php doesn't have the S3 settings yet
	echo "NOTE: CORS not set yet. After regenerating config.inc.php, run:"
	echo "      docker compose exec php-fpm php admin/storage_cors"
	echo "      (lets the web library show PDFs)"
fi

echo "Done. Buckets '$ZOTERO_S3_BUCKET' and '$ZOTERO_S3_BUCKET_FULLTEXT' are writable with key $ZOTERO_S3_ACCESS_KEY."
