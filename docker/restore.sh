#!/bin/sh
# Restore a backup made by ./backup.sh. REPLACES all current data.
#
# Run from the docker/ directory with the stack up (on a new server: copy
# docker/.env, then `docker compose --profile files up -d` first):
#
#   ./restore.sh backups/20261225-030000 --yes
#
# Restores the zotero_* databases, and the Garage volumes if the backup has
# them, then restarts memcached so no stale cache is served.
set -eu

cd "$(dirname "$0")"

src="${1:-}"
if [ -z "$src" ] || [ ! -f "$src/mysql.sql.gz" ]; then
	echo "Usage: $0 <backup dir> --yes" >&2
	echo "       (the directory must contain mysql.sql.gz)" >&2
	exit 1
fi
if [ "${2:-}" != "--yes" ]; then
	echo "This replaces ALL databases and stored files with the backup in $src." >&2
	echo "Re-run with --yes to continue." >&2
	exit 1
fi
src="$(cd "$src" && pwd)"

# Same settings helper as backup.sh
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
MYSQL_CONTAINER="${MYSQL_CONTAINER:-}"
GARAGE_CONTAINER="${GARAGE_CONTAINER:-}"
MEMCACHED_CONTAINER="${MEMCACHED_CONTAINER:-}"
HELPER_IMAGE="${HELPER_IMAGE:-alpine:3}"

[ -n "$MYSQL_CONTAINER" ] || MYSQL_CONTAINER=$(docker compose ps -q mysql)
[ -n "$MYSQL_CONTAINER" ] || { echo "ERROR: the mysql service isn't running." >&2; exit 1; }
[ -n "$GARAGE_CONTAINER" ] || GARAGE_CONTAINER=$(docker compose ps -aq garage 2>/dev/null || true)
[ -n "$MEMCACHED_CONTAINER" ] || MEMCACHED_CONTAINER=$(docker compose ps -q memcached 2>/dev/null || true)

# 1. MySQL (the dump drops and recreates each zotero_* database)
echo "Restoring MySQL from $src/mysql.sql.gz"
gunzip -c "$src/mysql.sql.gz" \
	| docker exec -i -e MYSQL_PWD="$MYSQL_ROOT_PASSWORD" "$MYSQL_CONTAINER" mysql -uroot

# 2. Garage
if [ -f "$src/garage-meta.tar.gz" ]; then
	if [ -z "$GARAGE_CONTAINER" ]; then
		echo "ERROR: the backup has Garage files but no garage container exists." >&2
		echo "       Start it with: docker compose --profile files up -d garage" >&2
		exit 1
	fi
	echo "Restoring Garage volumes"
	docker stop "$GARAGE_CONTAINER" > /dev/null
	docker run --rm --volumes-from "$GARAGE_CONTAINER" -v "$src:/backup:ro" "$HELPER_IMAGE" sh -ec '
		find /var/lib/garage/meta /var/lib/garage/data -mindepth 1 -delete
		tar xzf /backup/garage-meta.tar.gz -C /var/lib/garage/meta
		tar xf /backup/garage-data.tar -C /var/lib/garage/data
		cd /var/lib/garage/meta
		snap="snapshots/$(ls -1 snapshots | sort | tail -n 1)"
		if [ -d "$snap" ]; then cp "$snap/db.sqlite" db.sqlite; else cp "$snap" db.sqlite; fi'
	docker start "$GARAGE_CONTAINER" > /dev/null
fi

# 3. Drop cached data that predates the restore
if [ -n "$MEMCACHED_CONTAINER" ]; then
	docker restart "$MEMCACHED_CONTAINER" > /dev/null
fi

echo "Done. Check with: python3 test-file-sync.py <server URL> <userID> <apiKey>"
