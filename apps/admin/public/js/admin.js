import { openUserAnalyticsModal, viewAnalytics } from './analyticsView.js';
import { api, API_BASE, BRAND_NAME, esc, refreshAuth, setToken, uploadWithProgress } from './api.js';
import { getLang, setLang, SUPPORTED_LANGS, t } from './i18n.js';

const state = {
  user: null,
  config: {},
  animeTab: 'details',
  animeFilterStatus: '',
  animeSearch: '',
  animePage: 1,
  taxonomyTab: 'genres',
};

const $root = document.getElementById('admin-root');
const $modal = document.getElementById('modal-root');
const $toast = document.getElementById('toast-root');

function toast(msg, isErr = false) {
  const el = document.createElement('div');
  el.className = `toast${isErr ? ' error' : ''}`;
  el.textContent = msg;
  $toast.appendChild(el);
  setTimeout(() => el.remove(), 3400);
}

function openModal(html) {
  $modal.innerHTML = `<div class="modal-card">${html}</div>`;
  $modal.classList.add('open');
  $modal.onclick = (e) => {
    if (e.target === $modal) closeModal();
  };
}
function closeModal() {
  $modal.classList.remove('open');
  $modal.innerHTML = '';
}

function statusBadge(st) {
  if (st === 'published' || st === 'visible' || st === 'resolved') return `<span class="badge badge-green">${esc(st)}</span>`;
  if (st === 'draft' || st === 'pending' || st === 'open' || st === 'in_review') return `<span class="badge badge-yellow">${esc(st)}</span>`;
  return `<span class="badge badge-red">${esc(st)}</span>`;
}

function isStaff(u) {
  return u && (u.role === 'admin' || u.role === 'moderator');
}

function go(hash) {
  window.location.hash = hash;
}

// =============================================================================
// SPLIT-SCREEN LOGIN (GOOGLE, YANDEX, TELEGRAM, API TOKEN, DEV LOGIN)
// =============================================================================
function renderLogin() {
  const cfg = state.config || {};
  $root.innerHTML = `
    <div class="login-split">
      <section class="login-art">
        <div class="login-art-top">
          <span>${esc(BRAND_NAME)}</span>
          <span>CONTROL ROOM / 01</span>
        </div>
        <img class="login-logo-img" src="/shared/logo.jpg" alt="${esc(BRAND_NAME)}" />
        <div class="login-art-foot">${esc(t('tagline'))}</div>
      </section>

      <section class="login-pane">
        <div class="login-card">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:14px;">
            <span class="eyebrow" style="margin:0;">${esc(BRAND_NAME)} ADMIN</span>
            <div class="lang-switch">
              ${SUPPORTED_LANGS.map((l) => `<button class="lang-btn ${l === getLang() ? 'active' : ''}" data-lang="${l}">${l.toUpperCase()}</button>`).join('')}
            </div>
          </div>

          <h1 style="margin:0 0 6px;font-size:24px;">${esc(t('login_title'))}</h1>
          <p style="margin:0 0 18px;color:var(--admin-muted);font-size:13px;">${esc(t('login_sub'))}</p>

          <div style="display:flex;flex-direction:column;gap:10px;">
            <div id="admin-google-slot">
              <button class="btn btn-block" id="adm-google-fb">G · Google</button>
            </div>
            <button class="btn provider-yandex btn-block" id="adm-yandex-btn">Я · Яндекс ID</button>
            <div id="admin-tg-slot">
              <button class="btn provider-telegram btn-block" id="adm-tg-fb">✈ · Telegram</button>
            </div>

            ${
              cfg.dev_login_enabled
                ? `<button class="btn btn-primary btn-block" id="adm-dev-btn">⚡ Quick Dev Admin Login</button>`
                : ''
            }

            <details style="margin-top:8px;">
              <summary style="cursor:pointer;color:var(--admin-muted);font-size:12.5px;font-weight:600;">${esc(t('token_login'))}</summary>
              <form id="token-login-form" style="display:flex;flex-direction:column;gap:8px;margin-top:10px;">
                <input class="input" name="token" type="password" placeholder="Bearer JWT..." required />
                <button class="btn btn-primary btn-sm" type="submit">${esc(t('login_title'))}</button>
              </form>
            </details>
          </div>
        </div>
      </section>
    </div>
  `;

  $root.querySelectorAll('[data-lang]').forEach((b) =>
    b.addEventListener('click', () => {
      setLang(b.dataset.lang);
      renderLogin();
    })
  );

  // Google
  if (cfg.google_client_id) {
    api('/api/v1/auth/challenge')
      .then((ch) => {
        const mount = () => {
          const slot = document.getElementById('admin-google-slot');
          if (!slot || !window.google?.accounts?.id) return;
          slot.innerHTML = '';
          window.google.accounts.id.initialize({
            client_id: cfg.google_client_id,
            nonce: ch.nonce,
            callback: async (resp) => {
              try {
                const auth = await api('/api/v1/auth/google', {
                  method: 'POST',
                  body: { credential: resp.credential, csrf_token: ch.csrf_token },
                });
                await finishLogin(auth.access_token, auth.user);
              } catch (err) {
                toast(err.message, true);
              }
            },
          });
          const btnWidth = Math.min(360, Math.max(230, slot.clientWidth || 300));
          window.google.accounts.id.renderButton(slot, { theme: 'outline', size: 'large', width: btnWidth });
        };
        if (!window.google?.accounts?.id) {
          const s = document.createElement('script');
          s.src = 'https://accounts.google.com/gsi/client';
          s.async = true;
          s.onload = mount;
          document.head.appendChild(s);
        } else mount();
      })
      .catch(() => {});
  } else {
    document.getElementById('adm-google-fb')?.addEventListener('click', () => toast('GOOGLE_CLIENT_ID not set in .env', true));
  }

  // Yandex
  document.getElementById('adm-yandex-btn')?.addEventListener('click', () => {
    if (!cfg.yandex_client_id) return toast('YANDEX_CLIENT_ID not set in .env', true);
    window.location.href = `${API_BASE}/api/v1/auth/yandex/start?return_to=${encodeURIComponent(window.location.href)}`;
  });

  // Telegram OpenID Connect (oauth.telegram.org) OR classic Widget fallback
  if (cfg.telegram_oidc_enabled) {
    document.getElementById('adm-tg-fb')?.addEventListener('click', () => {
      window.location.href = `${API_BASE}/api/v1/auth/telegram/start?return_to=${encodeURIComponent(window.location.href)}`;
    });
  } else if (cfg.telegram_bot_username) {
    const slot = document.getElementById('admin-tg-slot');
    if (slot) {
      slot.innerHTML = '';
      window.onMastozonAdminTg = async (tgUser) => {
        try {
          const ch = await api('/api/v1/auth/challenge');
          const auth = await api('/api/v1/auth/telegram', { method: 'POST', body: { ...tgUser, csrf_token: ch.csrf_token } });
          await finishLogin(auth.access_token, auth.user);
        } catch (err) {
          toast(err.message, true);
        }
      };
      const s = document.createElement('script');
      s.async = true;
      s.src = 'https://telegram.org/js/telegram-widget.js?22';
      s.setAttribute('data-telegram-login', cfg.telegram_bot_username);
      s.setAttribute('data-size', 'large');
      s.setAttribute('data-onauth', 'onMastozonAdminTg(user)');
      slot.appendChild(s);
    }
  } else {
    document.getElementById('adm-tg-fb')?.addEventListener('click', () => toast('TELEGRAM_BOT_USERNAME not set in .env', true));
  }

  // Dev Login
  document.getElementById('adm-dev-btn')?.addEventListener('click', async () => {
    try {
      const auth = await api('/api/v1/auth/dev', { method: 'POST', body: { email: 'admin@mastazon.ru', role: 'admin' } });
      await finishLogin(auth.access_token, auth.user);
    } catch (err) {
      toast(err.message, true);
    }
  });

  // Direct API token login
  document.getElementById('token-login-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const raw = new FormData(e.target).get('token')?.toString().trim();
    if (!raw) return;
    setToken(raw);
    try {
      const me = await api('/api/v1/users/me');
      await finishLogin(raw, me);
    } catch (err) {
      setToken(null);
      toast(err.message, true);
    }
  });
}

async function finishLogin(tok, user) {
  if (!isStaff(user)) {
    setToken(null);
    toast('Access denied: admin or moderator role required', true);
    return;
  }
  setToken(tok);
  state.user = user;
  if (!window.location.hash) window.location.hash = '#overview';
  await renderShell();
}

