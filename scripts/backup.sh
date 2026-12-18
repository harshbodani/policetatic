#!/bin/sh
# Backs up the database AND the encryption key. One without the other is useless.
#   ./scripts/backup.sh [output-folder]
set -eu
OUT="${1:-backups}/$(date +%Y%m%d-%H%M%S)"
mkdir -p "$OUT"
docker compose exec -T db pg_dump -U ebeat -Fc ebeat > "$OUT/ebeat.dump"
docker compose cp server:/app/data/. "$OUT/appdata"
chmod -R go-rwx "$OUT"
echo "Saved to $OUT. Keep it somewhere separate from this server."
echo "Restore: docker compose exec -T db pg_restore -U ebeat -d ebeat --clean < $OUT/ebeat.dump  (then copy appdata back into the server volume)"
