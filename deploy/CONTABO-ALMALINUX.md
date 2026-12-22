# Деплой Mastazon на Contabo AlmaLinux 9 (`/var/www/mastazon`) + PostgreSQL 19

## 1. Загрузка и распаковка архива на сервер

С вашего ПК (PowerShell / cmd):
```bash
scp C:\Users\AbduazimM\.gemini\antigravity\scratch\mastazon-deploy.tar.gz root@YOUR_SERVER_IP:/tmp/
```

На сервере AlmaLinux:
```bash
sudo mkdir -p /var/www/mastazon
sudo tar -xzf /tmp/mastazon-deploy.tar.gz -C /var/www/mastazon
sudo useradd -r -m -s /sbin/nologin mastazon || true
sudo mkdir -p /var/www/mastazon/storage/media/{images,avatars,videos,uploads,hls}
sudo chown -R mastazon:mastazon /var/www/mastazon
```

## 2. Установка Node.js 22, FFmpeg, Nginx и Certbot на AlmaLinux 9

```bash
sudo dnf install -y epel-release
sudo dnf config-manager --set-enabled crb
sudo dnf install -y https://mirrors.rpmfusion.org/free/el/rpmfusion-free-release-9.noarch.rpm
sudo dnf module reset nodejs -y && sudo dnf module enable nodejs:22 -y
sudo dnf install -y nodejs ffmpeg nginx certbot python3-certbot-nginx
```

## 3. Установка PostgreSQL 19 и импорт схемы

```bash
sudo dnf install -y https://download.postgresql.org/pub/repos/yum/reporpms/EL-9-x86_64/pgdg-redhat-repo-latest.noarch.rpm
sudo dnf -qy module disable postgresql
sudo dnf install -y postgresql19-server postgresql19
sudo /usr/pgsql-19/bin/postgresql-19-setup initdb
sudo systemctl enable --now postgresql-19
```

Создание пользователя, базы и накатка схемы `postgres19-almalinux-schema.sql`:
```bash
sudo -u postgres psql -c "CREATE ROLE mastazon WITH LOGIN PASSWORD 'CHANGE_THIS_STRONG_PASSWORD';"
sudo -u postgres psql -c "CREATE DATABASE mastazon OWNER mastazon ENCODING 'UTF8';"
PGPASSWORD='CHANGE_THIS_STRONG_PASSWORD' psql -h 127.0.0.1 -U mastazon -d mastazon -f /var/www/mastazon/deploy/postgres19-almalinux-schema.sql
```

*(Если нужно разрешить парольный вход по `127.0.0.1`, убедитесь, что в `/var/lib/pgsql/19/data/pg_hba.conf` для `127.0.0.1/32` стоит `scram-sha-256`, затем `sudo systemctl reload postgresql-19`.)*

## 4. Настройка `.env` и установка npm-зависимостей

```bash
cd /var/www/mastazon
sudo -u mastazon cp .env.example .env
sudo -u mastazon nano .env
```

Обязательно укажите в `/var/www/mastazon/.env`:
- `NODE_ENV=production`
- `ENABLE_DEV_LOGIN=false`
- `API_PUBLIC_URL=https://api.mastazon.ru`
- `WEB_PUBLIC_URL=https://mastazon.ru`
- `ADMIN_PUBLIC_URL=https://admin.mastazon.ru`
- `COOKIE_DOMAIN=.mastazon.ru`
- `COOKIE_SECURE=true`
- `COOKIE_SAME_SITE=none`
- `DATABASE_URL=postgres://mastazon:CHANGE_THIS_STRONG_PASSWORD@127.0.0.1:5432/mastazon`
- Длинные случайные `JWT_ACCESS_SECRET` и `JWT_PREVIEW_SECRET` (`openssl rand -hex 48`)
- Ключи `GOOGLE_CLIENT_ID`, `YANDEX_CLIENT_ID`, `YANDEX_CLIENT_SECRET`, `YANDEX_REDIRECT_URI=https://api.mastazon.ru/api/v1/auth/yandex/callback`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_BOT_USERNAME`

Установка зависимостей API:
```bash
sudo -u mastazon npm --prefix /var/www/mastazon/apps/api install --omit=dev
```

## 5. Запуск сервисов через systemd

```bash
sudo cp /var/www/mastazon/deploy/systemd/mastazon-*.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now mastazon-api mastazon-web mastazon-admin
sudo systemctl status mastazon-api mastazon-web mastazon-admin
```

## 6. Nginx, SELinux, Firewall и SSL (HTTPS)

```bash
sudo cp /var/www/mastazon/deploy/nginx/mastazon.conf /etc/nginx/conf.d/mastazon.conf
sudo setsebool -P httpd_can_network_connect 1
sudo chcon -R -t httpd_sys_content_t /var/www/mastazon/storage/media/hls
sudo firewall-cmd --permanent --add-service=http --add-service=https
sudo firewall-cmd --reload
sudo nginx -t && sudo systemctl enable --now nginx
sudo certbot --nginx -d mastazon.ru -d web.mastazon.ru -d admin.mastazon.ru -d api.mastazon.ru
```

> Первый пользователь, вошедший через Google / Яндекс / Telegram на пустой БД, автоматически получит роль `admin`.