// =============================================================================
// ADMIN SHELL
// =============================================================================
function activeNavSection() {
  const h = (window.location.hash || '#overview').replace(/^#/, '');
  return h.split('/')[0] || 'overview';
}

async function renderShell() {
  if (!state.user) return renderLogin();
  const sec = activeNavSection();
  const isAdmin = state.user.role === 'admin';

  const navItems = [
    ['overview', t('nav_overview'), '⊞'],
    ['analytics', 'Аналитика', '📊'],
    ['anime', t('nav_anime'), '▤'],
    ['comments', t('nav_comments'), '💬'],
    ['reports', t('nav_reports'), '⚠'],
    ...(isAdmin ? [['team', 'Команда озвучки', '🎙'], ['users', t('nav_users'), '👥'], ['taxonomy', t('nav_taxonomy'), '🏷'], ['audit', t('nav_audit'), '📋']] : []),
    ['settings', t('nav_settings'), '⚙'],
  ];

  $root.innerHTML = `
    <div class="shell">
      <div class="sidebar-backdrop" id="sb-backdrop"></div>
      <aside class="sidebar" id="admin-sidebar">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
          <a class="sb-brand" href="#overview">
            <div class="sb-logo"><img src="/shared/logo.jpg" alt="${esc(BRAND_NAME)}" /></div>
            <div>
              <div class="sb-title">${esc(BRAND_NAME)}</div>
              <div class="sb-sub">${esc(t('control_room'))}</div>
            </div>
          </a>
          <button type="button" class="btn btn-sm sb-close-btn" id="sb-close-btn" aria-label="Close menu">×</button>
        </div>
        <div class="sb-label">${esc(t('workspace'))}</div>
        <nav class="sb-nav">
          ${navItems.map(([id, label, icon]) => `<a class="sb-link ${sec === id ? 'active' : ''}" href="#${id}"><span>${icon}</span><span>${esc(label)}</span></a>`).join('')}
        </nav>
        <div class="sb-foot">
          <div><span class="api-dot"></span>${esc(t('api_connected'))}</div>
          <button class="btn btn-sm btn-block" id="sb-logout">${esc(t('logout'))} ↗</button>
        </div>
      </aside>

      <div class="main-col">
        <header class="topbar">
          <div style="display:flex;align-items:center;gap:10px;min-width:0;">
            <button type="button" class="btn btn-sm sb-hamburger" id="sb-open-btn" aria-label="Open menu">☰</button>
            <div style="color:var(--admin-muted);font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">
              <span class="hide-sm">${esc(BRAND_NAME)} <span style="margin:0 8px;">/</span></span>
              <strong style="color:var(--admin-ink);">${esc(navItems.find((x) => x[0] === sec)?.[1] || sec)}</strong>
            </div>
          </div>
          <div class="topbar-right">
            <div class="lang-switch">
              ${SUPPORTED_LANGS.map((l) => `<button class="lang-btn ${l === getLang() ? 'active' : ''}" data-lang="${l}">${l.toUpperCase()}</button>`).join('')}
            </div>
            <span class="role-badge hide-sm">${esc(state.user.role)}</span>
            <div class="topbar-user hide-xs" style="text-align:right;line-height:1.2;">
              <div style="font-weight:700;font-size:13px;">${esc(state.user.display_name || state.user.username)}</div>
              <div style="font-size:11px;color:var(--admin-muted);">@${esc(state.user.username || '')}</div>
            </div>
          </div>
        </header>
        <main class="content" id="admin-content"></main>
      </div>
    </div>
  `;

  const closeDrawer = () => {
    document.getElementById('admin-sidebar')?.classList.remove('open');
    document.getElementById('sb-backdrop')?.classList.remove('open');
  };
  document.getElementById('sb-open-btn')?.addEventListener('click', () => {
    document.getElementById('admin-sidebar')?.classList.add('open');
    document.getElementById('sb-backdrop')?.classList.add('open');
  });
  document.getElementById('sb-close-btn')?.addEventListener('click', closeDrawer);
  document.getElementById('sb-backdrop')?.addEventListener('click', closeDrawer);
  $root.querySelectorAll('.sb-link').forEach((link) => link.addEventListener('click', closeDrawer));

  $root.querySelectorAll('[data-lang]').forEach((b) =>
    b.addEventListener('click', () => {
      setLang(b.dataset.lang);
      renderShell();
    })
  );
  document.getElementById('sb-logout')?.addEventListener('click', async () => {
    await api('/api/v1/auth/logout', { method: 'POST' }).catch(() => {});
    setToken(null);
    state.user = null;
    renderLogin();
  });

  await renderCurrentView();
}

async function renderCurrentView() {
  const $c = document.getElementById('admin-content');
  if (!$c) return;
  const parts = (window.location.hash || '#overview').replace(/^#/, '').split('/').filter(Boolean);
  const section = parts[0] || 'overview';

  try {
    if (section === 'overview') await viewOverview($c);
    else if (section === 'analytics') await viewAnalytics($c, { user: state.user, toast });
    else if (section === 'anime' && parts.length === 1) await viewAnimeList($c);
    else if (section === 'anime' && parts[2] === 'episode' && parts[3]) await viewEpisodeEditor($c, parts[1], parts[3]);
    else if (section === 'anime' && parts[1]) await viewAnimeEditor($c, parts[1]);
    else if (section === 'comments') await viewComments($c);
    else if (section === 'reports') await viewReports($c);
    else if (section === 'team') await viewTeam($c);
    else if (section === 'users') await viewUsers($c);
    else if (section === 'taxonomy') await viewTaxonomy($c);
    else if (section === 'audit') await viewAudit($c);
    else if (section === 'settings') await viewSettings($c);
    else await viewOverview($c);
  } catch (err) {
    $c.innerHTML = `<div class="card"><h3 style="margin:0 0 8px;">Error</h3><p style="color:var(--admin-red);">${esc(err.message)}</p></div>`;
  }
}

// =============================================================================
// 1. OVERVIEW
// =============================================================================
async function viewOverview($c) {
  const data = await api('/api/v1/admin/overview');
  const k = data.counts || {};
  $c.innerHTML = `
    <div class="page-head">
      <div>
        <div class="eyebrow">CONTROL ROOM</div>
        <h1>${esc(t('nav_overview'))}</h1>
        <p class="page-sub">${esc(state.user.display_name || state.user.username)}</p>
      </div>
      ${state.user.role === 'admin' ? `<button class="btn btn-primary" id="btn-create-anime">${esc(t('add_anime'))}</button>` : ''}
    </div>

    <div class="kpi-grid">
      <div class="card"><div class="kpi-meta">${esc(t('kpi_titles'))}</div><div class="kpi-val">${k.anime ?? 0}</div><div class="kpi-meta">${k.published_anime ?? 0} pub · ${k.draft_anime ?? 0} draft</div></div>
      <div class="card"><div class="kpi-meta">${esc(t('kpi_episodes'))}</div><div class="kpi-val">${k.episodes ?? 0}</div><div class="kpi-meta">${k.scheduled_episodes ?? 0} scheduled</div></div>
      <div class="card"><div class="kpi-meta">${esc(t('kpi_users'))}</div><div class="kpi-val">${k.users ?? 0}</div><div class="kpi-meta">${k.banned_users ?? 0} banned</div></div>
      <div class="card"><div class="kpi-meta">${esc(t('kpi_reports'))}</div><div class="kpi-val">${k.open_reports ?? 0}</div><div class="kpi-meta">${k.pending_comments ?? 0} pending comments</div></div>
    </div>

    <div class="two-col">
      <div style="display:flex;flex-direction:column;gap:18px;">
        <div class="card">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:14px;">
            <h3 style="margin:0;">${esc(t('recent_changes'))}</h3>
            <a href="#anime" style="color:var(--admin-accent);font-weight:700;font-size:13px;">→</a>
          </div>
          <div style="display:flex;flex-direction:column;gap:10px;">
            ${(data.recent_anime || [])
              .map(
                (a) => `
              <a class="row-item" href="#anime/${esc(a.id)}">
                <div style="display:flex;align-items:center;gap:12px;">
                  ${a.poster_url ? `<img class="thumb-sm" src="${esc(a.poster_url)}" alt="" />` : `<div class="thumb-sm"></div>`}
                  <div>
                    <div style="font-weight:700;">${esc(a.title)}</div>
                    <div style="font-size:12px;color:var(--admin-muted);">${esc(a.format.toUpperCase())} · ${a.available_episode_count} ep · ${a.release_year || '—'}</div>
                  </div>
                </div>
                ${statusBadge(a.publication_status)}
              </a>`
              )
              .join('')}
          </div>
        </div>

        <div class="card">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:14px;">
            <h3 style="margin:0;">${esc(t('open_reports'))}</h3>
            <a href="#reports" style="color:var(--admin-accent);font-weight:700;font-size:13px;">→</a>
          </div>
          <div style="display:flex;flex-direction:column;gap:10px;">
            ${(data.recent_reports || [])
              .map(
                (r) => `
              <a class="row-item" href="#reports">
                <div>
                  <div style="font-weight:700;">${esc(r.reason)}</div>
                  <div style="font-size:12px;color:var(--admin-muted);">${esc(r.anime_title || 'General')} · ${new Date(r.created_at).toLocaleString()}</div>
                </div>
                ${statusBadge(r.status)}
              </a>`
              )
              .join('') || `<div style="color:var(--admin-muted);">No open reports.</div>`}
          </div>
        </div>
      </div>

      <div style="display:flex;flex-direction:column;gap:18px;">
        <div class="card" style="display:flex;flex-direction:column;gap:10px;">
          <h3 style="margin:0 0 6px;">${esc(t('quick_actions'))}</h3>
          <a class="row-item" href="#anime"><span>${esc(t('nav_anime'))}</span><span>↗</span></a>
          <a class="row-item" href="#comments"><span>${esc(t('nav_comments'))}</span><span>↗</span></a>
          <a class="row-item" href="#reports"><span>${esc(t('nav_reports'))}</span><span>↗</span></a>
          ${state.user.role === 'admin' ? `<a class="row-item" href="#users"><span>${esc(t('nav_users'))}</span><span>↗</span></a>` : ''}
        </div>
        <div class="card">
          <div class="eyebrow">DUB STUDIO</div>
          <h3 style="margin:0 0 6px;">${esc(t('only_brand_dub'))}</h3>
          <p style="margin:0;color:var(--admin-muted);font-size:13px;">Single-voice dubbing workflow, scheduled releases, skip markers, and multi-language catalog.</p>
        </div>
      </div>
    </div>
  `;

  document.getElementById('btn-create-anime')?.addEventListener('click', openCreateAnimeModal);
}

// =============================================================================
// 2. ANIME CATALOG LIST & CREATE MODAL
// =============================================================================
function openCreateAnimeModal() {
  openModal(`
    <h2 style="margin:0 0 14px;">${esc(t('add_anime'))}</h2>
    <form id="create-anime-form" style="display:flex;flex-direction:column;gap:12px;">
      <div class="field"><label>Название *</label><input class="input" name="title" required /></div>
      <div class="field"><label>Slug *</label><input class="input" name="slug" required pattern="^[a-z0-9]+(-[a-z0-9]+)*$" placeholder="my-anime-slug" /></div>
      <div class="grid-2">
        <div class="field">
          <label>Format</label>
          <select class="select" name="format">
            ${['tv', 'movie', 'ova', 'ona', 'special'].map((f) => `<option value="${f}">${f}</option>`).join('')}
          </select>
        </div>
        <div class="field"><label>Year</label><input class="input" type="number" name="release_year" value="2026" /></div>
      </div>
      <div style="display:flex;gap:8px;justify-content:flex-end;margin-top:8px;">
        <button type="button" class="btn" id="m-cancel">Cancel</button>
        <button type="submit" class="btn btn-primary">${esc(t('save'))}</button>
      </div>
    </form>
  `);
  const form = document.getElementById('create-anime-form');
  form.title.addEventListener('input', () => {
    if (!form.slug.dataset.touched) {
      form.slug.value = form.title.value
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '');
    }
  });
  form.slug.addEventListener('input', () => { form.slug.dataset.touched = '1'; });
  document.getElementById('m-cancel')?.addEventListener('click', closeModal);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(form);
    try {
      const created = await api('/api/v1/admin/anime', {
        method: 'POST',
        body: {
          title: fd.get('title'),
          slug: fd.get('slug'),
          format: fd.get('format'),
          release_year: fd.get('release_year') ? Number(fd.get('release_year')) : null,
        },
      });
      closeModal();
      go(`#anime/${created.id}`);
    } catch (err) {
      toast(err.message, true);
    }
  });
}

async function viewAnimeList($c) {
  const sp = new URLSearchParams({ page: String(state.animePage), limit: '20' });
  if (state.animeFilterStatus) sp.set('publication_status', state.animeFilterStatus);
  if (state.animeSearch) sp.set('q', state.animeSearch);
  const data = await api(`/api/v1/admin/anime?${sp.toString()}`);

  $c.innerHTML = `
    <div class="page-head">
      <div><div class="eyebrow">CATALOG</div><h1>${esc(t('nav_anime'))}</h1></div>
      ${state.user.role === 'admin' ? `<button class="btn btn-primary" id="btn-add-anime">${esc(t('add_anime'))}</button>` : ''}
    </div>

    <div class="card">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;margin-bottom:14px;">
        <div class="pill-tabs" style="margin:0;">
          ${[
            ['', t('all_statuses')],
            ['published', t('published')],
            ['draft', t('draft')],
            ['archived', t('archived')],
          ]
            .map(([val, lbl]) => `<button class="pill ${state.animeFilterStatus === val ? 'active' : ''}" data-st="${val}">${esc(lbl)}</button>`)
            .join('')}
        </div>
        <form id="anime-search-form" style="display:flex;gap:8px;">
          <input class="input" name="q" value="${esc(state.animeSearch)}" placeholder="Search..." style="width:220px;" />
          <button class="btn btn-sm" type="submit">🔍</button>
        </form>
      </div>

      <div class="table-wrap">
        <table>
          <thead><tr><th>Title</th><th>Format</th><th>Year</th><th>Episodes</th><th>Status</th><th></th></tr></thead>
          <tbody>
            ${(data.items || [])
              .map(
                (a) => `
              <tr>
                <td>
                  <div style="display:flex;align-items:center;gap:10px;">
                    ${a.poster_url ? `<img class="thumb-sm" src="${esc(a.poster_url)}" alt="" />` : `<div class="thumb-sm"></div>`}
                    <div><div style="font-weight:700;">${esc(a.title)}</div><div style="font-size:12px;color:var(--admin-muted);">${esc(a.slug)}</div></div>
                  </div>
                </td>
                <td>${esc(a.format.toUpperCase())}</td>
                <td>${a.release_year || '—'}</td>
                <td>${a.published_episode_count} / ${a.added_episode_count}</td>
                <td>${statusBadge(a.publication_status)}</td>
                <td><a class="btn btn-sm" href="#anime/${esc(a.id)}">Edit →</a></td>
              </tr>`
              )
              .join('')}
          </tbody>
        </table>
      </div>
    </div>
  `;

  document.getElementById('btn-add-anime')?.addEventListener('click', openCreateAnimeModal);
  $c.querySelectorAll('[data-st]').forEach((b) =>
    b.addEventListener('click', () => {
      state.animeFilterStatus = b.dataset.st;
      state.animePage = 1;
      viewAnimeList($c);
    })
  );
  document.getElementById('anime-search-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    state.animeSearch = new FormData(e.target).get('q')?.toString().trim() || '';
    state.animePage = 1;
    viewAnimeList($c);
  });
}

