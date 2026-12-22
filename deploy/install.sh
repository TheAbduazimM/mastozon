#!/usr/bin/env bash
# =============================================================================
# MASTAZON — установка на AlmaLinux 9 / 10 (Contabo VPS)
#
# Что делает скрипт:
#   1. ставит Node.js 20+, PostgreSQL 19 (PGDG), Nginx, FFmpeg, Certbot (опц.);
#   2. создаёт системного пользователя mastazon и каталог приложения;
#   3. генерирует .env с случайными секретами (если его ещё нет);
#   4. создаёт роль и базу PostgreSQL, накатывает deploy/db/schema.sql;
#   5. ставит зависимости API (npm ci);
#   6. устанавливает systemd-юниты mastazon-api / mastazon-web / mastazon-admin;
#   7. настраивает Nginx, SELinux и firewalld;
#   8. по флагу --tls выпускает сертификаты Let's Encrypt.
#
# Пример:
#   sudo bash deploy/install.sh --domain mastazon.ru \
#        --email admin@mastazon.ru --tls
#
# Скрипт идемпотентен: повторный запуск не ломает существующие .env и БД.
# =============================================================================
set -Eeuo pipefail

APP_DIR="/var/www/mastazon"
APP_USER="mastazon"
DB_NAME="mastazon"
DB_USER="mastazon"
DB_PASS=""
DOMAIN="mastazon.ru"
EMAIL=""
DO_NGINX=1
DO_TLS=0
DO_TAXONOMY=1
FORCE_NGINX=0

PG_VERSION="19"
PG_BIN="/usr/pgsql-${PG_VERSION}/bin"
PGDATA="/var/lib/pgsql/${PG_VERSION}/data"

log()  { printf '\033[1;36m[mastazon]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[mastazon:warn]\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[1;31m[mastazon:error]\033[0m %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<'USAGE'
Использование: sudo bash deploy/install.sh [опции]

  --domain DOMAIN     основной домен (по умолчанию mastazon.ru)
  --email EMAIL       e-mail для Let's Encrypt (нужен вместе с --tls)
  --tls               выпустить сертификаты через certbot --nginx
  --app-dir PATH      каталог приложения (по умолчанию /var/www/mastazon)
  --db-name NAME      имя базы (по умолчанию mastazon)
  --db-user NAME      роль БД (по умолчанию mastazon)
  --db-pass PASS      пароль роли БД (по умолчанию генерируется; при существующем .env берётся из .env)
  --no-nginx          не настраивать Nginx
  --force-nginx       перезаписать /etc/nginx/conf.d/mastazon.conf (сбросит правки certbot!)
  --no-taxonomy       не заливать стартовые жанры/теги
  -h, --help          эта справка
USAGE
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --domain)       DOMAIN="${2:?}"; shift 2 ;;
    --email)        EMAIL="${2:?}"; shift 2 ;;
    --tls)          DO_TLS=1; shift ;;
    --app-dir)      APP_DIR="${2:?}"; shift 2 ;;
    --db-name)      DB_NAME="${2:?}"; shift 2 ;;
    --db-user)      DB_USER="${2:?}"; shift 2 ;;
    --db-pass)      DB_PASS="${2:?}"; shift 2 ;;
    --no-nginx)     DO_NGINX=0; shift ;;
    --force-nginx)  FORCE_NGINX=1; shift ;;
    --no-taxonomy)  DO_TAXONOMY=0; shift ;;
    -h|--help)      usage; exit 0 ;;
    *)              die "Неизвестная опция: $1 (см. --help)" ;;
  esac
done

[[ "${EUID}" -eq 0 ]] || die "Запустите через sudo: sudo bash deploy/install.sh ..."

# --- Определяем, где лежит распакованный архив -------------------------------
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
[[ -f "${REPO_DIR}/package.json" && -d "${REPO_DIR}/apps/api" ]] || \
  die "install.sh должен лежать в <каталог приложения>/deploy"
if [[ "${REPO_DIR}" != "${APP_DIR}" ]]; then
  die "Распакуйте архив в ${APP_DIR} и запускайте ${APP_DIR}/deploy/install.sh (сейчас скрипт в ${REPO_DIR})"
