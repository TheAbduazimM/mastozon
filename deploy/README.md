# MASTAZON — установка на AlmaLinux 9/10 (Contabo VPS)

Пошаговая инструкция для архива `mastazon-<version>-almalinux.tar.gz`:
разворачиваем приложение в `/var/www/mastazon`, база — PostgreSQL 19, наружу — Nginx.

```
/var/www/mastazon
├── apps/api          REST API + медиа + HLS-воркер      :4000
├── apps/web          сайт просмотра                     :3000
├── apps/admin        админ-панель                       :3001
├── shared/theme.css  общая тема (акцентный цвет)
├── storage/media     постеры, аватары, видео, HLS
├── deploy/           install.sh, схема БД, systemd, nginx
└── .env              секреты (создаётся install.sh, chmod 600)
```

---

## 1. Требования

| Что | Значение |
|---|---|
| ОС | AlmaLinux 9 или 10 (x86_64 / aarch64) |
| Доступ | root или sudo |
| RAM | от 2 ГБ (HLS-транскодинг — от 4 ГБ) |
| Диск | от 20 ГБ + место под видео |
| Порты | 80, 443 открыты (firewalld скрипт настроит сам) |
| DNS | A-записи `@`, `web`, `admin`, `api` → IP сервера |

DNS лучше настроить **до** установки TLS: Let's Encrypt проверяет домены по HTTP.

---

## 2. Загрузка архива на сервер

С локальной машины (Windows PowerShell / Linux / macOS):

```bash
scp mastazon-1.1.0-almalinux.tar.gz root@<IP_СЕРВЕРА>:/root/
```

Дальше все команды — на сервере по SSH.

```bash
# при желании сначала обновить систему
dnf -y update && reboot
```

---

## 3. Распаковка в /var/www/mastazon

```bash
mkdir -p /var/www/mastazon
tar -xzf /root/mastazon-1.1.0-almalinux.tar.gz \
    -C /var/www/mastazon --strip-components=1

ls /var/www/mastazon
# apps  deploy  package.json  shared  storage ...
```

`--strip-components=1` убирает верхнюю папку `mastazon/` из архива — файлы ложатся
прямо в `/var/www/mastazon`.

---

## 4. Установка одной командой

```bash
cd /var/www/mastazon
sudo bash deploy/install.sh \
  --domain mastazon.ru \
  --email admin@mastazon.ru \
  --tls
```

Без сертификатов (например, DNS ещё не готов) — уберите `--tls` и `--email`.
Certbot при этом не устанавливается, поэтому позже выполните:

```bash
sudo dnf -y install certbot python3-certbot-nginx
sudo certbot --nginx -d mastazon.ru -d web.mastazon.ru \
  -d admin.mastazon.ru -d api.mastazon.ru
```

(или просто перезапустите `sudo bash deploy/install.sh --domain mastazon.ru --email admin@mastazon.ru --tls` —
сертификаты выпустятся, остальное не изменится.)

### Что делает install.sh

1. `dnf install` — Nginx, EPEL, firewalld, policycoreutils, curl/tar/openssl.
2. Node.js 20+ (AppStream `nodejs:22`, при неудаче — NodeSource).
3. FFmpeg с libx264 из RPM Fusion (без него HLS-транскодинг отключается:
   установщик сам пишет `HLS_TRANSCODE_ENABLED=false` в `.env`).
4. PostgreSQL 19 из PGDG-репозитория + contrib, `initdb` (UTF-8), `pg_hba` на
   `scram-sha-256` для loopback, лёгкий тюнинг под VPS, автозапуск `postgresql-19`.
5. Пользователь `mastazon` (nologin), каталоги `storage/media/{avatars,hls,images,uploads,videos}`.
6. `.env` из `deploy/mastazon.env.example`: случайные `JWT_*` (hex 96) и пароль БД (hex 48), `chmod 600`.
7. Роль и БД `mastazon` (идемпотентно) + `deploy/db/schema.sql`.
8. `npm ci --omit=dev` для API (web/admin без зависимостей).
9. systemd: `mastazon-api`, `mastazon-web`, `mastazon-admin` (автозапуск, рестарт при падении).
10. Nginx `/etc/nginx/conf.d/mastazon.conf`, SELinux (`httpd_can_network_connect`,
    контекст для HLS), firewalld 80/443.
11. `certbot --nginx` (если `--tls`) и финальная проверка `/health`.

Скрипт можно запускать повторно: существующий `.env` и Nginx-конфиг не перезаписываются
(для Nginx есть `--force-nginx`), БД и схема — идемпотентны.

### Флаги

```
--domain DOMAIN     основной домен (mastazon.ru)
--email EMAIL       e-mail для Let's Encrypt
--tls               выпустить сертификаты
--app-dir PATH      другой каталог (по умолчанию /var/www/mastazon)
--db-name / --db-user / --db-pass
--no-nginx          не трогать Nginx
--force-nginx       перезаписать конфиг Nginx (сбросит правки certbot!)
--no-taxonomy       не заливать стартовые жанры/теги
```