// =============================================================================
// 3. 5-TAB ANIME EDITOR
// =============================================================================
async function viewAnimeEditor($c, animeId) {
  const anime = await api(`/api/v1/admin/anime/${animeId}`);
  const tabs = [
    ['details', t('tab_details')],
    ['seasons', t('tab_seasons')],
    ['taxonomy', t('tab_taxonomy')],
    ['translations', t('tab_translations')],
    ['relations', t('tab_relations')],
  ];

  $c.innerHTML = `
    <div style="margin-bottom:14px;"><a href="#anime" style="color:var(--admin-muted);">${esc(t('back_catalog'))}</a></div>
    <div class="page-head">
      <div>
        <div class="eyebrow">CATALOG / EDIT</div>
        <h1>${esc(anime.title)}</h1>
        <div class="page-sub">${esc(anime.slug)}</div>
      </div>
      ${statusBadge(anime.publication_status)}
    </div>

    <div class="tabs">
      ${tabs.map(([id, lbl]) => `<button class="tab-btn ${state.animeTab === id ? 'active' : ''}" data-atab="${id}">${esc(lbl)}</button>`).join('')}
    </div>
    <div id="anime-tab-body"></div>
  `;

  $c.querySelectorAll('[data-atab]').forEach((b) =>
    b.addEventListener('click', () => {
      state.animeTab = b.dataset.atab;
      viewAnimeEditor($c, animeId);
    })
  );

  const $body = document.getElementById('anime-tab-body');
  if (state.animeTab === 'details') await renderAnimeDetailsTab($body, anime);
  else if (state.animeTab === 'seasons') await renderAnimeSeasonsTab($body, anime);
  else if (state.animeTab === 'taxonomy') await renderAnimeTaxonomyTab($body, anime);
  else if (state.animeTab === 'translations') await renderAnimeTranslationsTab($body, anime);
  else if (state.animeTab === 'relations') await renderAnimeRelationsTab($body, anime);
}

async function renderAnimeDetailsTab($b, a) {
  $b.innerHTML = `
    <div class="two-col">
      <form class="card" id="anime-edit-form" style="display:flex;flex-direction:column;gap:14px;">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;">
          <h3 style="margin:0;">${esc(t('tab_details'))}</h3>
          <button type="button" class="btn btn-primary btn-sm" id="btn-ai-autofill">${esc(t('ai_autofill'))}</button>
        </div>
        <div class="grid-2">
          <div class="field"><label>Title *</label><input class="input" name="title" value="${esc(a.title)}" required /></div>
          <div class="field"><label>Slug *</label><input class="input" name="slug" value="${esc(a.slug)}" required /></div>
          <div class="field"><label>Original title</label><input class="input" name="title_original" value="${esc(a.title_original || '')}" /></div>
          <div class="field"><label>English title</label><input class="input" name="title_english" value="${esc(a.title_english || '')}" /></div>
        </div>
        <div class="field"><label>Description</label><textarea class="textarea" name="description">${esc(a.description || '')}</textarea></div>
        <div class="grid-2">
          <div class="field"><label>Format</label><select class="select" name="format">${['tv', 'movie', 'ova', 'ona', 'special'].map((v) => `<option value="${v}" ${a.format === v ? 'selected' : ''}>${v}</option>`).join('')}</select></div>
          <div class="field"><label>Publication status</label><select class="select" name="publication_status">${['draft', 'published', 'archived'].map((v) => `<option value="${v}" ${a.publication_status === v ? 'selected' : ''}>${v}</option>`).join('')}</select></div>
          <div class="field"><label>Release status</label><select class="select" name="release_status">${['announced', 'airing', 'finished', 'hiatus', 'cancelled'].map((v) => `<option value="${v}" ${a.release_status === v ? 'selected' : ''}>${v}</option>`).join('')}</select></div>
          <div class="field"><label>Dub status</label><select class="select" name="dub_status">${['planned', 'in_progress', 'finished', 'paused', 'cancelled'].map((v) => `<option value="${v}" ${a.dub_status === v ? 'selected' : ''}>${v}</option>`).join('')}</select></div>
          <div class="field"><label>Release year</label><input class="input" type="number" name="release_year" value="${a.release_year ?? ''}" /></div>
          <div class="field"><label>Broadcast season</label><select class="select" name="broadcast_season"><option value="">—</option>${['winter', 'spring', 'summer', 'autumn'].map((v) => `<option value="${v}" ${a.broadcast_season === v ? 'selected' : ''}>${v}</option>`).join('')}</select></div>
          <div class="field"><label>Age rating</label><select class="select" name="age_rating"><option value="">—</option>${[0, 6, 12, 16, 18].map((v) => `<option value="${v}" ${a.age_rating === v ? 'selected' : ''}>${v}+</option>`).join('')}</select></div>
          <div class="field"><label>Default duration (sec)</label><input class="input" type="number" name="default_duration_seconds" value="${a.default_duration_seconds ?? ''}" /></div>
          <div class="field"><label>First aired</label><input class="input" type="date" name="first_aired_on" value="${esc(a.first_aired_on || '')}" /></div>
          <div class="field"><label>Last aired</label><input class="input" type="date" name="last_aired_on" value="${esc(a.last_aired_on || '')}" /></div>
        </div>
        <div class="field"><label>Poster URL</label><input class="input" name="poster_url" value="${esc(a.poster_url || '')}" /></div>
        <div class="field"><label>Banner URL</label><input class="input" name="banner_url" value="${esc(a.banner_url || '')}" /></div>
        <div class="field"><label>Trailer URL</label><input class="input" name="trailer_url" value="${esc(a.trailer_url || '')}" /></div>
        <div><button class="btn btn-primary" type="submit">${esc(t('save'))}</button></div>
      </form>

      <div style="display:flex;flex-direction:column;gap:16px;">
        <div class="card" style="display:flex;flex-direction:column;gap:12px;">
          <h3 style="margin:0;">Media Upload (PNG/JPEG/WebP, 10MB)</h3>
          <div class="field">
            <label>Upload Poster</label>
            <input type="file" id="upload-poster" accept="image/png,image/jpeg,image/webp" />
          </div>
          <div class="field">
            <label>Upload Banner</label>
            <input type="file" id="upload-banner" accept="image/png,image/jpeg,image/webp" />
          </div>
        </div>

        <div class="card" style="display:flex;flex-direction:column;gap:10px;">
          <h3 style="margin:0;color:var(--admin-red);">Danger Zone</h3>
          <button class="btn btn-sm" id="btn-archive-anime">${esc(t('archive'))}</button>
          <button class="btn btn-danger btn-sm" id="btn-perm-del-anime">${esc(t('permanent_delete'))}</button>
        </div>
      </div>
    </div>
  `;

  const form = document.getElementById('anime-edit-form');
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(form);
    try {
      await api(`/api/v1/admin/anime/${a.id}`, {
        method: 'PATCH',
        body: {
          title: fd.get('title'),
          slug: fd.get('slug'),
          title_original: fd.get('title_original') || null,
          title_english: fd.get('title_english') || null,
          description: fd.get('description') || '',
          format: fd.get('format'),
          publication_status: fd.get('publication_status'),
          release_status: fd.get('release_status'),
          dub_status: fd.get('dub_status'),
          release_year: fd.get('release_year') ? Number(fd.get('release_year')) : null,
          broadcast_season: fd.get('broadcast_season') || null,
          age_rating: fd.get('age_rating') !== '' ? Number(fd.get('age_rating')) : null,
          default_duration_seconds: fd.get('default_duration_seconds') ? Number(fd.get('default_duration_seconds')) : null,
          first_aired_on: fd.get('first_aired_on') || null,
          last_aired_on: fd.get('last_aired_on') || null,
          poster_url: fd.get('poster_url') || null,
          banner_url: fd.get('banner_url') || null,
          trailer_url: fd.get('trailer_url') || null,
        },
      });
      toast(t('saved'));
      renderCurrentView();
    } catch (err) {
      toast(err.message, true);
    }
  });

  document.getElementById('btn-ai-autofill')?.addEventListener('click', async () => {
    try {
      const res = await api('/api/v1/admin/ai-autofill', {
        method: 'POST',
        body: { title: form.title.value, title_original: form.title_original.value, slug: form.slug.value },
      });
      if (res.title) form.title.value = res.title;
      if (res.title_original) form.title_original.value = res.title_original;
      if (res.title_english) form.title_english.value = res.title_english;
      if (res.description) form.description.value = res.description;
      if (res.format) form.format.value = res.format;
      if (res.release_year) form.release_year.value = res.release_year;
      if (res.broadcast_season) form.broadcast_season.value = res.broadcast_season;
      if (res.age_rating !== null) form.age_rating.value = String(res.age_rating);
      toast('AI metadata filled — review and save!');
    } catch (err) {
      toast(err.message, true);
    }
  });

  const handleImg = (inputId, fieldName) => {
    document.getElementById(inputId)?.addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      const fd = new FormData();
      fd.append('file', file);
      try {
        const uploaded = await api('/api/v1/admin/images', { method: 'POST', formData: fd });
        form[fieldName].value = uploaded.url;
        await api(`/api/v1/admin/anime/${a.id}`, { method: 'PATCH', body: { [fieldName]: uploaded.url } });
        toast(t('saved'));
      } catch (err) {
        toast(err.message, true);
      }
    });
  };
  handleImg('upload-poster', 'poster_url');
  handleImg('upload-banner', 'banner_url');

  document.getElementById('btn-archive-anime')?.addEventListener('click', async () => {
    await api(`/api/v1/admin/anime/${a.id}`, { method: 'DELETE' });
    toast('Archived');
    renderCurrentView();
  });
  document.getElementById('btn-perm-del-anime')?.addEventListener('click', async () => {
    const confirmVal = window.prompt(`Type slug "${a.slug}" to permanently delete:`);
    if (!confirmVal) return;
    try {
      await api(`/api/v1/admin/anime/${a.id}/permanent`, { method: 'DELETE', body: { confirm: confirmVal } });
      toast('Deleted permanently');
      go('#anime');
    } catch (err) {
      toast(err.message, true);
    }
  });
}

