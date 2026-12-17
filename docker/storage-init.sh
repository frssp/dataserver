#!/bin/sh
# One-time setup of the Garage object store used for attachment/PDF file sync.
#
# Run from the docker/ directory after `docker compose --profile files up -d`:
#
#   ./storage-init.sh
#
# Safe to re-run: every step is skipped if already done.
# Reads ZOTERO_S3_BUCKET, ZOTERO_S3_ACCESS_KEY, ZOTERO_S3_SECRET_KEY and
# GARAGE_CAPACITY from docker/.env (or the environment).
set -eu

cd "$(dirname "$0")"
if [ -f .env ]; then
	# shellcheck disable=SC1091
	set -a; . ./.env; set +a
fi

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

# 3. Bucket + permissions
if garage bucket info "$ZOTERO_S3_BUCKET" >/dev/null 2>&1; then
	echo "Bucket '$ZOTERO_S3_BUCKET' already exists."
else
	echo "Creating bucket '$ZOTERO_S3_BUCKET'..."
	garage bucket create "$ZOTERO_S3_BUCKET"
fi
garage bucket allow --read --write --owner "$ZOTERO_S3_BUCKET" --key "$ZOTERO_S3_ACCESS_KEY" >/dev/null
echo "Done. Bucket '$ZOTERO_S3_BUCKET' is writable with key $ZOTERO_S3_ACCESS_KEY."