fi

# --- ОС -----------------------------------------------------------------------
if [[ -r /etc/os-release ]]; then
  # shellcheck disable=SC1091
  . /etc/os-release
  EL_MAJOR="${VERSION_ID%%.*}"
else
  die "Не удалось определить ОС (/etc/os-release)"
fi
case "${ID:-}${ID_LIKE:-}" in
  *almalinux*|*rhel*|*centos*|*fedora*) : ;;
  *) warn "Скрипт рассчитан на AlmaLinux 9/10, обнаружено: ${PRETTY_NAME:-unknown}" ;;
esac
[[ "${EL_MAJOR}" =~ ^(9|10)$ ]] || warn "Ожидался AlmaLinux 9 или 10, обнаружен major=${EL_MAJOR}"

log "Домен: ${DOMAIN} | Каталог: ${APP_DIR} | БД: ${DB_NAME} (роль ${DB_USER})"

# --- 1. Пакеты ----------------------------------------------------------------
log "Ставим базовые пакеты..."
dnf -qy install epel-release || warn "epel-release не установился"
dnf -qy install curl tar gzip openssl nginx firewalld ca-certificates || \
  die "Не удалось установить базовые пакеты"
dnf -qy install policycoreutils-python-utils || \
  warn "policycoreutils-python-utils не установился — SELinux-контекст для HLS придётся настроить вручную"

ensure_node() {
  local major=0
  if command -v node >/dev/null 2>&1; then
    major="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
  fi
  if [[ "${major}" -ge 20 ]]; then
    log "Node.js уже установлен: $(node -v)"
    return
  fi

  log "Устанавливаем Node.js 20+ ..."
  dnf -qy install nodejs npm || true
  major="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"

  if [[ "${major}" -lt 20 ]]; then
    dnf -qy module reset nodejs || true
    dnf -qy module enable nodejs:22 || true
    dnf -qy install nodejs npm || true
    major="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
  fi

  if [[ "${major}" -lt 20 ]]; then
    log "AppStream не дал Node.js 22 — подключаем NodeSource..."
    curl -fsSL https://rpm.nodesource.com/setup_22.x | bash - || warn "NodeSource setup не сработал"
    dnf -qy install nodejs || die "Не удалось установить Node.js"
    major="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
  fi

  [[ "${major}" -ge 20 ]] || die "Нужен Node.js 20+, установлен: $(node -v 2>/dev/null || echo none)"
  log "Node.js: $(node -v), npm: $(npm -v)"
}
ensure_node

log "Ставим FFmpeg (HLS-транскодинг)..."
# libx264 есть только в полном ffmpeg (RPM Fusion); ffmpeg-free из AppStream не подходит.
# Вывод ffmpeg забираем в переменную: `ffmpeg | grep -q` под pipefail может дать SIGPIPE.
ffmpeg_has_x264() {
  local enc
  enc="$(ffmpeg -hide_banner -encoders 2>/dev/null || true)"
  case "${enc}" in
    *libx264*) return 0 ;;
    *) return 1 ;;
  esac
}

FFMPEG_OK=0
if command -v ffmpeg >/dev/null 2>&1 && ffmpeg_has_x264; then
  FFMPEG_OK=1
  log "FFmpeg с libx264 уже установлен"
else
  dnf -qy install "https://download1.rpmfusion.org/free/el/rpmfusion-free-release-${EL_MAJOR}.noarch.rpm" || \
    warn "RPM Fusion не подключился"
  dnf -qy install ffmpeg || dnf -qy install --allowerasing ffmpeg || warn "ffmpeg не установился"
  if command -v ffmpeg >/dev/null 2>&1 && ffmpeg_has_x264; then
    FFMPEG_OK=1
    log "FFmpeg установлен (libx264 доступен)"
  else
    warn "FFmpeg без libx264 — HLS-транскодинг будет ВЫКЛЮЧЕН (HLS_TRANSCODE_ENABLED=false)"
  fi
fi

