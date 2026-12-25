#!/bin/sh
# Back up the Zotero dataserver: all MySQL databases and, if file sync is on,
# the Garage object store (attachment/PDF files).
#
# Run from the docker/ directory while the stack is up:
#
#   ./backup.sh                 # writes backups/<timestamp>/
#   ./backup.sh /mnt/nas/zotero # writes /mnt/nas/zotero/<timestamp>/
#
# Output:
#   mysql.sql.gz       all zotero_* databases (consistent, taken without locking)
#   garage-meta.tar.gz Garage metadata (from a fresh `garage meta snapshot`)
#   garage-data.tar    Garage data blocks (already compressed by Garage)
#
# The database is dumped first and the files second. Files are never changed
# in place, so files that are newer than the dump only waste space after a
# restore; the reverse would leave items whose file is missing. Don't run
# `storage_purge --delete` during a backup.
#
# Restore with ./restore.sh <backup dir>. Reads MYSQL_ROOT_PASSWORD from the
# environment or docker/.env.
set -eu

cd "$(dirname "$0")"

# Print a setting from the environment, else from .env (parsed like
# docker compose does, not sourced; see storage-init.sh)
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

MYSQL_ROOT_PASSWORD=$(setting MYSQL_ROOT_PASSWORD)
MYSQL_ROOT_PASSWORD="${MYSQL_ROOT_PASSWORD:-zotero_root_pw}"
# Container names can be overridden for setups not run by docker compose
MYSQL_CONTAINER="${MYSQL_CONTAINER:-}"
GARAGE_CONTAINER="${GARAGE_CONTAINER:-}"
# Small image used to read the Garage volumes (the Garage image has no shell)
HELPER_IMAGE="${HELPER_IMAGE:-alpine:3}"

if [ -z "$MYSQL_CONTAINER" ]; then
	MYSQL_CONTAINER=$(docker compose ps -q mysql)
	[ -n "$MYSQL_CONTAINER" ] || { echo "ERROR: the mysql service isn't running." >&2; exit 1; }
fi
if [ -z "$GARAGE_CONTAINER" ]; then
	GARAGE_CONTAINER=$(docker compose ps -q garage 2>/dev/null || true)
fi

dest_root="${1:-backups}"
mkdir -p "$dest_root"
dest="$(cd "$dest_root" && pwd)/$(date -u +%Y%m%d-%H%M%S)"
mkdir "$dest"
echo "Backing up to $dest"

# 1. MySQL
dbs=$(docker exec -e MYSQL_PWD="$MYSQL_ROOT_PASSWORD" "$MYSQL_CONTAINER" \
	mysql -uroot -N -e "SHOW DATABASES LIKE 'zotero\_%'" | tr '\n' ' ')
[ -n "$dbs" ] || { echo "ERROR: no zotero_* databases found." >&2; exit 1; }
echo "  MySQL: $dbs"
# shellcheck disable=SC2086 # $dbs is a list of database names
docker exec -e MYSQL_PWD="$MYSQL_ROOT_PASSWORD" "$MYSQL_CONTAINER" \
	mysqldump -uroot --single-transaction --routines --triggers --events \
	--add-drop-database --databases $dbs | gzip > "$dest/mysql.sql.gz"

# 2. Garage (only when file sync is enabled)
if [ -n "$GARAGE_CONTAINER" ]; then
	echo "  Garage: metadata snapshot + data"
	docker exec "$GARAGE_CONTAINER" /garage meta snapshot > /dev/null 2>&1
	# Keep only the newest snapshot of the metadata db; skip the live db files
	docker run --rm --volumes-from "$GARAGE_CONTAINER" -v "$dest:/backup" "$HELPER_IMAGE" sh -ec '
		cd /var/lib/garage/meta
		snap=$(ls -1 snapshots | sort | tail -n 1)
		tar czf /backup/garage-meta.tar.gz --exclude "./db.sqlite*" --exclude ./snapshots . "snapshots/$snap"
		tar cf /backup/garage-data.tar -C /var/lib/garage/data .'
else
	echo "  Garage: not running, skipped (file sync off)"
fi

ls -l "$dest"
echo "Done. Keep a copy of docker/.env with the backups: it holds the passwords and S3 keys."