async function renderAnimeSeasonsTab($b, a) {
  const seasons = await api(`/api/v1/admin/anime/${a.id}/seasons`);
  const episodesBySeason = await Promise.all(
    seasons.map((s) => api(`/api/v1/admin/seasons/${s.id}/episodes`))
  );

  $b.innerHTML = `
    <div style="display:flex;justify-content:flex-end;margin-bottom:14px;">
      <button class="btn btn-primary btn-sm" id="btn-new-season">${esc(t('add_season'))}</button>
    </div>
    <div style="display:flex;flex-direction:column;gap:16px;">
      ${seasons
        .map((s, idx) => {
          const eps = episodesBySeason[idx] || [];
          return `
            <div class="card">
              <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;margin-bottom:12px;">
                <div>
                  <h3 style="margin:0;">Season ${s.number}${s.title ? ` — ${esc(s.title)}` : ''}</h3>
                  <div style="font-size:12px;color:var(--admin-muted);">${eps.length} episodes · Year: ${s.release_year || '—'}</div>
                </div>
                <div style="display:flex;gap:8px;">
                  <button class="btn btn-primary btn-sm" data-add-ep="${esc(s.id)}" data-next-num="${eps.length + 1}">${esc(t('add_episode'))}</button>
                  <button class="btn btn-danger btn-sm" data-del-season="${esc(s.id)}">×</button>
                </div>
              </div>
              <div style="display:flex;flex-direction:column;gap:8px;">
                ${eps
                  .map(
                    (ep) => `
                  <a class="row-item" href="#anime/${esc(a.id)}/episode/${esc(ep.id)}">
                    <div>
                      <strong>Ep ${esc(ep.display_number || ep.number)}</strong>${ep.title ? ` · ${esc(ep.title)}` : ''}
                      <div style="font-size:12px;color:var(--admin-muted);">Sources: ${ep.source_count}</div>
                    </div>
                    ${statusBadge(ep.publication_status)}
                  </a>`
                  )
                  .join('') || `<div style="color:var(--admin-muted);">No episodes yet.</div>`}
              </div>
            </div>`;
        })
        .join('') || `<div class="card" style="color:var(--admin-muted);">No seasons yet.</div>`}
    </div>
  `;

  document.getElementById('btn-new-season')?.addEventListener('click', async () => {
    const num = Number(window.prompt('Season number:', String(seasons.length + 1)));
    if (!Number.isFinite(num)) return;
    const title = window.prompt('Season title (optional):', `${num} сезон`) || null;
    try {
      await api(`/api/v1/admin/anime/${a.id}/seasons`, { method: 'POST', body: { number: num, title } });
      renderAnimeSeasonsTab($b, a);
    } catch (err) {
      toast(err.message, true);
    }
  });

  $b.querySelectorAll('[data-add-ep]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        const ep = await api(`/api/v1/admin/seasons/${btn.dataset.addEp}/episodes`, {
          method: 'POST',
          body: { number: Number(btn.dataset.nextNum) || 1 },
        });
        go(`#anime/${a.id}/episode/${ep.id}`);
      } catch (err) {
        toast(err.message, true);
      }
    });
  });

  $b.querySelectorAll('[data-del-season]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await api(`/api/v1/admin/seasons/${btn.dataset.delSeason}`, { method: 'DELETE' });
        renderAnimeSeasonsTab($b, a);
      } catch (err) {
        toast(err.message, true);
      }
    });
  });
}

async function renderAnimeTaxonomyTab($b, a) {
  const [genres, tags, studios] = await Promise.all([api('/api/v1/genres'), api('/api/v1/tags'), api('/api/v1/studios')]);
  const gSet = new Set(a.genre_ids || []);
  const tSet = new Set(a.tag_ids || []);
  const sSet = new Set(a.studio_ids || []);

  $b.innerHTML = `
    <form class="card" id="anime-tax-form" style="display:flex;flex-direction:column;gap:18px;">
      <div>
        <h3 style="margin:0 0 10px;">${esc(t('genres'))}</h3>
        <div style="display:flex;flex-wrap:wrap;gap:8px;">
          ${genres.map((g) => `<label class="pill"><input type="checkbox" name="genre_ids" value="${esc(g.id)}" ${gSet.has(g.id) ? 'checked' : ''} /> ${esc(g.name_ru || g.name_uz)}</label>`).join('')}
        </div>
      </div>
      <div>
        <h3 style="margin:0 0 10px;">${esc(t('tags'))}</h3>
        <div style="display:flex;flex-wrap:wrap;gap:8px;">
          ${tags.map((g) => `<label class="pill"><input type="checkbox" name="tag_ids" value="${esc(g.id)}" ${tSet.has(g.id) ? 'checked' : ''} /> ${esc(g.name_ru || g.name_uz)}</label>`).join('')}
        </div>
      </div>
      <div>
        <h3 style="margin:0 0 10px;">${esc(t('studios'))}</h3>
        <div style="display:flex;flex-wrap:wrap;gap:8px;">
          ${studios.map((s) => `<label class="pill"><input type="checkbox" name="studio_ids" value="${esc(s.id)}" ${sSet.has(s.id) ? 'checked' : ''} /> ${esc(s.name)}</label>`).join('')}
        </div>
      </div>
      <div><button class="btn btn-primary" type="submit">${esc(t('save'))}</button></div>
    </form>
  `;

  document.getElementById('anime-tax-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    try {
      await api(`/api/v1/admin/anime/${a.id}/taxonomy`, {
        method: 'PUT',
        body: {
          genre_ids: fd.getAll('genre_ids'),
          tag_ids: fd.getAll('tag_ids'),
          studio_ids: fd.getAll('studio_ids'),
        },
      });
      toast(t('saved'));
    } catch (err) {
      toast(err.message, true);
    }
  });
}

async function renderAnimeTranslationsTab($b, a) {
  $b.innerHTML = `
    <div class="two-col">
      <div class="card" style="display:flex;flex-direction:column;gap:14px;">
        <h3 style="margin:0;">Translations</h3>
        ${(a.translations || [])
          .map(
            (tr) => `
          <div class="row-item">
            <div><strong>[${esc(tr.language)}] ${esc(tr.title)}</strong><div style="font-size:12px;color:var(--admin-muted);">${esc((tr.description || '').slice(0, 120))}</div></div>
            <button class="btn btn-danger btn-sm" data-del-tr="${esc(tr.language)}">×</button>
          </div>`
          )
          .join('')}
        <form id="tr-form" style="display:flex;flex-direction:column;gap:10px;">
          <div class="grid-2">
            <input class="input" name="language" placeholder="uz / en / ru" required />
            <input class="input" name="title" placeholder="Translated title" required />
          </div>
          <textarea class="textarea" name="description" placeholder="Translated synopsis"></textarea>
          <button class="btn btn-primary btn-sm" type="submit">${esc(t('save'))}</button>
        </form>
      </div>

      <div class="card" style="display:flex;flex-direction:column;gap:14px;">
        <h3 style="margin:0;">External IDs (AniList / MAL)</h3>
        ${(a.external_ids || [])
          .map(
            (ex) => `
          <div class="row-item">
            <div><strong>${esc(ex.provider)}</strong>: ${esc(ex.external_id)}</div>
            <button class="btn btn-danger btn-sm" data-del-ext="${esc(ex.provider)}">×</button>
          </div>`
          )
          .join('')}
        <form id="ext-form" style="display:flex;flex-direction:column;gap:10px;">
          <input class="input" name="provider" placeholder="anilist / mal / shikimori" required />
          <input class="input" name="external_id" placeholder="12345" required />
          <button class="btn btn-primary btn-sm" type="submit">${esc(t('save'))}</button>
        </form>
      </div>
    </div>
  `;

  document.getElementById('tr-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    await api(`/api/v1/admin/anime/${a.id}/translations/${encodeURIComponent(fd.get('language'))}`, {
      method: 'PUT',
      body: { title: fd.get('title'), description: fd.get('description') },
    });
    renderCurrentView();
  });
  $b.querySelectorAll('[data-del-tr]').forEach((b) =>
    b.addEventListener('click', async () => {
      await api(`/api/v1/admin/anime/${a.id}/translations/${encodeURIComponent(b.dataset.delTr)}`, { method: 'DELETE' });
      renderCurrentView();
    })
  );
  document.getElementById('ext-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    await api(`/api/v1/admin/anime/${a.id}/external-ids`, {
      method: 'PUT',
      body: { provider: fd.get('provider'), external_id: fd.get('external_id') },
    });
    renderCurrentView();
  });
  $b.querySelectorAll('[data-del-ext]').forEach((b) =>
    b.addEventListener('click', async () => {
      await api(`/api/v1/admin/anime/${a.id}/external-ids/${encodeURIComponent(b.dataset.delExt)}`, { method: 'DELETE' });
      renderCurrentView();
    })
  );
}

async function renderAnimeRelationsTab($b, a) {
  const allAnime = await api('/api/v1/admin/anime?limit=100');
  const others = (allAnime.items || []).filter((x) => x.id !== a.id);

  $b.innerHTML = `
    <div class="card" style="display:flex;flex-direction:column;gap:14px;">
      <h3 style="margin:0;">${esc(t('tab_relations'))}</h3>
      ${(a.relations || [])
        .map(
          (r) => `
        <div class="row-item">
          <div><span class="badge">${esc(r.relation_type)}</span> <strong style="margin-left:8px;">${esc(r.related_title)}</strong></div>
          <button class="btn btn-danger btn-sm" data-del-rel-id="${esc(r.related_anime_id)}" data-del-rel-type="${esc(r.relation_type)}">×</button>
        </div>`
        )
        .join('') || `<div style="color:var(--admin-muted);">No relations linked.</div>`}

      <form id="rel-form" class="grid-2" style="align-items:end;">
        <div class="field">
          <label>Related Anime</label>
          <select class="select" name="related_anime_id" required>
            ${others.map((o) => `<option value="${esc(o.id)}">${esc(o.title)}</option>`).join('')}
          </select>
        </div>
        <div class="field">
          <label>Relation Type</label>
          <select class="select" name="relation_type">
            ${['prequel', 'sequel', 'side_story', 'spin_off', 'alternative', 'other'].map((rt) => `<option value="${rt}">${rt}</option>`).join('')}
          </select>
        </div>
        <div><button class="btn btn-primary btn-sm" type="submit">+ Link</button></div>
      </form>
    </div>
  `;

  document.getElementById('rel-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    await api(`/api/v1/admin/anime/${a.id}/relations`, {
      method: 'POST',
      body: { related_anime_id: fd.get('related_anime_id'), relation_type: fd.get('relation_type') },
    });
    renderCurrentView();
  });
  $b.querySelectorAll('[data-del-rel-id]').forEach((b) =>
    b.addEventListener('click', async () => {
      await api(`/api/v1/admin/anime/${a.id}/relations`, {
        method: 'DELETE',
        body: { related_anime_id: b.dataset.delRelId, relation_type: b.dataset.delRelType },
      });
      renderCurrentView();
    })
  );
}

