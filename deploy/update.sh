#!/usr/bin/env bash
# =============================================================================
# MASTAZON — обновление уже установленного приложения.
#
# Сценарий:
#   1. загрузить новый архив на сервер и распаковать поверх каталога приложения:
#        sudo tar -xzf mastazon-<version>.tar.gz -C /var/www/mastazon --strip-components=1
#   2. запустить:
#        sudo bash /var/www/mastazon/deploy/update.sh
#
# Скрипт: ставит зависимости, докатывает схему (идемпотентно),
# перезапускает сервисы и проверяет health.
# =============================================================================
set -Eeuo pipefail

APP_DIR="${1:-/var/www/mastazon}"
APP_USER="mastazon"

log()  { printf '\033[1;36m[mastazon:update]\033[0m %s\n' "$*"; }
die()  { printf '\033[1;31m[mastazon:update:error]\033[0m %s\n' "$*" >&2; exit 1; }

[[ "${EUID}" -eq 0 ]] || die "Запустите через sudo"
[[ -f "${APP_DIR}/.env" ]] || die "Не найден ${APP_DIR}/.env"
[[ -f "${APP_DIR}/deploy/db/schema.sql" ]] || die "Не найден ${APP_DIR}/deploy/db/schema.sql"

# --- Параметры БД из DATABASE_URL --------------------------------------------
url="$(grep -m1 '^DATABASE_URL=' "${APP_DIR}/.env" || true)"
url="${url#DATABASE_URL=}"
[[ -n "${url}" ]] || die "В .env нет DATABASE_URL"

rest="${url#*://}"
DB_USER="${rest%%:*}"
rest="${rest#*:}"
DB_PASS="${rest%%@*}"
rest="${rest#*@}"
hostport="${rest%%/*}"
DB_NAME="${rest#*/}"
DB_HOST="${hostport%%:*}"
if [[ "${hostport}" == *:* ]]; then DB_PORT="${hostport##*:}"; else DB_PORT=5432; fi

# Утилиты PostgreSQL из PGDG не попадают в PATH
PG_BIN=""
for candidate in /usr/pgsql-19/bin /usr/pgsql-18/bin; do
  if [[ -x "${candidate}/psql" ]]; then PG_BIN="${candidate}"; break; fi
done
if [[ -z "${PG_BIN}" ]]; then
  psql_path="$(command -v psql || true)"
  [[ -n "${psql_path}" ]] || die "Не найден psql — установлен ли postgresql19?"
  PG_BIN="$(dirname "${psql_path}")"
fi

log "Приложение: ${APP_DIR}, БД: ${DB_NAME} на ${DB_HOST}:${DB_PORT}"

# --- 1. Права и каталоги медиа (архив мог быть распакован от root) ------------
mkdir -p "${APP_DIR}/storage/media/"{images,avatars,videos,uploads,hls}
chown -R "${APP_USER}:${APP_USER}" "${APP_DIR}/apps" "${APP_DIR}/shared" "${APP_DIR}/storage"
chown root:root "${APP_DIR}/deploy"
chmod -R go-w "${APP_DIR}/deploy"
chown "${APP_USER}:${APP_USER}" "${APP_DIR}/.env"
chmod 0600 "${APP_DIR}/.env"

# Обновляем бренд на MASTOZON и бота @mastozonbot в .env, не трогая пароли и токены
sed -i 's/^BRAND_NAME=MASTAZON$/BRAND_NAME=MASTOZON/' "${APP_DIR}/.env"
if grep -q '^TELEGRAM_BOT_USERNAME=$' "${APP_DIR}/.env"; then
  sed -i 's/^TELEGRAM_BOT_USERNAME=$/TELEGRAM_BOT_USERNAME=mastozonbot/' "${APP_DIR}/.env"
elif ! grep -q '^TELEGRAM_BOT_USERNAME=' "${APP_DIR}/.env"; then
  printf '\nTELEGRAM_BOT_USERNAME=mastozonbot\n' >> "${APP_DIR}/.env"
fi

if ! command -v ffmpeg >/dev/null 2>&1; then
  log "WARN: ffmpeg не найден — для HLS ABR-транскодирования установите ffmpeg (dnf install -y ffmpeg)"
fi

# --- 2. Зависимости -----------------------------------------------------------
if [[ -f "${APP_DIR}/apps/api/package-lock.json" ]]; then
  log "npm ci --omit=dev ..."
  sudo -u "${APP_USER}" -H env npm_config_fund=false npm_config_audit=false \
    bash -c "cd '${APP_DIR}/apps/api' && npm ci --omit=dev --no-audit --no-fund"
else
  log "npm install --omit=dev (нет package-lock.json) ..."
  sudo -u "${APP_USER}" -H env npm_config_fund=false npm_config_audit=false \
    bash -c "cd '${APP_DIR}/apps/api' && npm install --omit=dev --no-audit --no-fund"
fi

# --- 3. Схема БД (идемпотентно) ----------------------------------------------
log "Применяем deploy/db/schema.sql ..."
PGPASSWORD="${DB_PASS}" "${PG_BIN}/psql" -h "${DB_HOST}" -p "${DB_PORT}" -U "${DB_USER}" -d "${DB_NAME}" \
  -v ON_ERROR_STOP=1 -q -f "${APP_DIR}/deploy/db/schema.sql"

# Докатываем миграции, которых ещё нет в schema_migrations (новые версии)
log "Проверяем миграции приложения..."
sudo -u "${APP_USER}" -H bash -c "cd '${APP_DIR}/apps/api' && node src/db/migrate.js"

# --- 4. Перезапуск -------------------------------------------------------------
log "Перезапускаем сервисы..."
systemctl restart mastazon-api.service
sleep 2
systemctl restart mastazon-web.service mastazon-admin.service

# Если конфиг Nginx менялся — перечитать (без простоя)
if systemctl is-active --quiet nginx && nginx -t >/dev/null 2>&1; then
  systemctl reload nginx
fi

# --- 5. Проверка ---------------------------------------------------------------
check_url() {
  local target="$1" i
  for i in $(seq 1 30); do
    if curl -fsS --max-time 5 -o /dev/null "${target}"; then return 0; fi
    sleep 1
  done
  return 1
}
ok=1
for url in "http://127.0.0.1:4000/health" "http://127.0.0.1:3000/" "http://127.0.0.1:3001/"; do
  if check_url "${url}"; then
    log "OK  ${url}"
  else
    log "FAIL ${url}"; ok=0
  fi
done

[[ "${ok}" -eq 1 ]] || die "Сервисы не отвечают: journalctl -u mastazon-api -n 100"
log "Обновление завершено."