# --- 2. PostgreSQL 19 ---------------------------------------------------------
ensure_postgres() {
  if ! rpm -q "postgresql${PG_VERSION}-server" >/dev/null 2>&1; then
    log "Подключаем PGDG-репозиторий (EL${EL_MAJOR}, $(uname -m)) и ставим PostgreSQL ${PG_VERSION}..."
    dnf -qy install "https://download.postgresql.org/pub/repos/yum/reporpms/EL-${EL_MAJOR}-$(uname -m)/pgdg-redhat-repo-latest.noarch.rpm" || \
      die "Не удалось подключить PGDG-репозиторий"
    dnf -qy module disable postgresql || true   # чтобы AppStream не подсунул старую версию (EL9)
    dnf -qy install "postgresql${PG_VERSION}-server" "postgresql${PG_VERSION}-contrib" || \
      die "Не удалось установить PostgreSQL ${PG_VERSION}"
  fi

  # initdb, если кластер ещё не создан
  if [[ ! -s "${PGDATA}/PG_VERSION" ]]; then
    log "Инициализируем кластер PostgreSQL ${PG_VERSION} в ${PGDATA}..."
    if [[ -x "${PG_BIN}/postgresql-${PG_VERSION}-setup" ]]; then
      # официальный способ PGDG (сам выставляет владельца/права/локаль)
      "${PG_BIN}/postgresql-${PG_VERSION}-setup" initdb
    else
      install -d -o postgres -g postgres -m 0700 "${PGDATA}"
      local locale_name="C" locales
      locales="$(locale -a 2>/dev/null | tr '[:upper:]' '[:lower:]' || true)"
      case "${locales}" in
        *c.utf8*|*c.utf-8*) locale_name="C.UTF-8" ;;
      esac
      sudo -u postgres "${PG_BIN}/initdb" -D "${PGDATA}" \
        --encoding=UTF8 --locale="${locale_name}" \
        --auth-local=peer --auth-host=scram-sha-256
      restorecon -R /var/lib/pgsql/"${PG_VERSION}" 2>/dev/null || true
    fi
  fi
  [[ "$(cat "${PGDATA}/PG_VERSION" 2>/dev/null || echo '')" == "${PG_VERSION}" ]] || \
    die "В ${PGDATA} лежит кластер другой версии: $(cat "${PGDATA}/PG_VERSION" 2>/dev/null)"

  # Разрешаем приложению подключаться по паролю через loopback
  # (внимание: разделитель '#' — внутри ERE есть '|', '|' как разделитель сломал бы sed)
  sed -i -E \
    's#^(host[[:space:]]+all[[:space:]]+all[[:space:]]+(127\.0\.0\.1/32|::1/128)[[:space:]]+).*#\1scram-sha-256#' \
    "${PGDATA}/pg_hba.conf"

  # Лёгкий тюнинг под VPS (пишется один раз)
  if ! grep -q 'MASTAZON TUNING' "${PGDATA}/postgresql.conf"; then
    local mem_mb shared_mb cache_mb maint_mb
    mem_mb="$(awk '/MemTotal/ {printf "%d", $2/1024}' /proc/meminfo)"
    shared_mb=$(( mem_mb / 4 ));  (( shared_mb > 2048 )) && shared_mb=2048; (( shared_mb < 128 )) && shared_mb=128
    cache_mb=$(( mem_mb / 2 ));   (( cache_mb > 8192 )) && cache_mb=8192
    maint_mb=$(( mem_mb / 16 ));  (( maint_mb > 1024 )) && maint_mb=1024; (( maint_mb < 64 )) && maint_mb=64

    log "Тюнинг PostgreSQL: shared_buffers=${shared_mb}MB, effective_cache_size=${cache_mb}MB"
    cat >> "${PGDATA}/postgresql.conf" <<CONF

# --- MASTAZON TUNING (добавлено deploy/install.sh) ---
listen_addresses = 'localhost'
max_connections = 100
shared_buffers = ${shared_mb}MB
effective_cache_size = ${cache_mb}MB
maintenance_work_mem = ${maint_mb}MB
work_mem = 16MB
max_wal_size = 2GB
min_wal_size = 256MB
random_page_cost = 1.1
log_min_duration_statement = 1000
CONF
  fi

  systemctl enable --now "postgresql-${PG_VERSION}" || die "Не удалось запустить postgresql-${PG_VERSION}"
  systemctl reload "postgresql-${PG_VERSION}" || true
}
ensure_postgres