// =============================================================================
// 4. EPISODE EDITOR (MP4 UPLOAD, DIRECT SOURCES, PREVIEW, SUBTITLES, MARKERS)
// =============================================================================
async function viewEpisodeEditor($c, animeId, epId) {
  const [ep, teamMembers] = await Promise.all([
    api(`/api/v1/admin/episodes/${epId}`),
    api('/api/team').catch(() => []),
  ]);
  const membersList = Array.isArray(teamMembers) ? teamMembers : [];
  const markerMap = Object.fromEntries((ep.markers || []).map((m) => [m.kind, m]));

  $c.innerHTML = `
    <div style="margin-bottom:14px;"><a href="#anime/${esc(animeId)}" style="color:var(--admin-muted);">${esc(t('back_seasons'))}</a></div>
    <div class="page-head">
      <div>
        <div class="eyebrow">CATALOG / EPISODE</div>
        <h1>${esc(ep.title || `Episode ${ep.number}`)}</h1>
        <div class="page-sub">${esc(ep.anime_title)} · S${ep.season_number}E${ep.number}</div>
      </div>
      ${statusBadge(ep.publication_status)}
    </div>

    <div style="display:flex;flex-direction:column;gap:18px;">
      <form class="card" id="ep-meta-form" style="display:flex;flex-direction:column;gap:12px;">
        <h3 style="margin:0;">Episode Parameters</h3>
        <div class="grid-2">
          <div class="field"><label>Number *</label><input class="input" type="number" name="number" value="${ep.number}" required /></div>
          <div class="field"><label>Display number</label><input class="input" name="display_number" value="${esc(ep.display_number || '')}" /></div>
          <div class="field"><label>Title</label><input class="input" name="title" value="${esc(ep.title || '')}" /></div>
          <div class="field"><label>Duration (seconds)</label><input class="input" type="number" name="duration_seconds" value="${ep.duration_seconds ?? ''}" /></div>
          <div class="field">
            <label>Publication status</label>
            <select class="select" name="publication_status">
              ${['draft', 'published', 'archived'].map((v) => `<option value="${v}" ${ep.publication_status === v ? 'selected' : ''}>${v}</option>`).join('')}
            </select>
          </div>
          <div class="field"><label>Scheduled publish (ISO)</label><input class="input" name="scheduled_publish_at" value="${esc(ep.scheduled_publish_at || '')}" placeholder="2026-12-31T18:00:00Z" /></div>
        </div>
        <div class="field"><label>Description</label><textarea class="textarea" name="description">${esc(ep.description || '')}</textarea></div>
        <div class="field"><label>Thumbnail URL</label><input class="input" name="thumbnail_url" value="${esc(ep.thumbnail_url || '')}" /></div>

        <div style="border-top:1px solid var(--admin-line);padding-top:14px;margin-top:4px;display:flex;flex-direction:column;gap:10px;">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;">
            <div>
              <strong style="font-size:15px;">🎙 Актёры озвучки</strong>
              <div style="font-size:12px;color:var(--admin-muted);">Привязка персонажей к участникам команды (сохраняется вместе с серией)</div>
            </div>
            <div style="display:flex;gap:8px;flex-wrap:wrap;">
              <button type="button" class="btn btn-sm" id="btn-add-cast-row">+ Добавить строку</button>
              <button type="button" class="btn btn-sm" id="btn-save-ep-cast">Сохранить озвучку</button>
            </div>
          </div>
          <datalist id="team-members-datalist">
            ${membersList.map((m) => `<option value="${esc(m.username)}">${esc(m.display_name)} (${esc(m.role || 'Актёр')})</option>`).join('')}
          </datalist>
          <div id="ep-cast-rows" style="display:flex;flex-direction:column;gap:8px;"></div>
        </div>

        <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;">
          <button class="btn btn-primary" type="submit">${esc(t('save'))}</button>
          <input type="file" id="ep-thumb-upload" accept="image/png,image/jpeg,image/webp" />
          <button type="button" class="btn btn-danger btn-sm" id="ep-perm-del" style="margin-left:auto;">${esc(t('permanent_delete'))}</button>
        </div>
      </form>

      <div class="card" style="display:flex;flex-direction:column;gap:14px;">
        <h3 style="margin:0;">${esc(t('video_sources'))}</h3>
        ${(ep.sources || [])
          .map(
            (s) => `
          <div class="row-item">
            <div>
              <strong>${esc(s.source_name)} · ${s.height}p (${esc(s.protocol.toUpperCase())})</strong>
              ${s.is_default ? '<span class="badge badge-green" style="margin-left:6px;">default</span>' : ''}
              <div style="font-size:12px;color:var(--admin-muted);word-break:break-all;">${esc(s.url)}</div>
            </div>
            <div style="display:flex;gap:6px;flex-shrink:0;">
              <button class="btn btn-sm" data-preview-src="${esc(s.id)}">${esc(t('preview_5m'))}</button>
              ${!s.is_default ? `<button class="btn btn-sm" data-default-src="${esc(s.id)}">${esc(t('set_default'))}</button>` : ''}
              <button class="btn btn-danger btn-sm" data-del-src="${esc(s.id)}">×</button>
            </div>
          </div>`
          )
          .join('') || `<div style="color:var(--admin-muted);">No video sources yet.</div>`}

        <form id="src-hls-form" style="display:flex;flex-direction:column;gap:10px;padding:16px;border:1px solid var(--brand-accent-border);border-radius:12px;background:var(--admin-panel2);">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
            <strong>⚡ HLS ABR Auto-Transcode (1080p · 720p · 480p · 360p · 240p)</strong>
            <span class="badge badge-green">6s .ts + master.m3u8</span>
          </div>
          <div class="grid-2" style="align-items:center;">
            <input type="file" name="file" accept="video/mp4,video/x-matroska,video/quicktime,video/webm,.mp4,.mkv,.mov,.webm" required />
            <div style="display:flex;gap:8px;align-items:center;">
              <input class="input" name="source_name" value="main" placeholder="source name" />
              <button class="btn btn-primary btn-sm" type="submit" style="white-space:nowrap;">↑ Upload & Transcode</button>
            </div>
          </div>
          <div class="progress-bar" id="hls-upload-progress-wrap" style="display:none;"><div id="hls-upload-progress" style="width:0%"></div></div>
        </form>

        <div id="hls-jobs-list" style="display:flex;flex-direction:column;gap:8px;">
          ${(ep.transcode_jobs || [])
            .map(
              (j) => `
            <div class="row-item" style="flex-direction:column;align-items:stretch;gap:6px;">
              <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;">
                <div>
                  <strong>${esc(j.original_filename)}</strong>
                  <span style="margin-left:8px;font-size:12px;color:var(--admin-muted);">${Array.isArray(j.qualities) && j.qualities.length ? j.qualities.join(' / ') : '1080p–240p'}</span>
                </div>
                <div style="display:flex;gap:8px;align-items:center;">
                  ${statusBadge(j.status === 'ready' ? 'published' : j.status === 'failed' ? 'archived' : 'draft')}
                  <strong>${j.progress ?? 0}%</strong>
                  ${j.status === 'failed' ? `<button class="btn btn-sm" data-retry-job="${esc(j.id)}">Retry</button>` : ''}
                </div>
              </div>
              <div class="progress-bar"><div style="width:${j.progress ?? 0}%"></div></div>
              ${j.error_message ? `<div style="font-size:12px;color:var(--admin-red);">${esc(j.error_message)}</div>` : ''}
            </div>`
            )
            .join('')}
        </div>

        <div class="grid-2">
          <form id="src-url-form" style="display:flex;flex-direction:column;gap:8px;padding:14px;border:1px solid var(--admin-line);border-radius:12px;">
            <strong>${esc(t('add_source_url'))}</strong>
            <input class="input" name="url" placeholder="https://.../master.m3u8" required />
            <div class="grid-2">
              <select class="select" name="protocol"><option value="hls">HLS</option><option value="mp4">MP4</option><option value="dash">DASH</option><option value="embed">Embed</option></select>
              <input class="input" type="number" name="height" value="1080" />
            </div>
            <button class="btn btn-primary btn-sm" type="submit">+ Add URL</button>
          </form>

          <form id="src-upload-form" style="display:flex;flex-direction:column;gap:8px;padding:14px;border:1px solid var(--admin-line);border-radius:12px;">
            <strong>${esc(t('upload_mp4'))} (direct MP4, no transcode)</strong>
            <input type="file" name="file" accept="video/mp4" required />
            <div class="grid-2">
              <input class="input" name="source_name" value="main" />
              <input class="input" type="number" name="height" value="1080" />
            </div>
            <button class="btn btn-sm" type="submit">↑ Upload Raw MP4</button>
            <div class="progress-bar" id="mp4-progress-wrap" style="display:none;"><div id="mp4-progress" style="width:0%"></div></div>
          </form>
        </div>
      </div>

      <div class="two-col">
        <div class="card" style="display:flex;flex-direction:column;gap:12px;">
          <h3 style="margin:0;">${esc(t('subtitles'))}</h3>
          ${(ep.subtitles || [])
            .map(
              (sub) => `
            <div class="row-item">
              <div><strong>${esc(sub.label)}</strong> (${esc(sub.language_code)} · ${esc(sub.format)})</div>
              <button class="btn btn-danger btn-sm" data-del-sub="${esc(sub.id)}">×</button>
            </div>`
            )
            .join('')}
          <form id="sub-form" style="display:flex;flex-direction:column;gap:8px;">
            <div class="grid-2">
              <input class="input" name="language_code" placeholder="ru / uz / en" required />
              <input class="input" name="label" placeholder="Русские субтитры" required />
            </div>
            <div class="grid-2">
              <select class="select" name="format"><option value="vtt">VTT</option><option value="srt">SRT</option><option value="ass">ASS</option></select>
              <input class="input" name="url" placeholder="https://.../sub.vtt" required />
            </div>
            <button class="btn btn-primary btn-sm" type="submit">+ Add Subtitle</button>
          </form>
        </div>

        <div class="card" style="display:flex;flex-direction:column;gap:12px;">
          <h3 style="margin:0;">${esc(t('markers'))}</h3>
          ${['intro', 'outro', 'recap']
            .map((kind) => {
              const m = markerMap[kind];
              return `
                <form class="marker-form marker-form-grid" data-kind="${kind}">
                  <strong style="text-transform:capitalize;">${kind}</strong>
                  <input class="input" type="number" name="start_seconds" placeholder="start (s)" value="${m?.start_seconds ?? ''}" required />
                  <input class="input" type="number" name="end_seconds" placeholder="end (s)" value="${m?.end_seconds ?? ''}" required />
                  <button class="btn btn-primary btn-sm" type="submit">✓</button>
                  ${m ? `<button class="btn btn-danger btn-sm" type="button" data-del-marker="${kind}">×</button>` : '<span></span>'}
                </form>`;
            })
            .join('')}
        </div>
      </div>
    </div>
  `;

  const $castRows = document.getElementById('ep-cast-rows');
  function appendCastRow(item = {}) {
    if (!$castRows) return;
    const row = document.createElement('div');
    row.className = 'ep-cast-row';
    row.style.cssText = 'display:grid;grid-template-columns:1fr 1fr auto;gap:8px;align-items:center;';
    row.innerHTML = `
      <input class="input" data-cast-char placeholder="Персонаж (напр. Маринетт)" value="${esc(item.character_name || '')}" />
      <input class="input" data-cast-actor list="team-members-datalist" placeholder="Актёр (username или поиск)" value="${esc(item.username || '')}" />
      <button type="button" class="btn btn-danger btn-sm" data-cast-del title="Удалить строку">×</button>
    `;
    row.querySelector('[data-cast-del]')?.addEventListener('click', () => row.remove());
    $castRows.appendChild(row);
  }

  if (Array.isArray(ep.cast) && ep.cast.length > 0) {
    ep.cast.forEach((c) => appendCastRow(c));
  }

  document.getElementById('btn-add-cast-row')?.addEventListener('click', () => appendCastRow());

  function collectCastRows() {
    const rows = Array.from($castRows?.querySelectorAll('.ep-cast-row') || []);
    const out = [];
    rows.forEach((row, idx) => {
      const charName = row.querySelector('[data-cast-char]')?.value.trim() || '';
      const actorRaw = row.querySelector('[data-cast-actor]')?.value.trim() || '';
      if (!charName && !actorRaw) return;
      if (!charName || !actorRaw) {
        throw new Error(`Заполните и персонажа, и актёра в строке #${idx + 1}`);
      }
      const cleanActor = actorRaw.replace(/^@/, '');
      const matched = membersList.find(
        (m) =>
          m.username.toLowerCase() === cleanActor.toLowerCase() ||
          m.display_name.toLowerCase() === cleanActor.toLowerCase()
      );
      out.push({
        character_name: charName,
        ...(matched ? { member_id: matched.id } : { username: cleanActor }),
        sort_order: idx,
      });
    });
    return out;
  }

  document.getElementById('btn-save-ep-cast')?.addEventListener('click', async () => {
    try {
      const cast = collectCastRows();
      await api(`/api/v1/admin/episodes/${epId}/cast`, {
        method: 'PUT',
        body: { cast },
      });
      toast('Состав озвучки сохранён');
      renderCurrentView();
    } catch (err) {
      toast(err.message, true);
    }
  });

  document.getElementById('ep-meta-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    try {
      const cast = collectCastRows();
      await api(`/api/v1/admin/episodes/${epId}`, {
        method: 'PATCH',
        body: {
          number: Number(fd.get('number')),
          display_number: fd.get('display_number') || null,
          title: fd.get('title') || null,
          description: fd.get('description') || null,
          duration_seconds: fd.get('duration_seconds') ? Number(fd.get('duration_seconds')) : null,
          publication_status: fd.get('publication_status'),
          scheduled_publish_at: fd.get('scheduled_publish_at') || null,
          thumbnail_url: fd.get('thumbnail_url') || null,
          cast,
        },
      });
      toast(t('saved'));
      renderCurrentView();
    } catch (err) {
      toast(err.message, true);
    }
  });

  document.getElementById('ep-thumb-upload')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const fd = new FormData();
    fd.append('file', file);
    const up = await api('/api/v1/admin/images', { method: 'POST', formData: fd });
    await api(`/api/v1/admin/episodes/${epId}`, { method: 'PATCH', body: { thumbnail_url: up.url } });
    toast(t('saved'));
    renderCurrentView();
  });

  document.getElementById('ep-perm-del')?.addEventListener('click', async () => {
    const c = window.prompt(`Type "${ep.number}" or "DELETE" to permanently delete this episode:`);
    if (!c) return;
    await api(`/api/v1/admin/episodes/${epId}/permanent`, { method: 'DELETE', body: { confirm: c } });
    go(`#anime/${animeId}`);
  });

  document.getElementById('src-url-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    await api(`/api/v1/admin/episodes/${epId}/sources`, {
      method: 'POST',
      body: { url: fd.get('url'), protocol: fd.get('protocol'), height: Number(fd.get('height')) || 1080 },
    });
    renderCurrentView();
  });

  document.getElementById('src-hls-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const wrap = document.getElementById('hls-upload-progress-wrap');
    const bar = document.getElementById('hls-upload-progress');
    wrap.style.display = 'block';
    try {
      await uploadWithProgress(`/api/v1/admin/episodes/${epId}/upload-hls`, fd, (pct) => {
        bar.style.width = `${pct}%`;
      });
      toast('Uploaded (202 Accepted) — HLS transcoding queued!');
      renderCurrentView();
    } catch (err) {
      toast(err.message, true);
    }
  });

  $c.querySelectorAll('[data-retry-job]').forEach((b) =>
    b.addEventListener('click', async () => {
      try {
        await api(`/api/v1/admin/transcode-jobs/${b.dataset.retryJob}/retry`, { method: 'POST' });
        toast('Job re-queued');
        renderCurrentView();
      } catch (err) {
        toast(err.message, true);
      }
    })
  );

  // Auto-poll episode editor every 3s while any HLS job is pending/processing
  if ((ep.transcode_jobs || []).some((j) => j.status === 'pending' || j.status === 'processing')) {
    const currentHash = window.location.hash;
    setTimeout(() => {
      if (window.location.hash === currentHash) renderCurrentView();
    }, 3000);
  }

  document.getElementById('src-upload-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const wrap = document.getElementById('mp4-progress-wrap');
    const bar = document.getElementById('mp4-progress');
    wrap.style.display = 'block';
    try {
      await uploadWithProgress(`/api/v1/admin/episodes/${epId}/upload`, fd, (pct) => {
        bar.style.width = `${pct}%`;
      });
      toast('MP4 uploaded');
      renderCurrentView();
    } catch (err) {
      toast(err.message, true);
    }
  });

  $c.querySelectorAll('[data-preview-src]').forEach((b) =>
    b.addEventListener('click', async () => {
      const p = await api(`/api/v1/admin/sources/${b.dataset.previewSrc}/preview`);
      window.open(p.preview_url, '_blank', 'noopener');
    })
  );
  $c.querySelectorAll('[data-default-src]').forEach((b) =>
    b.addEventListener('click', async () => {
      await api(`/api/v1/admin/sources/${b.dataset.defaultSrc}`, { method: 'PATCH', body: { is_default: true } });
      renderCurrentView();
    })
  );
  $c.querySelectorAll('[data-del-src]').forEach((b) =>
    b.addEventListener('click', async () => {
      await api(`/api/v1/admin/sources/${b.dataset.delSrc}`, { method: 'DELETE' });
      renderCurrentView();
    })
  );

  document.getElementById('sub-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    await api(`/api/v1/admin/episodes/${epId}/subtitles`, {
      method: 'POST',
      body: { language_code: fd.get('language_code'), label: fd.get('label'), format: fd.get('format'), url: fd.get('url') },
    });
    renderCurrentView();
  });
  $c.querySelectorAll('[data-del-sub]').forEach((b) =>
    b.addEventListener('click', async () => {
      await api(`/api/v1/admin/subtitles/${b.dataset.delSub}`, { method: 'DELETE' });
      renderCurrentView();
    })
  );

  $c.querySelectorAll('.marker-form').forEach((f) => {
    f.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(f);
      await api(`/api/v1/admin/episodes/${epId}/markers/${f.dataset.kind}`, {
        method: 'PUT',
        body: { start_seconds: Number(fd.get('start_seconds')), end_seconds: Number(fd.get('end_seconds')) },
      });
      toast(t('saved'));
      renderCurrentView();
    });
  });
  $c.querySelectorAll('[data-del-marker]').forEach((b) =>
    b.addEventListener('click', async () => {
      await api(`/api/v1/admin/episodes/${epId}/markers/${b.dataset.delMarker}`, { method: 'DELETE' });
      renderCurrentView();
    })
  );
}

