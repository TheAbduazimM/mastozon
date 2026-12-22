# mastozon Anime Platform

Full-stack Node.js + PostgreSQL anime streaming platform with complete OpenAPI 3.1.0 compatibility for:
- **Watching site**: `mastozon.by` & `web.mastozon.by` (`apps/web`, port `3000`)
- **Admin Control Room**: `admin.mastozon.by` (`apps/admin`, port `3001`)
- **REST API & Media Server**: `api.mastozon.by` (`apps/api`, port `4000`, Swagger UI at `/docs`)

## Features
- **Complete REST API (98 operations, OpenAPI 3.1.0)**: Catalog, seasons, episodes, MP4/HLS/DASH/Embed sources, 2 GB disk MP4 uploader with HTTP `Range` 206 streaming, 5-minute HMAC-signed preview links, subtitles (`vtt`/`srt`/`ass`), intro/outro/recap skip markers, user lists, ratings, watch progress sync, history, notifications, sessions, comments, reports, taxonomy, audit logs, scheduled episode releases, and Gemini AI metadata autofill.
- **Multi-Provider Authentication**:
  - **Google Identity Services** (`GET /api/v1/auth/challenge` + `POST /api/v1/auth/google`)
  - **Yandex ID OAuth 2.0** (`GET /api/v1/auth/yandex/start`, `/callback`, and `POST /api/v1/auth/yandex`)
  - **Telegram Login Widget** (`POST /api/v1/auth/telegram` with HMAC-SHA256 verification + account linking)
  - Optional local dev login (`ENABLE_DEV_LOGIN=true` in `.env`, disable in production!)
- **Central Theme System (`shared/theme.css`)**:
  - Default pink accent (`#ff9ec4` / `#edafc8`), matching the dark aesthetic.
  - Change `--brand-accent` (and optionally `--brand-accent-soft` / `--brand-accent-light`) in **`shared/theme.css`** to instantly retheme both the watching site AND the admin panel.
- **Tri-lingual UI**: Russian (default), Uzbek (Latin), and English switcher across both web and admin apps.

## Quick Start (Local Development)

1. Copy `.env.example` to `.env` and fill in your PostgreSQL connection string and OAuth keys:
   ```bash
   cp .env.example .env
   ```
2. Install dependencies:
   ```bash
   npm run install:all
   ```
3. Run PostgreSQL migrations & seed initial genres, tags, studios, admin account, and sample anime:
   ```bash
   npm run db:migrate
   npm run db:seed
   ```
4. Start API, Watching Web App, and Admin Panel together:
   ```bash
   npm run dev
   ```
   - Watching app: `http://localhost:3000`
   - Admin Control Room: `http://localhost:3001`
   - API & Swagger UI: `http://localhost:4000/docs`

## Changing Brand Accent Colors Globally

Open `shared/theme.css` and edit the top variables:
```css
:root {
  --brand-accent: #ff9ec4;      /* Change to any hex color! */
  --brand-accent-soft: #edafc8; /* Admin panel soft accent */
  --brand-accent-ink: #29101b;  /* Text color on accent buttons */
  --brand-accent-light: #a92d60;/* Light mode accent */
}
```
Hover states, borders, glows, active sidebar highlights, badges, and buttons derive automatically via `color-mix()`.

## Production Deployment (`mastozon.by`, `web.mastozon.by`, `admin.mastozon.by`, `api.mastozon.by`)

Production target: **AlmaLinux 9/10 (Contabo VPS) + PostgreSQL 19 + Nginx + systemd**.

1. Build the release archive (Windows PowerShell):
   `powershell -ExecutionPolicy Bypass -File scripts\build-release.ps1`
   → `dist/mastozon-1.1.0-almalinux.tar.gz`.
2. Upload and unpack into `/var/www/mastozon`:
   ```bash
   mkdir -p /var/www/mastozon
   tar -xzf mastozon-1.1.0-almalinux.tar.gz -C /var/www/mastozon --strip-components=1
   ```
3. Run the installer (installs Node.js 20+, PostgreSQL 19, Nginx, systemd units,
   generates `.env` with random secrets, creates the DB role and applies `deploy/db/schema.sql`):
   ```bash
   sudo bash /var/www/mastozon/deploy/install.sh --domain mastozon.by --email admin@mastozon.by --tls
   ```
4. Fill OAuth keys in `/var/www/mastozon/.env` and `systemctl restart mastozon-api`.

Full step-by-step guide (DNS, TLS, OAuth, backups, updates, troubleshooting, manual install):
**[deploy/README.md](deploy/README.md)**.

Docker Compose (`docker compose up -d --build`) remains available for alternative setups;
it uses PostgreSQL 19 and `deploy/Dockerfile.*`.