wait_for_pg() {
  local i
  for i in $(seq 1 30); do
    if sudo -u postgres "${PG_BIN}/pg_isready" -q -h 127.0.0.1 -p 5432; then return 0; fi
    sleep 1
  done
  die "PostgreSQL не отвечает на 127.0.0.1:5432"
}
wait_for_pg
log "PostgreSQL $(sudo -u postgres "${PG_BIN}/psql" -tAc 'show server_version' | tr -d '[:space:]') готов"

# --- 3. Пользователь и каталоги ----------------------------------------------
if ! id -u "${APP_USER}" >/dev/null 2>&1; then
  log "Создаём системного пользователя ${APP_USER}..."
  useradd --system --home-dir "${APP_DIR}" --shell /sbin/nologin "${APP_USER}"
fi
install -d -o "${APP_USER}" -g "${APP_USER}" -m 0755 "${APP_DIR}"
for d in avatars hls images uploads videos; do
  install -d -o "${APP_USER}" -g "${APP_USER}" -m 0755 "${APP_DIR}/storage/media/${d}"
done
# Права: код и медиа принадлежат приложению (npm ci, загрузки, storage).
# deploy/ оставляем root — иначе скомпрометированный Node-процесс смог бы
# подменить скрипты, которые root запускает из cron/обновления.
chown -R "${APP_USER}:${APP_USER}" "${APP_DIR}/apps" "${APP_DIR}/shared" "${APP_DIR}/storage"
chown root:root "${APP_DIR}/deploy"
chmod -R go-w "${APP_DIR}/deploy"

# --- 4. .env ------------------------------------------------------------------
ENV_FILE="${APP_DIR}/.env"
if [[ -f "${ENV_FILE}" ]]; then
  log ".env уже существует — оставляем как есть"
  existing_pass="$(sed -nE 's|^DATABASE_URL=[^:]+://[^:]+:([^@]*)@.*|\1|p' "${ENV_FILE}")"
  existing_pass="${existing_pass%%$'\n'*}"
  if [[ -n "${existing_pass}" ]]; then
    [[ -n "${DB_PASS}" && "${DB_PASS}" != "${existing_pass}" ]] && \
      warn "--db-pass игнорируется: пароль берётся из существующего .env"
    DB_PASS="${existing_pass}"
  fi

  # Предупреждаем, если .env остался от другого домена/БД
  env_api_url="$(grep -m1 '^API_PUBLIC_URL=' "${ENV_FILE}" || true)"
  env_api_url="${env_api_url#API_PUBLIC_URL=}"
  if [[ -n "${env_api_url}" && "${env_api_url}" != "https://api.${DOMAIN}" ]]; then
    warn "В .env API_PUBLIC_URL=${env_api_url}, а --domain=${DOMAIN}. Правьте .env вручную и перезапускайте сервисы."
  fi
  env_db_url="$(grep -m1 '^DATABASE_URL=' "${ENV_FILE}" || true)"
  case "${env_db_url}" in
    *"://${DB_USER}:"*) : ;;
    *) warn "Пользователь БД в .env не совпадает с --db-user=${DB_USER}" ;;
  esac
  case "${env_db_url}" in
    */"${DB_NAME}") : ;;
    *) warn "Имя БД в .env не совпадает с --db-name=${DB_NAME}" ;;
  esac
else
  log "Генерируем .env со случайными секретами..."
  DB_PASS="${DB_PASS:-$(openssl rand -hex 24)}"
  jwt_access="$(openssl rand -hex 48)"
  jwt_preview="$(openssl rand -hex 48)"
  umask 077
  sed -e "s|@DOMAIN@|${DOMAIN}|g" \
      -e "s|@DB_NAME@|${DB_NAME}|g" \
      -e "s|@DB_USER@|${DB_USER}|g" \
      -e "s|@DB_PASSWORD@|${DB_PASS}|g" \
      -e "s|@JWT_ACCESS_SECRET@|${jwt_access}|g" \
      -e "s|@JWT_PREVIEW_SECRET@|${jwt_preview}|g" \
      "${SCRIPT_DIR}/mastazon.env.example" > "${ENV_FILE}"
  chown "${APP_USER}:${APP_USER}" "${ENV_FILE}"
  chmod 0600 "${ENV_FILE}"