// =============================================================================
// 5-9. COMMENTS, REPORTS, USERS, TAXONOMY, AUDIT, SETTINGS
// =============================================================================
async function viewComments($c) {
  const data = await api('/api/v1/admin/comments?limit=40');
  $c.innerHTML = `
    <div class="page-head"><div><div class="eyebrow">MODERATION</div><h1>${esc(t('nav_comments'))}</h1></div></div>
    <div class="card table-wrap">
      <table>
        <thead><tr><th>Author</th><th>Anime</th><th>Body</th><th>Status</th><th>Actions</th></tr></thead>
        <tbody>
          ${(data.items || [])
            .map(
              (c) => `
            <tr>
              <td><strong>${esc(c.display_name || c.username)}</strong><div style="font-size:12px;color:var(--admin-muted);">@${esc(c.username)}</div></td>
              <td>${esc(c.anime_title)}${c.episode_number ? ` · Ep ${c.episode_number}` : ''}</td>
              <td style="max-width:360px;">${esc(c.body)} ${c.is_spoiler ? '<span class="badge badge-yellow">spoiler</span>' : ''}</td>
              <td>${statusBadge(c.moderation_status)}</td>
              <td style="display:flex;gap:6px;">
                <button class="btn btn-sm" data-cm-status="${esc(c.id)}" data-val="${c.moderation_status === 'hidden' ? 'visible' : 'hidden'}">${c.moderation_status === 'hidden' ? 'Show' : 'Hide'}</button>
                <button class="btn btn-danger btn-sm" data-cm-del="${esc(c.id)}">×</button>
              </td>
            </tr>`
            )
            .join('')}
        </tbody>
      </table>
    </div>
  `;
  $c.querySelectorAll('[data-cm-status]').forEach((b) =>
    b.addEventListener('click', async () => {
      await api(`/api/v1/admin/comments/${b.dataset.cmStatus}`, { method: 'PATCH', body: { moderation_status: b.dataset.val } });
      viewComments($c);
    })
  );
  $c.querySelectorAll('[data-cm-del]').forEach((b) =>
    b.addEventListener('click', async () => {
      const reason = window.prompt('Deletion reason:', 'Rule violation');
      if (!reason) return;
      await api(`/api/v1/admin/comments/${b.dataset.cmDel}`, { method: 'DELETE', body: { reason } });
      viewComments($c);
    })
  );
}

async function viewReports($c) {
  const data = await api('/api/v1/admin/reports?limit=40');
  $c.innerHTML = `
    <div class="page-head"><div><div class="eyebrow">MODERATION</div><h1>${esc(t('nav_reports'))}</h1></div></div>
    <div class="card table-wrap">
      <table>
        <thead><tr><th>Reason</th><th>Target</th><th>Reporter</th><th>Status</th><th>Action</th></tr></thead>
        <tbody>
          ${(data.items || [])
            .map(
              (r) => `
            <tr>
              <td><strong>${esc(r.reason)}</strong><div style="font-size:12px;color:var(--admin-muted);">${esc(r.description || '')}</div></td>
              <td>${esc(r.anime_title || '—')}</td>
              <td>@${esc(r.username)}</td>
              <td>${statusBadge(r.status)}</td>
              <td style="display:flex;gap:6px;">
                <button class="btn btn-sm" data-rep="${esc(r.id)}" data-st="resolved">Resolve</button>
                <button class="btn btn-sm btn-danger" data-rep="${esc(r.id)}" data-st="rejected">Reject</button>
              </td>
            </tr>`
            )
            .join('')}
        </tbody>
      </table>
    </div>
  `;
  $c.querySelectorAll('[data-rep]').forEach((b) =>
    b.addEventListener('click', async () => {
      const note = window.prompt('Resolution note (optional):', '') || null;
      await api(`/api/v1/admin/reports/${b.dataset.rep}`, { method: 'PATCH', body: { status: b.dataset.st, resolution_note: note } });
      viewReports($c);
    })
  );
}

async function viewUsers($c) {
  const data = await api('/api/v1/admin/users?limit=50');
  const canViewPii = Boolean(state.user?.can_view_analytics_pii);
  $c.innerHTML = `
    <div class="page-head"><div><div class="eyebrow">TEAM & MEMBERS</div><h1>${esc(t('nav_users'))}</h1></div></div>
    <div class="card table-wrap">
      <table>
        <thead><tr><th>User</th><th>Email</th><th>Role</th>${canViewPii ? '<th>PII Аналитика</th>' : ''}<th>Status</th><th>Actions</th></tr></thead>
        <tbody>
          ${(data.items || [])
            .map(
              (u) => `
            <tr>
              <td><strong>${esc(u.display_name || u.username)}</strong><div style="font-size:12px;color:var(--admin-muted);">@${esc(u.username)}</div></td>
              <td>${esc(u.email || '—')}</td>
              <td>
                <select class="select" style="width:auto;padding:5px 8px;" data-user-role="${esc(u.id)}">
                  ${['user', 'moderator', 'admin'].map((r) => `<option value="${r}" ${u.role === r ? 'selected' : ''}>${r}</option>`).join('')}
                </select>
              </td>
              ${
                canViewPii
                  ? `<td>
                       <label style="display:inline-flex;align-items:center;gap:6px;font-size:12px;cursor:pointer;">
                         <input type="checkbox" data-user-pii="${esc(u.id)}" ${u.can_view_analytics_pii ? 'checked' : ''} ${u.role !== 'admin' ? 'disabled' : ''} />
                         <span>${u.can_view_analytics_pii ? 'Доступ' : 'Нет'}</span>
                       </label>
                     </td>`
                  : ''
              }
              <td>${u.is_banned ? '<span class="badge badge-red">Banned</span>' : '<span class="badge badge-green">Active</span>'}</td>
              <td style="display:flex;gap:6px;flex-wrap:wrap;">
                ${canViewPii ? `<button class="btn btn-sm" data-user-analytics="${esc(u.id)}">📊 Аналитика</button>` : ''}
                <button class="btn btn-sm ${u.is_banned ? '' : 'btn-danger'}" data-user-ban="${esc(u.id)}" data-banned="${u.is_banned}">${u.is_banned ? 'Unban' : 'Ban'}</button>
              </td>
            </tr>`
            )
            .join('')}
        </tbody>
      </table>
    </div>
  `;
  $c.querySelectorAll('[data-user-role]').forEach((sel) =>
    sel.addEventListener('change', async () => {
      try {
        await api(`/api/v1/admin/users/${sel.dataset.userRole}`, { method: 'PATCH', body: { role: sel.value } });
        toast(t('saved'));
      } catch (err) {
        toast(err.message, true);
        viewUsers($c);
      }
    })
  );
  $c.querySelectorAll('[data-user-pii]').forEach((chk) =>
    chk.addEventListener('change', async () => {
      try {
        await api(`/api/v1/admin/users/${chk.dataset.userPii}`, {
          method: 'PATCH',
          body: { can_view_analytics_pii: chk.checked },
        });
        toast(t('saved'));
        viewUsers($c);
      } catch (err) {
        toast(err.message, true);
        viewUsers($c);
      }
    })
  );
  $c.querySelectorAll('[data-user-analytics]').forEach((btn) =>
    btn.addEventListener('click', () => {
      openUserAnalyticsModal(btn.dataset.userAnalytics, { openModal, closeModal });
    })
  );
  $c.querySelectorAll('[data-user-ban]').forEach((btn) =>
    btn.addEventListener('click', async () => {
      const currentlyBanned = btn.dataset.banned === 'true';
      const banReason = !currentlyBanned ? window.prompt('Ban reason:', 'Violation') : null;
      await api(`/api/v1/admin/users/${btn.dataset.userBan}`, {
        method: 'PATCH',
        body: { is_banned: !currentlyBanned, ban_reason: banReason },
      });
      viewUsers($c);
    })
  );
}

