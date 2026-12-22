#!/usr/bin/env bash
# =============================================================================
# MASTAZON — резервная копия базы PostgreSQL 19.
#
#   sudo bash deploy/backup-db.sh                 # в /var/backups/mastazon
#   sudo bash deploy/backup-db.sh /mnt/backups    # свой каталог
#
# Формат: custom-format pg_dump (-Fc), восстановление через pg_restore.
# Хранит последние 14 копий (RETENTION_DAYS).
#
# Ежедневный запуск в 03:15 (crontab -e у root):
#   15 3 * * * bash /var/www/mastazon/deploy/backup-db.sh >/var/log/mastazon-backup.log 2>&1
# =============================================================================
set -Eeuo pipefail

BACKUP_DIR="${1:-/var/backups/mastazon}"
RETENTION_DAYS="${RETENTION_DAYS:-14}"
DB_NAME="${DB_NAME:-mastazon}"
PG_BIN="/usr/pgsql-19/bin"
STAMP="$(date +%Y%m%d-%H%M%S)"
OUT="${BACKUP_DIR}/${DB_NAME}-${STAMP}.dump"

log() { printf '[mastazon:backup] %s\n' "$*"; }
die() { printf '[mastazon:backup:error] %s\n' "$*" >&2; exit 1; }

[[ "${EUID}" -eq 0 ]] || die "Запустите через sudo"
install -d -o postgres -g postgres -m 0700 "${BACKUP_DIR}"

log "pg_dump ${DB_NAME} -> ${OUT}"
sudo -u postgres "${PG_BIN}/pg_dump" -Fc --no-owner --no-acl -d "${DB_NAME}" -f "${OUT}"
chown postgres:postgres "${OUT}"
chmod 0600 "${OUT}"

log "Удаляем копии старше ${RETENTION_DAYS} дней..."
find "${BACKUP_DIR}" -maxdepth 1 -name "${DB_NAME}-*.dump" -mtime "+${RETENTION_DAYS}" -print -delete || true

log "Готово: $(du -h "${OUT}" | awk '{print $1}')"