---

## 5. Ключи OAuth (после установки)

Откройте `/var/www/mastazon/.env` и заполните:

```dotenv
GOOGLE_CLIENT_ID=....apps.googleusercontent.com
YANDEX_CLIENT_ID=...
YANDEX_CLIENT_SECRET=...
YANDEX_REDIRECT_URI=https://api.mastazon.ru/api/v1/auth/yandex/callback
TELEGRAM_BOT_TOKEN=...
TELEGRAM_BOT_USERNAME=...
GEMINI_API_KEY=...          # опционально, автозаполнение метаданных
```

Применить:

```bash
sudo systemctl restart mastazon-api
```

В консолях провайдеров укажите redirect/callback:

* Google — `https://api.mastazon.ru/api/v1/auth/google` (Identity Services, origin `https://mastazon.ru`);
* Yandex — `https://api.mastazon.ru/api/v1/auth/yandex/callback`;
* Telegram — домен `api.mastazon.ru` в `@BotFather` → `/setdomain`.

**Первый** пользователь, вошедший через любой провайдер, автоматически получает роль
`admin` (в базе ещё нет администраторов). Дальше роли выдаются в админ-панели.

`ENABLE_DEV_LOGIN` в продакшене должен оставаться `false`.

---

## 6. Проверка

```bash
systemctl status mastazon-api mastazon-web mastazon-admin nginx postgresql-19 --no-pager
curl -s http://127.0.0.1:4000/health          # {"status":"ok",...}
curl -sI https://mastazon.ru | head -n1       # HTTP/2 200
```

Схема БД (28 таблиц, 2 миграции, UUIDv7):

```bash
sudo -u postgres /usr/pgsql-19/bin/psql -d mastazon -f /var/www/mastazon/deploy/db/verify.sql
```

Swagger: `https://api.mastazon.ru/docs`.

---

## 7. PostgreSQL 19: детали

| Параметр | Значение |
|---|---|
| Пакеты | `postgresql19-server`, `postgresql19-contrib` (PGDG) |
| Сервис | `postgresql-19` |
| Данные | `/var/lib/pgsql/19/data` |
| Утилиты | `/usr/pgsql-19/bin/{psql,pg_dump,pg_restore}` |
| Порт | `127.0.0.1:5432`, `pg_hba`: `scram-sha-256` |
| Кодировка | UTF8 |

Схема (`deploy/db/schema.sql`) использует **встроенную** `uuidv7()` из PostgreSQL 18+:
никаких `pgcrypto` и самописных PL/pgSQL-генераторов. В начале файла стоит проверка
версии — на PostgreSQL 17 и старше скрипт упадёт с понятным сообщением.

```sql
-- пример: первичные ключи — время-упорядоченные UUIDv7
INSERT INTO genres (slug, name_uz) VALUES ('action', 'Jangari') RETURNING id;
-- 01a24223-1e40-7a07-... (третья группа начинается с 7)
```

Тюнинг, который добавляет установщик (блок `MASTAZON TUNING` в `postgresql.conf`):
`shared_buffers` ≈ 25 % RAM, `effective_cache_size` ≈ 50 % RAM, `work_mem=16MB`,
`random_page_cost=1.1`, `log_min_duration_statement=1000`.

Проверить версию и настройки:

```bash
sudo -u postgres /usr/pgsql-19/bin/psql -c "select version();"
sudo -u postgres /usr/pgsql-19/bin/psql -c "show shared_buffers;"
```

Обновление схемы при выходе новой версии приложения делает `deploy/update.sh`
(повторное применение `schema.sql` безопасно).

---

## 8. Обновление приложения

```bash
# на локальной машине
scp mastazon-1.2.0-almalinux.tar.gz root@<IP>:/root/

# на сервере
sudo tar -xzf /root/mastazon-1.2.0-almalinux.tar.gz -C /var/www/mastazon --strip-components=1
sudo bash /var/www/mastazon/deploy/update.sh
```

`update.sh` пересоберёт зависимости, докатит `schema.sql`, перезапустит сервисы и
проверит `/health`. `.env` и медиа не затрагиваются.

Перед обновлением снимите бэкап БД (см. ниже).

---

## 9. Бэкапы

```bash
sudo bash /var/www/mastazon/deploy/backup-db.sh          # /var/backups/mastazon/*.dump
```

Ежедневно в 03:15 — добавьте в `crontab -e` (root):

```cron
15 3 * * * bash /var/www/mastazon/deploy/backup-db.sh >/var/log/mastazon-backup.log 2>&1
```

Восстановление:

```bash
sudo systemctl stop mastazon-api
sudo -u postgres /usr/pgsql-19/bin/pg_restore --clean --if-exists --no-owner \
  -d mastazon /var/backups/mastazon/mastazon-20261204-031500.dump
sudo systemctl start mastazon-api
```