async function viewTaxonomy($c) {
  const [genres, tags, studios] = await Promise.all([api('/api/v1/genres'), api('/api/v1/tags'), api('/api/v1/studios')]);
  const tab = state.taxonomyTab;
  const rows = tab === 'genres' ? genres : tab === 'tags' ? tags : studios;

  $c.innerHTML = `
    <div class="page-head"><div><div class="eyebrow">REFERENCE DATA</div><h1>${esc(t('nav_taxonomy'))}</h1></div></div>
    <div class="pill-tabs">
      <button class="pill ${tab === 'genres' ? 'active' : ''}" data-tt="genres">${esc(t('genres'))} (${genres.length})</button>
      <button class="pill ${tab === 'tags' ? 'active' : ''}" data-tt="tags">${esc(t('tags'))} (${tags.length})</button>
      <button class="pill ${tab === 'studios' ? 'active' : ''}" data-tt="studios">${esc(t('studios'))} (${studios.length})</button>
    </div>

    <div class="two-col">
      <div class="card" style="display:flex;flex-direction:column;gap:8px;">
        ${rows
          .map(
            (r) => `
          <div class="row-item">
            <div>
              <strong>${esc(r.name || r.name_ru || r.name_uz)}</strong>
              <div style="font-size:12px;color:var(--admin-muted);">${esc(r.slug || r.website_url || '')} ${r.name_uz ? `· UZ: ${esc(r.name_uz)}` : ''}</div>
            </div>
            <button class="btn btn-danger btn-sm" data-del-tax="${esc(r.id)}">×</button>
          </div>`
          )
          .join('')}
      </div>

      <form class="card" id="tax-create-form" style="display:flex;flex-direction:column;gap:10px;">
        <h3 style="margin:0;">+ Add ${esc(tab)}</h3>
        ${
          tab === 'studios'
            ? `<input class="input" name="name" placeholder="Studio name *" required />
               <input class="input" name="website_url" placeholder="https://..." />`
            : `<input class="input" name="slug" placeholder="slug-kebab *" required pattern="^[a-z0-9]+(-[a-z0-9]+)*$" />
               <input class="input" name="name_ru" placeholder="Название (RU)" />
               <input class="input" name="name_uz" placeholder="Nomi (UZ) *" required />
               <input class="input" name="name_en" placeholder="Name (EN)" />`
        }
        <button class="btn btn-primary btn-sm" type="submit">${esc(t('save'))}</button>
      </form>
    </div>
  `;

  $c.querySelectorAll('[data-tt]').forEach((b) =>
    b.addEventListener('click', () => {
      state.taxonomyTab = b.dataset.tt;
      viewTaxonomy($c);
    })
  );
  document.getElementById('tax-create-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const body =
      tab === 'studios'
        ? { name: fd.get('name'), website_url: fd.get('website_url') || null }
        : { slug: fd.get('slug'), name_ru: fd.get('name_ru') || null, name_uz: fd.get('name_uz'), name_en: fd.get('name_en') || null };
    try {
      await api(`/api/v1/admin/${tab}`, { method: 'POST', body });
      viewTaxonomy($c);
    } catch (err) {
      toast(err.message, true);
    }
  });
  $c.querySelectorAll('[data-del-tax]').forEach((b) =>
    b.addEventListener('click', async () => {
      await api(`/api/v1/admin/${tab}/${b.dataset.delTax}`, { method: 'DELETE' });
      viewTaxonomy($c);
    })
  );
}

async function viewAudit($c) {
  const data = await api('/api/v1/admin/audit?limit=40');
  $c.innerHTML = `
    <div class="page-head"><div><div class="eyebrow">SECURITY</div><h1>${esc(t('nav_audit'))}</h1></div></div>
    <div class="card table-wrap">
      <table>
        <thead><tr><th>ID</th><th>Action</th><th>Entity</th><th>Actor</th><th>Time</th></tr></thead>
        <tbody>
          ${(data.items || [])
            .map(
              (a) => `
            <tr>
              <td>#${esc(a.id)}</td>
              <td><span class="badge">${esc(a.action)}</span></td>
              <td>${esc(a.entity_type)} <span style="color:var(--admin-muted);font-size:12px;">${esc(a.entity_id || '')}</span></td>
              <td>${esc(a.actor_username || a.actor_user_id || 'system')}</td>
              <td style="color:var(--admin-muted);">${new Date(a.created_at).toLocaleString()}</td>
            </tr>`
            )
            .join('')}
        </tbody>
      </table>
    </div>
  `;
}

async function viewSettings($c) {
  const [cfg, sessions] = await Promise.all([api('/api/v1/admin/client-config'), api('/api/v1/users/me/sessions')]);
  $c.innerHTML = `
    <div class="page-head"><div><div class="eyebrow">WORKSPACE</div><h1>${esc(t('nav_settings'))}</h1></div></div>
    <div class="two-col">
      <div class="card" style="display:flex;flex-direction:column;gap:10px;">
        <h3 style="margin:0;">Platform Diagnostics</h3>
        <div class="row-item"><span>Brand</span><strong>${esc(cfg.brand_name)}</strong></div>
        <div class="row-item"><span>Google OAuth</span>${statusBadge(cfg.google_client_id ? 'published' : 'draft')}</div>
        <div class="row-item"><span>Yandex ID</span>${statusBadge(cfg.yandex_client_id ? 'published' : 'draft')}</div>
        <div class="row-item"><span>Telegram Login</span>${statusBadge(cfg.telegram_bot_username ? 'published' : 'draft')}</div>
        <div class="row-item"><span>Gemini AI Autofill</span>${statusBadge(cfg.ai_autofill_enabled ? 'published' : 'draft')}</div>
        <div class="row-item"><span>Episode Scheduler</span>${statusBadge(cfg.scheduler_enabled ? 'published' : 'draft')}</div>
        <div class="row-item"><span>Theme Accent Variable</span><code>shared/theme.css (--brand-accent)</code></div>
      </div>

      <div class="card" style="display:flex;flex-direction:column;gap:10px;">
        <h3 style="margin:0;">Active Sessions</h3>
        ${sessions
          .map(
            (s) => `
          <div class="row-item">
            <div>
              <div style="font-size:12.5px;font-weight:600;">${esc((s.user_agent || 'Session').slice(0, 48))} ${s.is_current ? '(current)' : ''}</div>
              <div style="font-size:11.5px;color:var(--admin-muted);">${esc(s.ip_address || '')} · ${new Date(s.last_used_at).toLocaleString()}</div>
            </div>
            ${!s.is_current ? `<button class="btn btn-danger btn-sm" data-rev="${esc(s.id)}">×</button>` : ''}
          </div>`
          )
          .join('')}
      </div>
    </div>
  `;
  $c.querySelectorAll('[data-rev]').forEach((b) =>
    b.addEventListener('click', async () => {
      await api(`/api/v1/users/me/sessions/${b.dataset.rev}`, { method: 'DELETE' });
      viewSettings($c);
    })
  );
}

// =============================================================================
// 9. VOICE ACTING TEAM MANAGEMENT (#team)
// =============================================================================
const TEAM_ROLE_PRESETS = [
  'Актёр озвучки',
  'Программист команды',
  'Дизайнер команды',
  'Админ Telegram-канала',
  'Админ сайта',
  'Звукорежиссёр',
  'Переводчик',
  'Таймер / Монтажёр',
  'Режиссёр озвучки',
];

function getMemberRoles(m) {
  if (Array.isArray(m?.roles) && m.roles.length > 0) return m.roles;
  if (typeof m?.role === 'string' && m.role.trim()) {
    return m.role.split(',').map((s) => s.trim()).filter(Boolean);
  }
  return ['Актёр озвучки'];
}