fi
[[ -n "${DB_PASS}" ]] || die "Не удалось определить пароль БД (нет .env и не задан --db-pass)"

# Без libx264 HLS-воркер будет падать на каждом задании — выключаем его в .env
if [[ "${FFMPEG_OK}" -ne 1 ]]; then
  if grep -q '^HLS_TRANSCODE_ENABLED=' "${ENV_FILE}" 2>/dev/null; then
    sed -i 's|^HLS_TRANSCODE_ENABLED=.*|HLS_TRANSCODE_ENABLED=false|' "${ENV_FILE}"
    warn "В .env записано HLS_TRANSCODE_ENABLED=false (нет ffmpeg с libx264)"
  fi
fi

# --- 5. База данных и схема ---------------------------------------------------
log "Создаём роль и базу PostgreSQL (идемпотентно)..."
sudo -u postgres "${PG_BIN}/psql" -d postgres -v ON_ERROR_STOP=1 -q \
  -v dbuser="${DB_USER}" -v dbname="${DB_NAME}" -v pw="${DB_PASS}" \
  -f "${SCRIPT_DIR}/db/create_role_db.sql"

log "Применяем схему PostgreSQL 19 (deploy/db/schema.sql)..."
PGPASSWORD="${DB_PASS}" "${PG_BIN}/psql" -h 127.0.0.1 -p 5432 -U "${DB_USER}" -d "${DB_NAME}" \
  -v ON_ERROR_STOP=1 -q -f "${SCRIPT_DIR}/db/schema.sql"

if [[ "${DO_TAXONOMY}" -eq 1 ]]; then
  log "Заливаем стартовые жанры и теги..."
  PGPASSWORD="${DB_PASS}" "${PG_BIN}/psql" -h 127.0.0.1 -p 5432 -U "${DB_USER}" -d "${DB_NAME}" \
    -v ON_ERROR_STOP=1 -q -f "${SCRIPT_DIR}/db/seed_taxonomy.sql"
fi

# --- 6. Зависимости API -------------------------------------------------------
log "Ставим зависимости API (npm ci)..."
if [[ -f "${REPO_DIR}/apps/api/package-lock.json" ]]; then
  sudo -u "${APP_USER}" -H env npm_config_fund=false npm_config_audit=false \
    bash -c "cd '${REPO_DIR}/apps/api' && npm ci --omit=dev --no-audit --no-fund"
else
  sudo -u "${APP_USER}" -H bash -c "cd '${REPO_DIR}/apps/api' && npm install --omit=dev --no-audit --no-fund"
fi

# --- 7. systemd ---------------------------------------------------------------
log "Устанавливаем systemd-юниты..."
for unit in api web admin; do
  sed -e "s|@APP_DIR@|${APP_DIR}|g" -e "s|@APP_USER@|${APP_USER}|g" \
    "${SCRIPT_DIR}/systemd/mastazon-${unit}.service" > "/etc/systemd/system/mastazon-${unit}.service"
  chmod 0644 "/etc/systemd/system/mastazon-${unit}.service"
done
systemctl daemon-reload
systemctl enable --now mastazon-api.service
sleep 1
systemctl enable --now mastazon-web.service mastazon-admin.service

# --- 8. Nginx -----------------------------------------------------------------
if [[ "${DO_NGINX}" -eq 1 ]]; then
  NGINX_CONF="/etc/nginx/conf.d/mastazon.conf"
  if [[ -f "${NGINX_CONF}" && "${FORCE_NGINX}" -ne 1 ]]; then
    log "${NGINX_CONF} уже существует — не трогаем (если домен менялся: --force-nginx)"
  else
    log "Настраиваем Nginx (${NGINX_CONF})..."
    sed -e "s|@DOMAIN@|${DOMAIN}|g" -e "s|@APP_DIR@|${APP_DIR}|g" \
      "${SCRIPT_DIR}/nginx/mastazon.conf" > "${NGINX_CONF}"
    chmod 0644 "${NGINX_CONF}"
    nginx -t
    systemctl enable --now nginx
    systemctl reload nginx
  fi