Медиа (`/var/www/mastazon/storage/media`) в дамп не входит — копируйте отдельно
(`rsync`, снапшоты Contabo, S3-совместимое хранилище).

---

## 10. Логи и диагностика

```bash
journalctl -u mastazon-api -f
journalctl -u mastazon-api -n 200 --no-pager
journalctl -u nginx -n 100 --no-pager
tail -f /var/log/nginx/error.log
systemctl status postgresql-19 --no-pager
```

### Частые проблемы

| Симптом | Причина / решение |
|---|---|
| 502 от Nginx | сервис не запущен или SELinux: `setsebool -P httpd_can_network_connect 1`, `journalctl -u mastazon-api` |
| `psql: connection ... timeout` | `systemctl status postgresql-19`, порт 5432 слушает только localhost |
| `password authentication failed` | пароль в `.env` не совпал с ролью: `sudo bash deploy/install.sh` (он заново применит `create_role_db.sql` с паролем из `.env`) |
| 413 при загрузке видео | `client_max_body_size 2100M` в Nginx и `MAX_VIDEO_BYTES` в `.env` |
| HLS 404 | проверьте `alias` в `/etc/nginx/conf.d/mastazon.conf` и права/контекст SELinux на `storage/media/hls` |
| certbot: `DNS problem` | A-записи `@`, `web`, `admin`, `api` ещё не указывают на сервер |
| `npm ci` падает с EACCES | запускайте через `sudo bash deploy/install.sh` (npm ставится от `mastazon`) |

---

## 11. Ручная установка (без install.sh)

Если нужен полный контроль:

```bash
# 1. пакеты, БД, ffmpeg
dnf -y install epel-release nginx policycoreutils-python-utils
dnf -y install "https://download.postgresql.org/pub/repos/yum/reporpms/EL-$(rpm -E %rhel)-$(uname -m)/pgdg-redhat-repo-latest.noarch.rpm"
dnf -y module disable postgresql
dnf -y install postgresql19-server postgresql19-contrib
sudo -u postgres /usr/pgsql-19/bin/initdb -D /var/lib/pgsql/19/data \
  --encoding=UTF8 --auth-local=peer --auth-host=scram-sha-256
restorecon -R /var/lib/pgsql/19
systemctl enable --now postgresql-19

# ffmpeg с libx264 (HLS) — только из RPM Fusion
dnf -y install "https://download1.rpmfusion.org/free/el/rpmfusion-free-release-$(rpm -E %rhel).noarch.rpm"
dnf -y install ffmpeg

# 2. роль и БД
sudo -u postgres /usr/pgsql-19/bin/psql -d postgres -v ON_ERROR_STOP=1 \
  -v dbuser=mastazon -v dbname=mastazon -v pw='ПАРОЛЬ' \
  -f /var/www/mastazon/deploy/db/create_role_db.sql

# 3. схема
PGPASSWORD='ПАРОЛЬ' /usr/pgsql-19/bin/psql -h 127.0.0.1 -U mastazon -d mastazon \
  -v ON_ERROR_STOP=1 -f /var/www/mastazon/deploy/db/schema.sql

# 4. зависимости
sudo -u mastazon -H bash -c 'cd /var/www/mastazon/apps/api && npm ci --omit=dev'

# 5. .env (подставьте домен/пароль, секреты сгенерируются)
sudo sed -e 's|@DOMAIN@|mastazon.ru|g' -e 's|@DB_NAME@|mastazon|g' \
  -e 's|@DB_USER@|mastazon|g' -e 's|@DB_PASSWORD@|ПАРОЛЬ|g' \
  -e "s|@JWT_ACCESS_SECRET@|$(openssl rand -hex 48)|g" \
  -e "s|@JWT_PREVIEW_SECRET@|$(openssl rand -hex 48)|g" \
  /var/www/mastazon/deploy/mastazon.env.example > /var/www/mastazon/.env
sudo chown mastazon:mastazon /var/www/mastazon/.env
sudo chmod 600 /var/www/mastazon/.env

# 6. systemd: подставьте @APP_DIR@ и @APP_USER@ в deploy/systemd/*.service,
#    скопируйте в /etc/systemd/system/, затем
systemctl daemon-reload && systemctl enable --now mastazon-api mastazon-web mastazon-admin

# 7. nginx: подставьте @DOMAIN@ и @APP_DIR@, скопируйте конфиг
sudo sed -e 's|@DOMAIN@|mastazon.ru|g' -e 's|@APP_DIR@|/var/www/mastazon|g' \
  /var/www/mastazon/deploy/nginx/mastazon.conf | sudo tee /etc/nginx/conf.d/mastazon.conf
sudo nginx -t && sudo systemctl enable --now nginx && sudo systemctl reload nginx
```