async function viewTeam($c) {
  const members = await api('/api/team');
  const list = Array.isArray(members) ? members : [];

  $c.innerHTML = `
    <div class="page-head">
      <div>
        <div class="eyebrow">TEAM / VOICE ACTORS</div>
        <h1>Команда озвучки</h1>
        <div class="page-sub">Добавляйте участников через поиск по пользователям сайта — аватарка и username подтянутся автоматически, а дальше участник сможет сам редактировать профиль на /team?&lt;username&gt;.</div>
      </div>
      <button class="btn btn-primary" id="btn-new-team-member">+ Добавить участника</button>
    </div>

    <div class="card" style="display:flex;flex-direction:column;gap:10px;">
      ${
        list.length > 0
          ? list
              .map(
                (m) => `
            <div class="row-item" style="gap:12px;flex-wrap:wrap;">
              <div style="display:flex;align-items:center;gap:12px;min-width:0;flex:1;">
                ${
                  m.avatar_url
                    ? `<img src="${esc(m.avatar_url)}" alt="" style="width:44px;height:44px;border-radius:50%;object-fit:cover;flex-shrink:0;" />`
                    : `<div style="width:44px;height:44px;border-radius:50%;background:var(--admin-panel2);display:grid;place-items:center;font-weight:800;flex-shrink:0;">${esc((m.display_name || '?').slice(0, 1).toUpperCase())}</div>`
                }
                <div style="min-width:0;">
                  <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                    <strong>${esc(m.display_name)}</strong>
                    <span style="color:var(--admin-muted);">@${esc(m.username)}</span>
                    ${getMemberRoles(m).map((r) => `<span class="badge badge-green">${esc(r)}</span>`).join('')}
                  </div>
                  <div style="font-size:12px;color:var(--admin-muted);margin-top:3px;">
                    Серий: ${m.episode_count ?? 0} · Проектов: ${m.anime_count ?? 0}
                    ${m.linked_user_username || m.linked_user_email ? ` · Аккаунт: @${esc(m.linked_user_username || m.linked_user_email)}` : ' · Без привязки к user'}
                  </div>
                </div>
              </div>
              <div style="display:flex;gap:8px;flex-shrink:0;">
                <button class="btn btn-sm" data-edit-member="${esc(m.username)}">Редактировать</button>
                <button class="btn btn-danger btn-sm" data-del-member="${esc(m.username)}">×</button>
              </div>
            </div>`
              )
              .join('')
          : `<div style="color:var(--admin-muted);padding:12px;">Участников пока нет. Нажмите «+ Добавить участника».</div>`
      }
    </div>
  `;

  function openMemberModal(existing = null) {
    const isEdit = Boolean(existing);
    const soc = existing?.socials || {};
    const currentRoles = isEdit ? getMemberRoles(existing) : ['Актёр озвучки'];
    const currentLower = new Set(currentRoles.map((r) => r.toLowerCase()));
    const presetLower = new Set(TEAM_ROLE_PRESETS.map((r) => r.toLowerCase()));
    const customRoles = currentRoles.filter((r) => !presetLower.has(r.toLowerCase()));

    openModal(`
      <h2 style="margin:0 0 14px;">${isEdit ? `Редактировать @${esc(existing.username)}` : 'Добавить участника команды'}</h2>

      <div style="padding:12px;border:1px solid var(--admin-line);border-radius:12px;background:var(--admin-panel2);margin-bottom:14px;">
        <label style="display:block;font-size:12px;font-weight:700;color:var(--admin-muted);margin-bottom:6px;">
          🔍 Поиск среди пользователей по username / имени / email
        </label>
        <input class="input" id="adm-user-search-input" type="search" placeholder="Начните вводить username (напр. theabduazimm)..." autocomplete="off" />
        <div id="adm-user-search-results" style="display:flex;flex-direction:column;gap:6px;margin-top:8px;max-height:180px;overflow-y:auto;"></div>
        <div id="adm-selected-user-box" style="margin-top:8px;display:${existing?.user_id ? 'flex' : 'none'};align-items:center;gap:10px;padding:8px 10px;border-radius:10px;border:1px solid var(--brand-accent-border);background:var(--admin-panel);">
          <img id="adm-tm-av-prev" src="${esc(existing?.avatar_url || '/shared/logo.jpg')}" alt="" style="width:40px;height:40px;border-radius:50%;object-fit:cover;flex-shrink:0;" />
          <div style="flex:1;min-width:0;font-size:13px;">
            <strong id="adm-selected-user-label">${esc(existing?.linked_user_username ? `@${existing.linked_user_username}` : existing?.display_name || '')}</strong>
            <div style="font-size:11.5px;color:var(--admin-muted);">Привязан к аккаунту сайта (аватар и профиль синхронизированы)</div>
          </div>
          ${
            isEdit
              ? `<label class="btn btn-sm" style="cursor:pointer;">
                   Сменить аватар
                   <input type="file" id="adm-tm-av-input" accept="image/png,image/jpeg,image/webp" style="display:none;" />
                 </label>`
              : ''
          }
        </div>
      </div>

      <form id="adm-team-form" style="display:flex;flex-direction:column;gap:10px;">
        <input type="hidden" name="user_id" id="adm-tm-user-id" value="${esc(existing?.user_id || '')}" />
        <input type="hidden" name="avatar_url" id="adm-tm-avatar-url" value="${esc(existing?.avatar_url || '')}" />

        <div class="grid-2">
          <div class="field"><label>Username (slug для /team?...) *</label><input class="input" id="adm-tm-username" name="username" value="${esc(existing?.username || '')}" placeholder="Подтянется из профиля" required /></div>
          <div class="field"><label>Имя / никнейм *</label><input class="input" id="adm-tm-display-name" name="display_name" value="${esc(existing?.display_name || '')}" placeholder="Подтянется из профиля" required /></div>
        </div>

        <div class="field">
          <label>Роли в команде (можно выбрать несколько) *</label>
          <div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:4px;">
            ${TEAM_ROLE_PRESETS.map(
              (r) => `
              <label class="pill" style="cursor:pointer;user-select:none;">
                <input type="checkbox" name="roles" value="${esc(r)}" ${currentLower.has(r.toLowerCase()) ? 'checked' : ''} />
                ${esc(r)}
              </label>`
            ).join('')}
          </div>
          <input class="input" name="custom_roles" value="${esc(customRoles.join(', '))}" placeholder="Другие роли через запятую (опционально)" style="margin-top:8px;" />
        </div>

        <div class="field"><label>Биография</label><textarea class="textarea" name="bio" rows="3">${esc(existing?.bio || '')}</textarea></div>
        <div class="grid-2">
          <div class="field"><label>Telegram URL</label><input class="input" name="soc_telegram" type="url" value="${esc(soc.telegram || '')}" placeholder="https://t.me/..." /></div>
          <div class="field"><label>YouTube URL</label><input class="input" name="soc_youtube" type="url" value="${esc(soc.youtube || '')}" placeholder="https://youtube.com/..." /></div>
          <div class="field"><label>Instagram URL</label><input class="input" name="soc_instagram" type="url" value="${esc(soc.instagram || '')}" placeholder="https://instagram.com/..." /></div>
          <div class="field"><label>Порядок сортировки</label><input class="input" name="sort_order" type="number" value="${existing?.sort_order ?? 0}" /></div>
        </div>
        <div style="display:flex;gap:8px;justify-content:flex-end;margin-top:8px;">
          <button type="button" class="btn btn-sm" id="adm-tm-cancel">Отмена</button>
          <button type="submit" class="btn btn-primary btn-sm">${esc(t('save'))}</button>
        </div>
      </form>
    `);

    document.getElementById('adm-tm-cancel')?.addEventListener('click', closeModal);

    // Live user search picker
    const $searchInput = document.getElementById('adm-user-search-input');
    const $searchResults = document.getElementById('adm-user-search-results');
    let searchTimer = null;

    async function runUserSearch(q) {
      if (!$searchResults) return;
      try {
        const res = await api(`/api/v1/admin/users?q=${encodeURIComponent(q)}&limit=8`);
        const users = res?.items || [];
        if (users.length === 0) {
          $searchResults.innerHTML = `<div style="font-size:12px;color:var(--admin-muted);padding:4px;">Пользователи не найдены</div>`;
          return;
        }
        $searchResults.innerHTML = users
          .map(
            (u) => `
          <button type="button" class="row-item" data-pick-user="${esc(u.id)}" style="text-align:left;cursor:pointer;padding:8px 10px;">
            <div style="display:flex;align-items:center;gap:10px;min-width:0;">
              ${
                u.avatar_url
                  ? `<img src="${esc(u.avatar_url)}" alt="" style="width:32px;height:32px;border-radius:50%;object-fit:cover;flex-shrink:0;" />`
                  : `<div style="width:32px;height:32px;border-radius:50%;background:var(--admin-panel);display:grid;place-items:center;font-weight:700;flex-shrink:0;">${esc((u.display_name || u.username || 'U').slice(0, 1).toUpperCase())}</div>`
              }
              <div style="min-width:0;">
                <div style="font-weight:700;font-size:13px;">${esc(u.display_name || u.username || u.email)}</div>
                <div style="font-size:11.5px;color:var(--admin-muted);">@${esc(u.username || 'без_username')}${u.email ? ` · ${esc(u.email)}` : ''}</div>
              </div>
            </div>
            <span class="badge badge-green">Выбрать</span>
          </button>`
          )
          .join('');

        $searchResults.querySelectorAll('[data-pick-user]').forEach((btn) => {
          btn.addEventListener('click', () => {
            const u = users.find((x) => x.id === btn.dataset.pickUser);
            if (!u) return;
            document.getElementById('adm-tm-user-id').value = u.id;
            document.getElementById('adm-tm-avatar-url').value = u.avatar_url || '';
            if (u.username) document.getElementById('adm-tm-username').value = u.username;
            document.getElementById('adm-tm-display-name').value = u.display_name || u.username || '';
            const box = document.getElementById('adm-selected-user-box');
            if (box) box.style.display = 'flex';
            const prev = document.getElementById('adm-tm-av-prev');
            if (prev) prev.src = u.avatar_url || '/shared/logo.jpg';
            const lbl = document.getElementById('adm-selected-user-label');
            if (lbl) lbl.textContent = u.username ? `@${u.username} (${u.display_name || u.username})` : u.display_name || u.email;
            $searchResults.innerHTML = '';
            $searchInput.value = '';
          });
        });
      } catch (err) {
        $searchResults.innerHTML = `<div style="font-size:12px;color:var(--admin-red);">${esc(err.message)}</div>`;
      }
    }

    $searchInput?.addEventListener('input', () => {
      clearTimeout(searchTimer);
      const q = $searchInput.value.trim();
      if (!q) {
        if ($searchResults) $searchResults.innerHTML = '';
        return;
      }
      searchTimer = setTimeout(() => runUserSearch(q), 200);
    });

    if (!isEdit) {
      // Load recent users immediately so admin can pick right away
      runUserSearch('');
    }

    if (isEdit) {
      document.getElementById('adm-tm-av-input')?.addEventListener('change', async (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        const fd = new FormData();
        fd.append('file', file);
        try {
          const up = await api(`/api/team/${encodeURIComponent(existing.username)}/avatar`, { method: 'POST', formData: fd });
          if (up?.avatar_url) {
            const img = document.getElementById('adm-tm-av-prev');
            if (img) img.src = up.avatar_url;
            document.getElementById('adm-tm-avatar-url').value = up.avatar_url;
          }
          toast('Аватарка обновлена');
        } catch (err) {
          toast(err.message, true);
        }
      });
    }

    document.getElementById('adm-team-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      const selectedRoles = fd.getAll('roles').map((v) => String(v).trim()).filter(Boolean);
      const extraRoles = String(fd.get('custom_roles') || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const allRoles = Array.from(new Set([...selectedRoles, ...extraRoles]));
      if (allRoles.length === 0) {
        toast('Выберите хотя бы одну роль в команде', true);
        return;
      }
      const socials = {};
      for (const k of ['telegram', 'youtube', 'instagram']) {
        const v = String(fd.get(`soc_${k}`) || '').trim();
        if (v) socials[k] = v;
      }
      const userIdVal = String(fd.get('user_id') || '').trim();
      const avatarVal = String(fd.get('avatar_url') || '').trim();
      const payload = {
        user_id: userIdVal || null,
        username: String(fd.get('username') || '').trim(),
        display_name: String(fd.get('display_name') || '').trim(),
        avatar_url: avatarVal || null,
        roles: allRoles,
        bio: String(fd.get('bio') || '').trim(),
        sort_order: Number(fd.get('sort_order')) || 0,
        socials,
      };
      try {
        if (isEdit) {
          await api(`/api/team/${encodeURIComponent(existing.username)}`, { method: 'PATCH', body: payload });
        } else {
          await api('/api/team', { method: 'POST', body: payload });
        }
        closeModal();
        toast(t('saved'));
        viewTeam($c);
      } catch (err) {
        toast(err.message, true);
      }
    });
  }

  document.getElementById('btn-new-team-member')?.addEventListener('click', () => openMemberModal(null));
  $c.querySelectorAll('[data-edit-member]').forEach((b) =>
    b.addEventListener('click', () => {
      const m = list.find((x) => x.username === b.dataset.editMember);
      if (m) openMemberModal(m);
    })
  );
  $c.querySelectorAll('[data-del-member]').forEach((b) =>
    b.addEventListener('click', async () => {
      if (!window.confirm(`Удалить участника @${b.dataset.delMember}?`)) return;
      try {
        await api(`/api/team/${encodeURIComponent(b.dataset.delMember)}`, { method: 'DELETE' });
        toast('Удалено');
        viewTeam($c);
      } catch (err) {
        toast(err.message, true);
      }
    })
  );
}

// =============================================================================
// BOOT
// =============================================================================
async function boot() {
  document.documentElement.lang = getLang();
  window.addEventListener('hashchange', () => {
    if (state.user) renderShell();
  });

  state.config = await api('/api/v1/admin/client-config').catch((err) => {
    toast(`API unreachable (${API_BASE}): ${err.message}`, true);
    return {};
  });
  const sess = await refreshAuth();
  if (sess?.user && isStaff(sess.user)) {
    state.user = sess.user;
    if (!window.location.hash) window.location.hash = '#overview';
    await renderShell();
  } else {
    renderLogin();
  }
}

boot();