fi

# --- 9. SELinux и firewall ----------------------------------------------------
if command -v getenforce >/dev/null 2>&1 && [[ "$(getenforce)" != "Disabled" ]]; then
  log "Настраиваем SELinux..."
  setsebool -P httpd_can_network_connect 1 || warn "setsebool httpd_can_network_connect не применился"
  if command -v semanage >/dev/null 2>&1; then
    semanage fcontext -a -t httpd_sys_content_t "${APP_DIR}/storage/media/hls(/.*)?" 2>/dev/null || true
    restorecon -R "${APP_DIR}/storage/media/hls" 2>/dev/null || true
  else
    warn "semanage не найден: HLS-каталогу может понадобиться chcon -R -t httpd_sys_content_t ${APP_DIR}/storage/media/hls"
  fi
fi

if command -v firewall-cmd >/dev/null 2>&1; then
  # firewalld мог быть установлен, но выключен — включаем, иначе после ребута
  # трафик 80/443 окажется закрыт, а правила так и не будут добавлены
  systemctl enable --now firewalld >/dev/null 2>&1 || true
  if systemctl is-active --quiet firewalld; then
    log "Открываем 80/443 в firewalld..."
    firewall-cmd --permanent --add-service=http >/dev/null || true
    firewall-cmd --permanent --add-service=https >/dev/null || true
    firewall-cmd --reload >/dev/null || true
  fi
fi

# --- 10. TLS ------------------------------------------------------------------
if [[ "${DO_TLS}" -eq 1 ]]; then
  [[ -n "${EMAIL}" ]] || die "Для --tls нужен --email (Let's Encrypt пришлёт уведомления)"
  log "Выпускаем сертификаты Let's Encrypt..."
  dnf -qy install certbot python3-certbot-nginx || die "Не удалось установить certbot"
  certbot --nginx --non-interactive --agree-tos --redirect -m "${EMAIL}" \
    -d "${DOMAIN}" -d "web.${DOMAIN}" -d "admin.${DOMAIN}" -d "api.${DOMAIN}" || \
    warn "certbot завершился с ошибкой — проверьте DNS A-записи для ${DOMAIN}, web/api/admin"
fi

# --- 11. Проверка -------------------------------------------------------------
log "Проверяем сервисы (до 30 секунд на каждый)..."
ok=1
check_url() {
  local target="$1" i
  for i in $(seq 1 30); do
    if curl -fsS --max-time 5 -o /dev/null "${target}"; then return 0; fi
    sleep 1
  done
  return 1
}
for url in "http://127.0.0.1:4000/health" "http://127.0.0.1:3000/" "http://127.0.0.1:3001/"; do
  if check_url "${url}"; then
    log "OK  ${url}"
  else
    warn "FAIL ${url}"
    ok=0
  fi
done

[[ "${ok}" -eq 1 ]] || die "Один или несколько сервисов не отвечают — смотрите journalctl -u mastazon-api -n 100"

cat <<SUMMARY

============================================================
 MASTAZON установлен
------------------------------------------------------------
 Приложение:  ${APP_DIR}
 База:        ${DB_NAME} (роль ${DB_USER}, PostgreSQL ${PG_VERSION})
 Сервисы:     mastazon-api :4000, mastazon-web :3000, mastazon-admin :3001
 Сайты:       https://${DOMAIN}  https://web.${DOMAIN}
              https://admin.${DOMAIN}  https://api.${DOMAIN}
 Логи:        journalctl -u mastazon-api -f
 Проверка БД: sudo -u postgres ${PG_BIN}/psql -d ${DB_NAME} -f ${APP_DIR}/deploy/db/verify.sql
------------------------------------------------------------
 Дальше: настройте OAuth-ключи в ${APP_DIR}/.env и выполните
   systemctl restart mastazon-api
 Первый пользователь, вошедший через Google/Yandex/Telegram,
 автоматически получает роль admin.
============================================================
SUMMARY

