import {
  deleteMyAnalyticsData,
  getLocalConsent,
  initAnalyticsSdk,
  resetSessionOnLogout,
  saveAnalyticsConsent,
  trackContentView,
  trackPageView,
} from './analytics.js';
import { API_BASE, apiFetch, BRAND_NAME, esc, refreshSession, setAccessToken } from './api.js';
import { getLang, pickAnimeText, pickTaxonomyName, setLang, SUPPORTED_LANGS, t } from './i18n.js';
import {
  getNewYearNumber,
  initNewYearSeason,
  isNewYearSeason,
  isSnowEnabled,
  renderGarlandHtml,
  SANTA_HAT_SVG,
  toggleSnow,
} from './newYear.js';
import { mountEpisodePlayer } from './player.js';

const state = {
  user: null,
  settings: null,
  clientConfig: null,
  genres: [],
  tags: [],
  unreadCount: 0,
  theme: localStorage.getItem('mastazon_theme') || 'dark',
  cleanupView: null,
};

const $header = document.getElementById('site-header');
const $root = document.getElementById('app-root');
const $footer = document.getElementById('site-footer');
const $mobileNav = document.getElementById('mobile-bottom-nav');
const $modal = document.getElementById('modal-root');
const $toast = document.getElementById('toast-root');
const $loader = document.getElementById('boot-loader');

function toast(msg, isError = false) {
  const el = document.createElement('div');
  el.className = `toast${isError ? ' error' : ''}`;
  el.textContent = msg;
  $toast.appendChild(el);
  setTimeout(() => el.remove(), 3400);
}

function applyTheme(theme) {
  state.theme = theme;
  localStorage.setItem('mastazon_theme', theme);
  const resolved =
    theme === 'system'
      ? window.matchMedia('(prefers-color-scheme: light)').matches
        ? 'light'
        : 'dark'
      : theme;
  document.documentElement.dataset.theme = resolved;
}

function navigate(path) {
  if (path === window.location.pathname + window.location.search) {
    renderRoute();
    return;
  }
  window.history.pushState({}, '', path);
  window.scrollTo({ top: 0, behavior: 'instant' });
  renderRoute();
}

function openModal(html, { onClose = null } = {}) {
  const handleClose = () => {
    closeModal();
    if (typeof onClose === 'function') onClose();
  };
  $modal.innerHTML = `<div class="modal-card"><button class="modal-close" id="modal-close-btn" aria-label="Close">×</button>${html}</div>`;
  $modal.classList.add('open');
  $modal.setAttribute('aria-hidden', 'false');
  $modal.querySelector('#modal-close-btn')?.addEventListener('click', handleClose);
  $modal.onclick = (e) => {
    if (e.target === $modal) handleClose();
  };
}

function closeModal() {
  $modal.classList.remove('open');
  $modal.setAttribute('aria-hidden', 'true');
  $modal.innerHTML = '';
}

function formatEnum(prefix, value) {
  if (!value) return '—';
  return t(`${prefix}_${value}`);
}

function renderAnimeCard(item) {
  const text = pickAnimeText(item);
  const initial = (text.title || 'M').slice(0, 1).toUpperCase();
  return `
    <a class="anime-card" href="/anime/${esc(item.slug)}" data-link>
      <div class="poster-box">
        ${
          item.poster_url
            ? `<img src="${esc(item.poster_url)}" alt="${esc(text.title)}" loading="lazy" />`
            : `<div class="poster-placeholder">${esc(initial)}</div>`
        }
        ${
          item.available_episode_count > 0
            ? `<span class="ep-badge">${item.available_episode_count} ${esc(t('episodes_short'))}</span>`
            : ''
        }
        ${item.average_score ? `<span class="score-badge">★ ${Number(item.average_score).toFixed(1)}</span>` : isNewYearSeason() ? `<span class="ny-release-badge">Новогодний релиз ❄️</span>` : ''}
      </div>
      <div class="card-title">${esc(text.title)}</div>
      <div class="card-sub">${[item.release_year, formatEnum('fmt', item.format)].filter(Boolean).join(' · ')}</div>
    </a>
  `;
}

// =============================================================================
// HEADER & FOOTER
// =============================================================================
function renderHeader() {
  const path = window.location.pathname;
  const user = state.user;

  const ny = isNewYearSeason();
  $header.innerHTML = `
    <div class="header-inner">
      <a class="brand-link" href="/" data-link>
        <span class="brand-mark">${ny ? SANTA_HAT_SVG : ''}<img src="/shared/logo.jpg" alt="${esc(BRAND_NAME)}" /></span>
        <span>${esc(BRAND_NAME)}<span class="brand-dot">.</span>${ny ? ' <span style="font-size:13px;" aria-hidden="true">❄️</span>' : ''}</span>
      </a>

      <nav class="header-nav">
        <a class="nav-link ${path === '/' ? 'active' : ''}" href="/" data-link>${esc(t('nav_home'))}</a>
        <a class="nav-link ${path.startsWith('/catalog') ? 'active' : ''}" href="/catalog" data-link>${esc(t('nav_catalog'))}</a>
        <a class="nav-link ${path.startsWith('/team') ? 'active' : ''}" href="/team" data-link>Команда</a>
        <a class="nav-link ${path.startsWith('/my-list') ? 'active' : ''}" href="/my-list" data-link>${esc(t('nav_my_list'))}</a>
      </nav>

      <div class="header-spacer"></div>

      <form class="header-search" id="global-search-form">
        <svg class="search-ico" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>
        <input id="global-search-input" type="search" placeholder="${esc(t('search_placeholder'))}" autocomplete="off" />
        <span class="search-kbd">/</span>
      </form>

      <div class="header-actions">
        <button type="button" class="icon-btn mobile-search-btn" id="mobile-search-toggle" title="${esc(t('search'))}" aria-label="${esc(t('search'))}">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>
        </button>

        <button type="button" class="icon-btn" id="theme-toggle-btn" title="Theme">
          ${
            document.documentElement.dataset.theme === 'light'
              ? '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>'
              : '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M4.93 4.93l1.41 1.41m11.32 11.32 1.41 1.41M2 12h2m16 0h2M4.93 19.07l1.41-1.41m11.32-11.32 1.41-1.41"/></svg>'
          }
        </button>

        <a class="icon-btn hide-xs" href="/history" data-link title="${esc(t('history'))}">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l3 2"/></svg>
        </a>

        ${
          ny
            ? `<button type="button" class="icon-btn ny-snow-toggle ${isSnowEnabled() ? '' : 'off'}" id="ny-snow-toggle-btn" title="Снег вкл/выкл" aria-label="Снег вкл/выкл">❄</button>`
            : ''
        }

        <a class="icon-btn ${ny ? 'ny-bell-wrap' : ''}" href="/notifications" data-link title="${esc(t('notifications'))}">
          ${ny ? SANTA_HAT_SVG : ''}
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>
          ${state.unreadCount > 0 ? '<span class="badge-dot"></span>' : ''}
        </a>

        ${
          user
            ? `<div class="user-menu-wrap" id="user-menu-wrap">
                 <button type="button" class="user-pill" id="user-menu-btn" aria-expanded="false">
                   ${
                     user.avatar_url
                       ? `<img class="avatar-sm" src="${esc(user.avatar_url)}" alt="" />`
                       : `<span class="avatar-sm">${esc((user.display_name || user.username || 'U').slice(0, 1).toUpperCase())}</span>`
                   }
                   <span class="user-pill-name">${esc(user.display_name || user.username)}</span>
                   <span class="user-pill-name" style="color:var(--muted);font-size:11px;">▾</span>
                 </button>
                 <div class="user-dropdown" id="user-dropdown">
                   <div class="user-dd-head">${esc(user.display_name || user.username)}</div>
                   <a class="user-dd-item" href="/profile" data-link>
                     <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>
                     <span>${esc(t('my_profile'))}</span>
                   </a>
                   <a class="user-dd-item" href="/my-list" data-link>
                     <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/></svg>
                     <span>${esc(t('nav_my_list'))}</span>
                   </a>
                   <a class="user-dd-item" href="/history" data-link>
                     <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l3 2"/></svg>
                     <span>${esc(t('history'))}</span>
                   </a>
                   <a class="user-dd-item" href="/settings" data-link>
                     <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="1" y1="14" x2="7" y2="14"/><line x1="9" y1="8" x2="15" y2="8"/><line x1="17" y1="16" x2="23" y2="16"/></svg>
                     <span>${esc(t('settings'))}</span>
                   </a>
                   <a class="user-dd-item" href="/accounts" data-link>
                     <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>
                     <span>${esc(t('security'))}</span>
                   </a>
                   <button type="button" class="user-dd-item danger" id="dd-logout-btn">
                     <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></svg>
                     <span>${esc(t('logout'))}</span>
                   </button>
                 </div>
               </div>`
            : `<button type="button" class="btn btn-primary btn-sm" id="open-login-btn">${esc(t('login'))} ↗</button>`
        }
      </div>
    </div>

    <div class="mobile-search-bar" id="mobile-search-bar">
      <form id="mobile-search-form" class="mobile-search-form">
        <input id="mobile-search-input" class="input" type="search" placeholder="${esc(t('search_placeholder'))}" autocomplete="off" />
        <button type="submit" class="btn btn-primary btn-sm">${esc(t('search'))}</button>
      </form>
    </div>
    ${ny ? renderGarlandHtml('header') : ''}
  `;

  if ($mobileNav) {
    $mobileNav.innerHTML = `
      <a class="mob-tab ${path === '/' ? 'active' : ''}" href="/" data-link>
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m3 9 9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><polyline points="9 22 9 12 15 12 15 22"/></svg>
        <span>${esc(t('nav_home'))}</span>
      </a>
      <a class="mob-tab ${path.startsWith('/catalog') ? 'active' : ''}" href="/catalog" data-link>
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/></svg>
        <span>${esc(t('nav_catalog'))}</span>
      </a>
      <a class="mob-tab ${path.startsWith('/my-list') ? 'active' : ''}" href="/my-list" data-link>
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/></svg>
        <span>${esc(t('nav_my_list'))}</span>
      </a>
      <a class="mob-tab ${path.startsWith('/history') ? 'active' : ''}" href="/history" data-link>
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l3 2"/></svg>
        <span>${esc(t('history'))}</span>
      </a>
      ${
        user
          ? `<a class="mob-tab ${path.startsWith('/profile') ? 'active' : ''}" href="/profile" data-link>
               <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>
               <span>${esc(t('profile'))}</span>
             </a>`
          : `<button type="button" class="mob-tab" id="mob-login-btn">
               <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4"/><polyline points="10 17 15 12 10 7"/><line x1="15" y1="12" x2="3" y2="12"/></svg>
               <span>${esc(t('login'))}</span>
             </button>`
      }
    `;
    $mobileNav.querySelector('#mob-login-btn')?.addEventListener('click', () => openAuthModal());
  }

  $header.querySelector('#mobile-search-toggle')?.addEventListener('click', () => {
    const bar = $header.querySelector('#mobile-search-bar');
    bar?.classList.toggle('open');
    if (bar?.classList.contains('open')) {
      $header.querySelector('#mobile-search-input')?.focus();
    }
  });

  $header.querySelector('#mobile-search-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const q = $header.querySelector('#mobile-search-input')?.value.trim() || '';
    $header.querySelector('#mobile-search-bar')?.classList.remove('open');
    navigate(q ? `/catalog?q=${encodeURIComponent(q)}` : '/catalog');
  });

  $header.querySelector('#global-search-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const q = $header.querySelector('#global-search-input')?.value.trim() || '';
    navigate(q ? `/catalog?q=${encodeURIComponent(q)}` : '/catalog');
  });

  $header.querySelector('#theme-toggle-btn')?.addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
    applyTheme(next);
    if (state.user) {
      apiFetch('/api/v1/users/me/settings', { method: 'PATCH', body: { theme: next } }).catch(() => {});
    }
    renderHeader();
  });

  $header.querySelector('#ny-snow-toggle-btn')?.addEventListener('click', (e) => {
    const enabled = toggleSnow();
    e.currentTarget.classList.toggle('off', !enabled);
  });

  $header.querySelector('#open-login-btn')?.addEventListener('click', () => openAuthModal());

  const menuBtn = $header.querySelector('#user-menu-btn');
  const menuDd = $header.querySelector('#user-dropdown');
  menuBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    const isOpen = menuDd?.classList.toggle('open');
    menuBtn.setAttribute('aria-expanded', String(Boolean(isOpen)));
  });
  $header.querySelector('#dd-logout-btn')?.addEventListener('click', async () => {
    await performLogout();
  });
}

async function performLogout() {
  resetSessionOnLogout();
  await apiFetch('/api/v1/auth/logout', { method: 'POST' }).catch(() => {});
  setAccessToken(null);
  state.user = null;
  state.unreadCount = 0;
  renderHeader();
  navigate('/');
}

function renderFooter() {
  const linksUrl = 'https://links.mastozon.by';
  const apiDocsUrl = 'https://api.mastozon.by/docs';
  const ny = isNewYearSeason();
  $footer.innerHTML = `
    <div class="footer-inner">
      <div style="font-weight:800;letter-spacing:.04em;color:var(--text);">
        ${esc(BRAND_NAME)} <span class="brand-dot">.</span>${ny ? ' ❄️' : ''}
      </div>
      <div class="footer-links">
        <a href="/catalog" data-link>${esc(t('nav_catalog'))}</a>
        <a href="/team" data-link>Команда</a>
        <a href="${esc(linksUrl)}" target="_blank" rel="noopener">Ссылки</a>
        <a href="${esc(apiDocsUrl)}" target="_blank" rel="noopener">API Docs</a>
      </div>
      <div>© ${new Date().getFullYear()} ${esc(BRAND_NAME)}${ny ? ' · С Новым Годом! ❄️🎄' : ''}</div>
    </div>
  `;
}

// =============================================================================
// MULTI-PROVIDER AUTH MODAL (GOOGLE, YANDEX, TELEGRAM + DEV)
// =============================================================================
const FIRST_VISIT_PROMPT_KEY = 'mastazon_first_visit_prompted';

async function openAuthModal({ isFirstVisit = false } = {}) {
  const cfg = state.clientConfig || {};
  const markPromptSeen = () => {
    localStorage.setItem(FIRST_VISIT_PROMPT_KEY, '1');
  };

  openModal(
    `
    <div class="dub-eyebrow" style="margin-bottom:8px;"><span>${esc(BRAND_NAME)}</span></div>
    <h2 style="margin:0 0 8px;font-size:22px;line-height:1.25;">${esc(t('auth_welcome'))}</h2>
    <p style="margin:0;color:var(--muted);font-size:13px;">${esc(t('auth_sub'))}</p>
    <div class="auth-providers">
      <div id="google-signin-slot">
        <button type="button" class="provider-btn btn-block" id="btn-google-fallback">
          <span>G</span> <span>${esc(t('auth_google'))}</span>
        </button>
      </div>

      <button type="button" class="provider-btn provider-yandex btn-block" id="btn-yandex-login">
        <span>Я</span> <span>${esc(t('auth_yandex'))}</span>
      </button>

      <div id="telegram-signin-slot">
        <button type="button" class="provider-btn provider-telegram btn-block" id="btn-telegram-fallback">
          <span>✈</span> <span>${esc(t('auth_telegram'))}</span>
        </button>
      </div>

      ${
        cfg.dev_login_enabled
          ? `<hr style="border:0;border-top:1px solid var(--line);width:100%;margin:6px 0;" />
             <button type="button" class="btn btn-primary btn-block" id="btn-dev-login">${esc(t('auth_dev'))}</button>`
          : ''
      }

      ${
        isFirstVisit
          ? `<button type="button" class="btn btn-sm btn-block" id="btn-continue-guest" style="margin-top:4px;color:var(--muted);">${esc(t('auth_continue_guest'))}</button>`
          : ''
      }
    </div>
  `,
    { onClose: markPromptSeen }
  );

  document.getElementById('btn-continue-guest')?.addEventListener('click', () => {
    markPromptSeen();
    closeModal();
  });

  // 1. Google Identity Services
  if (cfg.google_client_id) {
    try {
      const challenge = await apiFetch('/api/v1/auth/challenge');
      const mountGoogle = () => {
        if (!window.google?.accounts?.id) return;
        const slot = document.getElementById('google-signin-slot');
        if (!slot) return;
        slot.innerHTML = '';
        window.google.accounts.id.initialize({
          client_id: cfg.google_client_id,
          nonce: challenge.nonce,
          callback: async (response) => {
            try {
              const auth = await apiFetch('/api/v1/auth/google', {
                method: 'POST',
                body: { credential: response.credential, csrf_token: challenge.csrf_token },
              });
              setAccessToken(auth.access_token);
              state.user = auth.user;
              await loadUserExtras();
              closeModal();
              renderHeader();
              renderRoute();
            } catch (err) {
              toast(err.message, true);
            }
          },
        });
        const btnWidth = Math.min(390, Math.max(240, slot.clientWidth || 320));
        window.google.accounts.id.renderButton(slot, {
          theme: 'outline',
          size: 'large',
          width: btnWidth,
        });
      };

      if (!window.google?.accounts?.id) {
        const script = document.createElement('script');
        script.src = 'https://accounts.google.com/gsi/client';
        script.async = true;
        script.onload = mountGoogle;
        document.head.appendChild(script);
      } else {
        mountGoogle();
      }
    } catch {
      // keep fallback button
    }
  } else {
    document.getElementById('btn-google-fallback')?.addEventListener('click', () => {
      toast(`Google: ${t('auth_not_configured')}`, true);
    });
  }

  // 2. Yandex ID OAuth 2.0 redirect
  document.getElementById('btn-yandex-login')?.addEventListener('click', () => {
    if (!cfg.yandex_client_id) {
      toast(`Yandex ID: ${t('auth_not_configured')}`, true);
      return;
    }
    const returnTo = encodeURIComponent(window.location.href);
    window.location.href = `${API_BASE}/api/v1/auth/yandex/start?return_to=${returnTo}`;
  });

  // 3. Telegram OpenID Connect (oauth.telegram.org) OR classic Telegram Login Widget fallback
  if (cfg.telegram_oidc_enabled) {
    document.getElementById('btn-telegram-fallback')?.addEventListener('click', () => {
      const returnTo = encodeURIComponent(window.location.href);
      window.location.href = `${API_BASE}/api/v1/auth/telegram/start?return_to=${returnTo}`;
    });
  } else if (cfg.telegram_bot_username) {
    const slot = document.getElementById('telegram-signin-slot');
    if (slot) {
      slot.innerHTML = '';
      window.onMastozonTelegramAuth = async (tgUser) => {
        try {
          const challenge = await apiFetch('/api/v1/auth/challenge');
          const auth = await apiFetch('/api/v1/auth/telegram', {
            method: 'POST',
            body: { ...tgUser, csrf_token: challenge.csrf_token },
          });
          setAccessToken(auth.access_token);
          state.user = auth.user;
          await loadUserExtras();
          closeModal();
          renderHeader();
          renderRoute();
        } catch (err) {
          toast(err.message, true);
        }
      };
      const tgScript = document.createElement('script');
      tgScript.async = true;
      tgScript.src = 'https://telegram.org/js/telegram-widget.js?22';
      tgScript.setAttribute('data-telegram-login', cfg.telegram_bot_username);
      tgScript.setAttribute('data-size', 'large');
      tgScript.setAttribute('data-radius', '10');
      tgScript.setAttribute('data-onauth', 'onMastozonTelegramAuth(user)');
      tgScript.setAttribute('data-request-access', 'write');
      slot.appendChild(tgScript);
    }
  } else {
    document.getElementById('btn-telegram-fallback')?.addEventListener('click', () => {
      toast(`Telegram: ${t('auth_not_configured')}`, true);
    });
  }

  // 4. Optional local Dev quick login
  document.getElementById('btn-dev-login')?.addEventListener('click', async () => {
    try {
      const auth = await apiFetch('/api/v1/auth/dev', {
        method: 'POST',
        body: { email: 'admin@mastazon.ru', role: 'admin' },
      });
      setAccessToken(auth.access_token);
      state.user = auth.user;
      await loadUserExtras();
      closeModal();
      renderHeader();
      renderRoute();
    } catch (err) {
      toast(err.message, true);
    }
  });
}

// =============================================================================
// VIEWS
// =============================================================================
async function renderHome() {
  const [newestRes, topRes] = await Promise.all([
    apiFetch('/api/v1/anime?sort=newest&limit=12'),
    apiFetch('/api/v1/anime?sort=rating&limit=12'),
  ]);
  const newest = newestRes?.items || [];
  const top = topRes?.items || [];
  const hero = newest[0] || null;
  const heroText = hero ? pickAnimeText(hero) : null;
  const ny = isNewYearSeason();
  const nyYear = getNewYearNumber();

  $root.innerHTML = `
    ${
      hero
        ? `<section class="hero">
             <div class="hero-bg" style="background-image:url('${esc(hero.banner_url || hero.poster_url || '')}')"></div>
             <div class="hero-scrim"></div>
             <div class="hero-content">
               <div class="hero-main">
                 <div class="dub-eyebrow">
                   <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3"><path d="M2 10v4m4-7v10m4-13v16m4-12v8m4-5v2m4-4v6"/></svg>
                   <span>${esc(t('dub_badge'))}${ny ? ` · С НОВЫМ ${nyYear} ГОДОМ! ❄️` : ''}</span>
                 </div>
                 <h1 class="hero-title">${esc(heroText.title)}</h1>
                 <div class="hero-meta">
                   ${hero.release_year ? `<span>${hero.release_year}</span>` : ''}
                   <span>${esc(formatEnum('fmt', hero.format))}</span>
                   <span>${hero.available_episode_count} ${esc(t('episodes_short'))}</span>
                   ${hero.age_rating !== null ? `<span>${hero.age_rating}+</span>` : ''}
                 </div>
                 <p class="hero-desc">${esc(heroText.description)}</p>
                 <div class="hero-cta">
                   <a class="btn btn-primary" href="/anime/${esc(hero.slug)}?autoplay=1" data-link>▶ ${esc(t('watch'))}</a>
                   <a class="btn btn-ghost" href="/anime/${esc(hero.slug)}" data-link>ⓘ ${esc(t('details'))}</a>
                 </div>
               </div>
               <div class="hero-corner">${esc(t('only_dub'))}${ny ? ' ❄️' : ''}</div>
             </div>
             ${ny ? renderGarlandHtml('hero') : ''}
           </section>`
        : ''
    }

    <div class="container">
      <p class="tagline">${esc(t('tagline'))}</p>
      <div class="genre-strip">
        <a class="pill active" href="/catalog" data-link>⊞ ${esc(t('all_anime'))}</a>
        ${state.genres
          .slice(0, 10)
          .map((g) => `<a class="pill" href="/catalog?genre=${esc(g.slug)}" data-link>${esc(pickTaxonomyName(g))}</a>`)
          .join('')}
      </div>

      <div class="section-head">
        <h2>${esc(t('new_arrivals'))}${ny ? ' 🎄' : ''}</h2>
        <a class="section-link" href="/catalog?sort=newest" data-link>${esc(t('see_all'))} →</a>
      </div>
      <div class="poster-grid">
        ${newest.length ? newest.map(renderAnimeCard).join('') : `<p style="color:var(--muted)">${esc(t('no_results'))}</p>`}
      </div>

      <div class="section-head">
        <h2>${esc(t('top_rated'))}${ny ? ' 🌟' : ''}</h2>
        <a class="section-link" href="/catalog?sort=rating" data-link>${esc(t('see_all'))} →</a>
      </div>
      <div class="poster-grid">
        ${top.length ? top.map(renderAnimeCard).join('') : `<p style="color:var(--muted)">${esc(t('no_results'))}</p>`}
      </div>
    </div>
  `;
}

async function renderCatalog() {
  const sp = new URLSearchParams(window.location.search);
  const query = {
    page: sp.get('page') || '1',
    q: sp.get('q') || '',
    genre: sp.get('genre') || '',
    tag: sp.get('tag') || '',
    format: sp.get('format') || '',
    year: sp.get('year') || '',
    release_status: sp.get('release_status') || '',
    dub_status: sp.get('dub_status') || '',
    sort: sp.get('sort') || 'newest',
  };

  const apiSp = new URLSearchParams();
  Object.entries(query).forEach(([k, v]) => {
    if (v) apiSp.set(k, v);
  });
  apiSp.set('limit', '24');

  const data = await apiFetch(`/api/v1/anime?${apiSp.toString()}`);
  const items = data?.items || [];

  const activeFilterCount = ['q', 'genre', 'tag', 'format', 'year', 'release_status', 'dub_status'].filter(
    (k) => Boolean(query[k])
  ).length;

  $root.innerHTML = `
    <div class="container">
      <div class="catalog-layout">
        <form class="filter-panel" id="catalog-filter-form">
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <h3 style="margin:0;">${esc(t('filters'))}</h3>
            <button type="button" class="btn btn-sm filter-close-mobile" id="filter-close-btn">×</button>
          </div>
          <div class="field">
            <label>${esc(t('search'))}</label>
            <input class="input" name="q" value="${esc(query.q)}" placeholder="${esc(t('search_placeholder'))}" />
          </div>
          <div class="field">
            <label>${esc(t('genre'))}</label>
            <select class="select" name="genre">
              <option value="">${esc(t('all'))}</option>
              ${state.genres.map((g) => `<option value="${esc(g.slug)}" ${query.genre === g.slug ? 'selected' : ''}>${esc(pickTaxonomyName(g))}</option>`).join('')}
            </select>
          </div>
          <div class="field">
            <label>${esc(t('tag'))}</label>
            <select class="select" name="tag">
              <option value="">${esc(t('all'))}</option>
              ${state.tags.map((g) => `<option value="${esc(g.slug)}" ${query.tag === g.slug ? 'selected' : ''}>${esc(pickTaxonomyName(g))}</option>`).join('')}
            </select>
          </div>
          <div class="field">
            <label>${esc(t('format'))}</label>
            <select class="select" name="format">
              <option value="">${esc(t('all'))}</option>
              ${['tv', 'movie', 'ova', 'ona', 'special'].map((f) => `<option value="${f}" ${query.format === f ? 'selected' : ''}>${esc(t(`fmt_${f}`))}</option>`).join('')}
            </select>
          </div>
          <div class="field">
            <label>${esc(t('year'))}</label>
            <input class="input" name="year" type="number" min="1950" max="2035" value="${esc(query.year)}" placeholder="2026" />
          </div>
          <div class="field">
            <label>${esc(t('release_status'))}</label>
            <select class="select" name="release_status">
              <option value="">${esc(t('all'))}</option>
              ${['announced', 'airing', 'finished', 'hiatus', 'cancelled'].map((s) => `<option value="${s}" ${query.release_status === s ? 'selected' : ''}>${esc(t(`rel_${s}`))}</option>`).join('')}
            </select>
          </div>
          <div class="field">
            <label>${esc(t('dub_status'))}</label>
            <select class="select" name="dub_status">
              <option value="">${esc(t('all'))}</option>
              ${['planned', 'in_progress', 'finished', 'paused', 'cancelled'].map((s) => `<option value="${s}" ${query.dub_status === s ? 'selected' : ''}>${esc(t(`dub_${s}`))}</option>`).join('')}
            </select>
          </div>
          <div style="display:flex;gap:8px;">
            <button type="submit" class="btn btn-primary btn-sm" style="flex:1;">${esc(t('apply'))}</button>
            <button type="button" class="btn btn-sm" id="filter-reset-btn">${esc(t('reset'))}</button>
          </div>
        </form>

        <div>
          <div class="catalog-toolbar">
            <div style="font-weight:700;">${esc(t('found_titles', { n: data?.total ?? 0 }))}</div>
            <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
              <button type="button" class="btn btn-sm mobile-filter-toggle" id="filter-open-btn">
                ⚙ ${esc(t('filters'))}${activeFilterCount > 0 ? ` (${activeFilterCount})` : ''}
              </button>
              <select class="select" id="catalog-sort" style="width:auto;">
                ${['newest', 'rating', 'year', 'title', 'updated']
                  .map((s) => `<option value="${s}" ${query.sort === s ? 'selected' : ''}>${esc(t(`sort_${s}`))}</option>`)
                  .join('')}
              </select>
            </div>
          </div>

          <div class="poster-grid">
            ${items.length ? items.map(renderAnimeCard).join('') : `<p style="color:var(--muted)">${esc(t('no_results'))}</p>`}
          </div>

          ${
            data?.pages > 1
              ? `<div class="pagination">
                   <button class="btn btn-sm" id="pg-prev" ${data.page <= 1 ? 'disabled' : ''}>←</button>
                   <span>${data.page} / ${data.pages}</span>
                   <button class="btn btn-sm" id="pg-next" ${data.page >= data.pages ? 'disabled' : ''}>→</button>
                 </div>`
              : ''
          }
        </div>
      </div>
    </div>
  `;

  const applyParams = (overrides = {}) => {
    const fd = new FormData(document.getElementById('catalog-filter-form'));
    const next = new URLSearchParams();
    for (const [k, v] of fd.entries()) {
      if (String(v).trim()) next.set(k, String(v).trim());
    }
    const sortVal = document.getElementById('catalog-sort')?.value;
    if (sortVal && sortVal !== 'newest') next.set('sort', sortVal);
    Object.entries(overrides).forEach(([k, v]) => {
      if (v) next.set(k, String(v));
      else next.delete(k);
    });
    navigate(`/catalog${next.toString() ? `?${next.toString()}` : ''}`);
  };

  document.getElementById('catalog-filter-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    applyParams({ page: null });
  });
  document.getElementById('filter-open-btn')?.addEventListener('click', () => {
    document.getElementById('catalog-filter-form')?.classList.toggle('mobile-open');
  });
  document.getElementById('filter-close-btn')?.addEventListener('click', () => {
    document.getElementById('catalog-filter-form')?.classList.remove('mobile-open');
  });
  document.getElementById('filter-reset-btn')?.addEventListener('click', () => navigate('/catalog'));
  document.getElementById('catalog-sort')?.addEventListener('change', () => applyParams({ page: null }));
  document.getElementById('pg-prev')?.addEventListener('click', () => applyParams({ page: data.page - 1 }));
  document.getElementById('pg-next')?.addEventListener('click', () => applyParams({ page: data.page + 1 }));
}

function openReportModal({ animeId = null, episodeId = null, commentId = null }) {
  if (!state.user) return openAuthModal();
  openModal(`
    <h3 style="margin:0 0 12px;">${esc(t('report_issue'))}</h3>
    <form id="report-form" style="display:flex;flex-direction:column;gap:12px;">
      <div class="field">
        <label>Причина / Reason</label>
        <input class="input" name="reason" required maxlength="100" placeholder="Не воспроизводится видео / Ошибка озвучки" />
      </div>
      <div class="field">
        <label>Подробности / Description</label>
        <textarea class="textarea" name="description" maxlength="5000"></textarea>
      </div>
      <button type="submit" class="btn btn-primary">${esc(t('send'))}</button>
    </form>
  `);
  document.getElementById('report-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    try {
      await apiFetch('/api/v1/reports', {
        method: 'POST',
        body: {
          ...(animeId ? { anime_id: animeId } : {}),
          ...(episodeId ? { episode_id: episodeId } : {}),
          ...(commentId ? { comment_id: commentId } : {}),
          reason: fd.get('reason'),
          description: fd.get('description'),
        },
      });
      closeModal();
      toast(t('report_sent'));
    } catch (err) {
      toast(err.message, true);
    }
  });
}

async function renderCommentsBlock(container, { endpoint, animeId, episodeId }) {
  const data = await apiFetch(`${endpoint}?limit=30`);
  const items = data?.items || [];

  container.innerHTML = `
    <div class="comments-box">
      <h3 style="margin:0;">${esc(t('comments'))} (${data?.total ?? 0})</h3>
      ${
        state.user
          ? `<form id="comment-create-form" class="panel" style="display:flex;flex-direction:column;gap:10px;">
               <textarea class="textarea" name="body" required maxlength="5000" placeholder="${esc(t('write_comment'))}"></textarea>
               <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;">
                 <label class="checkbox-inline"><input type="checkbox" name="is_spoiler" /><span>${esc(t('mark_spoiler'))}</span></label>
                 <button type="submit" class="btn btn-primary btn-sm">${esc(t('send'))}</button>
               </div>
             </form>`
          : `<div class="panel" style="display:flex;align-items:center;justify-content:space-between;gap:12px;">
               <span style="color:var(--muted)">${esc(t('login_to_comment'))}</span>
               <button type="button" class="btn btn-primary btn-sm" id="comment-login-btn">${esc(t('login'))}</button>
             </div>`
      }
      ${items
        .map(
          (c) => `
        <div class="comment-card">
          <div class="comment-head">
            <a class="comment-author" href="/u/${esc(c.username)}" data-link>
              ${
                c.avatar_url
                  ? `<img class="avatar-sm" src="${esc(c.avatar_url)}" alt="" />`
                  : `<span class="avatar-sm">${esc((c.display_name || c.username || 'U').slice(0, 1).toUpperCase())}</span>`
              }
              <span>${esc(c.display_name || c.username)}</span>
            </a>
            <div style="display:flex;gap:8px;align-items:center;">
              <span style="color:var(--muted);font-size:12px;">${new Date(c.created_at).toLocaleDateString()}</span>
              ${
                state.user && (state.user.id === c.user_id || state.user.role === 'admin' || state.user.role === 'moderator')
                  ? `<button type="button" class="btn btn-sm btn-danger" data-del-comment="${esc(c.id)}">×</button>`
                  : `<button type="button" class="btn btn-sm" data-report-comment="${esc(c.id)}">!</button>`
              }
            </div>
          </div>
          <div class="${c.is_spoiler ? 'spoiler-blur' : ''}" onclick="this.classList.add('revealed')">${esc(c.body)}</div>
        </div>`
        )
        .join('')}
    </div>
  `;

  container.querySelector('#comment-login-btn')?.addEventListener('click', openAuthModal);
  container.querySelector('#comment-create-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    try {
      await apiFetch(endpoint, {
        method: 'POST',
        body: { body: fd.get('body'), is_spoiler: fd.get('is_spoiler') === 'on' },
      });
      await renderCommentsBlock(container, { endpoint, animeId, episodeId });
    } catch (err) {
      toast(err.message, true);
    }
  });
  container.querySelectorAll('[data-del-comment]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await apiFetch(`/api/v1/comments/${btn.dataset.delComment}`, { method: 'DELETE' });
        await renderCommentsBlock(container, { endpoint, animeId, episodeId });
      } catch (err) {
        toast(err.message, true);
      }
    });
  });
  container.querySelectorAll('[data-report-comment]').forEach((btn) => {
    btn.addEventListener('click', () => openReportModal({ commentId: btn.dataset.reportComment }));
  });
}

async function renderAnimeDetail(slug) {
  const [anime, seasons] = await Promise.all([
    apiFetch(`/api/v1/anime/${encodeURIComponent(slug)}`),
    apiFetch(`/api/v1/anime/${encodeURIComponent(slug)}/seasons`),
  ]);

  let activeSeason = seasons[0] || null;
  let episodes = activeSeason ? await apiFetch(`/api/v1/seasons/${activeSeason.id}/episodes`) : [];

  const sp = new URLSearchParams(window.location.search);
  if (sp.get('autoplay') === '1' && episodes[0]) {
    return navigate(`/watch/${episodes[0].id}`);
  }

  const text = pickAnimeText(anime);
  const entry = anime.user_entry || {};

  $root.innerHTML = `
    <div class="detail-banner" style="background-image:url('${esc(anime.banner_url || anime.poster_url || '')}')"></div>
    <div class="container detail-wrap">
      <div class="breadcrumb">
        <a href="/catalog" data-link>${esc(t('nav_catalog'))}</a>
        <span>›</span>
        <span>${esc(text.title)}</span>
      </div>

      <div class="detail-grid">
        <aside class="detail-sidebar">
          <div class="detail-poster">
            ${
              anime.poster_url
                ? `<img src="${esc(anime.poster_url)}" alt="${esc(text.title)}" />`
                : `<div class="poster-placeholder">${esc(text.title.slice(0, 1).toUpperCase())}</div>`
            }
          </div>
          ${
            episodes[0]
              ? `<a class="btn btn-primary btn-block" href="/watch/${esc(episodes[0].id)}" data-link>▶ ${esc(t('watch'))}</a>`
              : `<button class="btn btn-primary btn-block" disabled>▶ ${esc(t('watch'))}</button>`
          }
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">
            <button type="button" class="btn btn-sm ${entry.is_saved ? 'btn-primary' : ''}" id="act-save">
              ${entry.is_saved ? '✓ ' + esc(t('saved')) : '+ ' + esc(t('save'))}
            </button>
            <button type="button" class="btn btn-sm ${entry.is_liked ? 'btn-primary' : ''}" id="act-like">
              ♥ ${esc(t('like'))} · <span id="like-count">${anime.like_count}</span>
            </button>
          </div>
          <div class="field">
            <label>${esc(t('list_status'))}</label>
            <select class="select" id="act-status">
              <option value="">—</option>
              ${['planned', 'watching', 'completed', 'paused', 'dropped', 'rewatching']
                .map((s) => `<option value="${s}" ${entry.status === s ? 'selected' : ''}>${esc(t(`status_${s}`))}</option>`)
                .join('')}
            </select>
          </div>
          <div class="field">
            <label>${esc(t('my_score'))}</label>
            <select class="select" id="act-score">
              <option value="">—</option>
              ${[10, 9, 8, 7, 6, 5, 4, 3, 2, 1]
                .map((n) => `<option value="${n}" ${Number(entry.score) === n ? 'selected' : ''}>★ ${n}</option>`)
                .join('')}
            </select>
          </div>
          <details class="panel" style="padding:12px;">
            <summary style="cursor:pointer;font-weight:700;font-size:13px;">${esc(t('notes_dates'))}</summary>
            <div style="display:flex;flex-direction:column;gap:8px;margin-top:10px;">
              <input class="input" type="date" id="act-started" value="${esc(entry.started_on || '')}" />
              <input class="input" type="date" id="act-completed" value="${esc(entry.completed_on || '')}" />
              <textarea class="textarea" id="act-notes" placeholder="...">${esc(entry.notes || '')}</textarea>
              <button type="button" class="btn btn-primary btn-sm" id="act-save-notes">${esc(t('save'))}</button>
              ${
                entry.status || entry.is_saved || entry.is_liked
                  ? `<button type="button" class="btn btn-danger btn-sm" id="act-remove-list">${esc(t('remove_from_list'))}</button>`
                  : ''
              }
            </div>
          </details>
          <button type="button" class="btn btn-sm btn-block" id="act-report-anime">⚑ ${esc(t('report_issue'))}</button>
        </aside>

        <div>
          <div class="dub-eyebrow"><span>${esc(t('dub_badge'))}</span></div>
          <h1 style="margin:0 0 6px;font-size:36px;line-height:1.15;">${esc(text.title)}</h1>
          <div style="color:var(--muted);margin-bottom:10px;">${esc([anime.title_original, anime.title_english].filter(Boolean).join(' · '))}</div>

          <div class="detail-pills">
            <span class="meta-pill">${esc(formatEnum('fmt', anime.format))}</span>
            ${anime.release_year ? `<span class="meta-pill">${anime.release_year}</span>` : ''}
            <span class="meta-pill">${esc(formatEnum('rel', anime.release_status))}</span>
            ${anime.age_rating !== null ? `<span class="meta-pill">${anime.age_rating}+</span>` : ''}
            ${anime.average_score ? `<span class="meta-pill" style="border-color:var(--accent);color:var(--accent);">★ ${Number(anime.average_score).toFixed(1)} (${anime.score_count})</span>` : ''}
          </div>

          <p style="white-space:pre-line;">${esc(text.description)}</p>

          <div style="display:flex;flex-wrap:wrap;gap:8px;margin:14px 0;">
            ${(anime.genres || []).map((g) => `<a class="pill" href="/catalog?genre=${esc(g.slug)}" data-link>${esc(pickTaxonomyName(g))}</a>`).join('')}
            ${(anime.tags || []).map((tg) => `<a class="pill" href="/catalog?tag=${esc(tg.slug)}" data-link>#${esc(pickTaxonomyName(tg))}</a>`).join('')}
          </div>

          <div class="meta-grid">
            <div class="meta-item"><span>${esc(t('meta_episodes'))}</span><strong>${anime.available_episode_count}${anime.expected_regular_episode_count ? ` / ${anime.expected_regular_episode_count}` : ''}</strong></div>
            <div class="meta-item"><span>${esc(t('meta_seasons'))}</span><strong>${anime.regular_season_count || seasons.length}</strong></div>
            <div class="meta-item"><span>${esc(t('dub_status'))}</span><strong>${esc(formatEnum('dub', anime.dub_status))}</strong></div>
            <div class="meta-item"><span>${esc(t('meta_studio'))}</span><strong>${esc((anime.studios || []).map((s) => s.name).join(', ') || '—')}</strong></div>
            <div class="meta-item"><span>${esc(t('meta_aired'))}</span><strong>${esc(anime.first_aired_on || anime.release_year || '—')}</strong></div>
            <div class="meta-item"><span>${esc(t('meta_duration'))}</span><strong>${anime.default_duration_seconds ? `${Math.round(anime.default_duration_seconds / 60)} ${esc(t('min_short'))}` : '—'}</strong></div>
          </div>

          ${
            anime.trailer_url
              ? `<a class="btn btn-sm" id="act-trailer-link" href="${esc(anime.trailer_url)}" target="_blank" rel="noopener" style="margin-bottom:20px;">▶ ${esc(t('trailer'))}</a>`
              : ''
          }

          <div class="section-head" style="margin-top:20px;">
            <h2 style="font-size:20px;">${esc(t('episodes_list'))}</h2>
            ${
              seasons.length > 0
                ? `<select class="select" id="season-select" style="width:auto;">
                     ${seasons.map((s) => `<option value="${esc(s.id)}">${esc(s.title || t('season_n', { n: s.number }))} (${s.available_episode_count})</option>`).join('')}
                   </select>`
                : ''
            }
          </div>

          <div class="episode-grid" id="detail-episodes-grid"></div>
          <div id="detail-comments"></div>
        </div>
      </div>
    </div>
  `;

  const renderEpCards = (eps) => {
    const grid = document.getElementById('detail-episodes-grid');
    if (!grid) return;
    grid.innerHTML = eps.length
      ? eps
          .map(
            (ep) => `
          <a class="episode-card" href="/watch/${esc(ep.id)}" data-link>
            <div class="ep-thumb">
              ${
                ep.thumbnail_url || anime.banner_url
                  ? `<img src="${esc(ep.thumbnail_url || anime.banner_url)}" alt="" loading="lazy" />`
                  : ''
              }
            </div>
            <div class="ep-info">
              <div class="ep-num">${esc(t('episode_n', { n: ep.display_number || ep.number }))}</div>
              <div class="ep-title">${esc(ep.title || t('episode_n', { n: ep.number }))}</div>
            </div>
          </a>`
          )
          .join('')
      : `<p style="color:var(--muted)">${esc(t('no_results'))}</p>`;
  };
  renderEpCards(episodes);

  document.getElementById('season-select')?.addEventListener('change', async (e) => {
    episodes = await apiFetch(`/api/v1/seasons/${e.target.value}/episodes`);
    renderEpCards(episodes);
  });

  async function updateEntry(patch) {
    if (!state.user) return openAuthModal();
    try {
      const updated = await apiFetch(`/api/v1/users/me/anime/${anime.id}`, { method: 'PUT', body: patch });
      Object.assign(entry, updated);
      if (updated.anime_stats) {
        const lc = document.getElementById('like-count');
        if (lc) lc.textContent = String(updated.anime_stats.like_count);
      }
      toast(t('saved'));
      renderAnimeDetail(slug);
    } catch (err) {
      toast(err.message, true);
    }
  }

  document.getElementById('act-save')?.addEventListener('click', () => updateEntry({ is_saved: !entry.is_saved }));
  document.getElementById('act-like')?.addEventListener('click', () => updateEntry({ is_liked: !entry.is_liked }));
  document.getElementById('act-status')?.addEventListener('change', (e) => updateEntry({ status: e.target.value || null }));
  document.getElementById('act-score')?.addEventListener('change', (e) => updateEntry({ score: e.target.value ? Number(e.target.value) : null }));
  document.getElementById('act-save-notes')?.addEventListener('click', () =>
    updateEntry({
      started_on: document.getElementById('act-started')?.value || null,
      completed_on: document.getElementById('act-completed')?.value || null,
      notes: document.getElementById('act-notes')?.value || null,
    })
  );
  document.getElementById('act-remove-list')?.addEventListener('click', async () => {
    await apiFetch(`/api/v1/users/me/anime/${anime.id}`, { method: 'DELETE' });
    renderAnimeDetail(slug);
  });
  document.getElementById('act-report-anime')?.addEventListener('click', () => openReportModal({ animeId: anime.id }));
  document.getElementById('act-trailer-link')?.addEventListener('click', () => {
    trackContentView('trailer_view', {
      entityType: 'trailer',
      entityId: anime.slug,
      entityLabel: `${text.title} (Трейлер)`,
    });
  });

  trackContentView('anime_view', {
    entityType: 'anime',
    entityId: anime.slug,
    entityLabel: text.title,
  });

  await renderCommentsBlock(document.getElementById('detail-comments'), {
    endpoint: `/api/v1/anime/${anime.id}/comments`,
    animeId: anime.id,
  });
}

async function renderWatch(episodeId) {
  const episode = await apiFetch(`/api/v1/episodes/${encodeURIComponent(episodeId)}`);
  const seasonEpisodes = await apiFetch(`/api/v1/seasons/${episode.season_id}/episodes`);

  $root.innerHTML = `
    <div class="container">
      <div class="breadcrumb">
        <a href="/anime/${esc(episode.anime_slug)}" data-link>${esc(episode.anime_title)}</a>
        <span>›</span>
        <span>${esc(t('season_n', { n: episode.season_number }))} · ${esc(t('episode_n', { n: episode.display_number || episode.number }))}</span>
      </div>

      <div id="player-mount"></div>

      <div style="margin-top:18px;">
        <div class="dub-eyebrow"><span>${esc(episode.dubbing || BRAND_NAME)}</span></div>
        <h1 style="margin:0 0 6px;font-size:26px;">${esc(episode.title || t('episode_n', { n: episode.number }))}</h1>
        ${episode.description ? `<p style="color:var(--muted);">${esc(episode.description)}</p>` : ''}
      </div>

      <div class="section-head"><h2 style="font-size:18px;">${esc(t('episodes_list'))}</h2></div>
      <div class="episode-grid">
        ${seasonEpisodes
          .map(
            (ep) => `
          <a class="episode-card ${ep.id === episode.id ? 'active' : ''}" href="/watch/${esc(ep.id)}" data-link>
            <div class="ep-info">
              <div class="ep-num">${esc(t('episode_n', { n: ep.display_number || ep.number }))}</div>
              <div class="ep-title">${esc(ep.title || t('episode_n', { n: ep.number }))}</div>
            </div>
          </a>`
          )
          .join('')}
      </div>

      <div id="watch-comments"></div>
      ${
        Array.isArray(episode.cast) && episode.cast.length > 0
          ? `<section class="cast-section" id="watch-cast">
               <h2 class="cast-heading">Озвучивали:</h2>
               <div class="cast-list">
                 ${episode.cast
                   .map(
                     (c) => `
                   <div class="cast-row">
                     <span class="cast-char">${esc(c.character_name)}</span>
                     <span class="cast-dash">—</span>
                     <a class="cast-actor-btn" href="/team?${encodeURIComponent(c.username)}" data-link>
                       ${
                         c.avatar_url
                           ? `<img class="cast-actor-av" src="${esc(c.avatar_url)}" alt="" loading="lazy" />`
                           : `<span class="cast-actor-av">${esc((c.display_name || c.username || '?').slice(0, 1).toUpperCase())}</span>`
                       }
                       <span>${esc(c.display_name)}</span>
                     </a>
                   </div>`
                   )
                   .join('')}
               </div>
             </section>`
          : ''
      }
    </div>
  `;

  state.cleanupView = mountEpisodePlayer({
    container: document.getElementById('player-mount'),
    episode,
    user: state.user,
    settings: state.settings,
    onNavigateEpisode: (nextId) => navigate(`/watch/${nextId}`),
    onReport: () => openReportModal({ episodeId: episode.id, animeId: episode.anime_id }),
  });

  await renderCommentsBlock(document.getElementById('watch-comments'), {
    endpoint: `/api/v1/episodes/${episode.id}/comments`,
    episodeId: episode.id,
  });

  trackContentView('episode_view', {
    entityType: 'episode',
    entityId: episode.id,
    entityLabel: `${episode.anime_title} · S${episode.season_number}E${episode.display_number || episode.number}`,
  });
}

async function renderMyList() {
  if (!state.user) {
    $root.innerHTML = `<div class="container"><div class="panel" style="text-align:center;padding:48px;">
      <h2>${esc(t('nav_my_list'))}</h2>
      <p style="color:var(--muted)">${esc(t('auth_sub'))}</p>
      <button class="btn btn-primary" id="mylist-login">${esc(t('login'))}</button>
    </div></div>`;
    document.getElementById('mylist-login')?.addEventListener('click', openAuthModal);
    return;
  }

  const sp = new URLSearchParams(window.location.search);
  const tab = sp.get('tab') || 'all';
  const apiParams = new URLSearchParams({ limit: '50' });
  if (tab === 'saved') apiParams.set('saved', 'true');
  else if (tab === 'liked') apiParams.set('liked', 'true');
  else if (tab !== 'all') apiParams.set('status', tab);

  const data = await apiFetch(`/api/v1/users/me/anime?${apiParams.toString()}`);
  const items = data?.items || [];
  const tabs = [
    ['all', t('all')],
    ['watching', t('status_watching')],
    ['planned', t('status_planned')],
    ['completed', t('status_completed')],
    ['paused', t('status_paused')],
    ['dropped', t('status_dropped')],
    ['saved', t('saved')],
    ['liked', t('like')],
  ];

  $root.innerHTML = renderAccountShell(
    'my-list',
    `
      <div class="dub-eyebrow"><span>✦ ${esc(BRAND_NAME)}</span></div>
      <h1 style="margin:0 0 18px;font-size:32px;">${esc(t('nav_my_list'))}</h1>
      <div class="tabs">
        ${tabs.map(([k, label]) => `<a class="pill ${tab === k ? 'active' : ''}" href="/my-list?tab=${k}" data-link>${esc(label)}</a>`).join('')}
      </div>
      <div class="poster-grid">
        ${items.length ? items.map(renderAnimeCard).join('') : `<p style="color:var(--muted)">${esc(t('empty_list'))}</p>`}
      </div>
    `
  );
}

async function renderHistory() {
  if (!state.user) return openAuthModal();
  const data = await apiFetch('/api/v1/users/me/history?limit=40');
  const items = data?.items || [];

  $root.innerHTML = renderAccountShell(
    'history',
    `
      <div class="dub-eyebrow"><span>✦ ${esc(BRAND_NAME)}</span></div>
      <h1 style="margin:0 0 18px;font-size:32px;">${esc(t('history'))}</h1>
      <div class="episode-grid">
        ${
          items.length
            ? items
                .map((h) => {
                  const pct = h.duration_seconds ? Math.min(100, Math.round((h.position_seconds / h.duration_seconds) * 100)) : 0;
                  return `
                    <a class="episode-card" href="/watch/${esc(h.episode_id)}" data-link>
                      <div class="ep-thumb">
                        ${h.thumbnail_url || h.anime_poster_url ? `<img src="${esc(h.thumbnail_url || h.anime_poster_url)}" alt="" />` : ''}
                      </div>
                      <div class="ep-info">
                        <div class="ep-num">${esc(h.anime_title)} · S${h.season_number}E${h.episode_number}</div>
                        <div class="ep-title">${esc(h.episode_title || t('episode_n', { n: h.episode_number }))}</div>
                        <div class="progress-track"><div class="progress-fill" style="width:${pct}%"></div></div>
                      </div>
                    </a>`;
                })
                .join('')
            : `<p style="color:var(--muted)">${esc(t('empty_list'))}</p>`
        }
      </div>
    `
  );
}

async function renderNotifications() {
  if (!state.user) return openAuthModal();
  const data = await apiFetch('/api/v1/users/me/notifications?limit=40');
  const items = data?.items || [];

  $root.innerHTML = renderAccountShell(
    'notifications',
    `
      <div class="dub-eyebrow"><span>✦ ${esc(BRAND_NAME)}</span></div>
      <div class="section-head" style="margin-top:0;">
        <h1 style="margin:0;font-size:32px;">${esc(t('notifications'))}</h1>
        <button class="btn btn-sm" id="notif-read-all">${esc(t('read_all'))}</button>
      </div>
      <div style="display:flex;flex-direction:column;gap:10px;">
        ${
          items.length
            ? items
                .map(
                  (n) => `
                <div class="panel" style="display:flex;justify-content:space-between;align-items:center;gap:14px;border-color:${n.is_read ? 'var(--line)' : 'var(--accent)'}">
                  <div>
                    <div style="font-weight:700;">${esc(n.title)}</div>
                    <div style="color:var(--muted);font-size:13px;">${esc(n.body)}</div>
                  </div>
                  <div style="display:flex;gap:8px;">
                    ${n.link_url ? `<a class="btn btn-primary btn-sm" href="${esc(n.link_url)}" data-link>→</a>` : ''}
                    ${!n.is_read ? `<button class="btn btn-sm" data-read-notif="${esc(n.id)}">✓</button>` : ''}
                  </div>
                </div>`
                )
                .join('')
            : `<p style="color:var(--muted)">${esc(t('empty_list'))}</p>`
        }
      </div>
    `
  );

  document.getElementById('notif-read-all')?.addEventListener('click', async () => {
    await apiFetch('/api/v1/users/me/notifications/read-all', { method: 'POST' });
    state.unreadCount = 0;
    renderHeader();
    renderNotifications();
  });
  $root.querySelectorAll('[data-read-notif]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await apiFetch(`/api/v1/users/me/notifications/${btn.dataset.readNotif}/read`, { method: 'POST' });
      await loadUserExtras();
      renderHeader();
      renderNotifications();
    });
  });
}

function renderAccountShell(activeKey, innerHtml) {
  const nav = [
    ['profile', '/profile', t('profile'), '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>'],
    ['settings', '/settings', t('settings'), '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="1" y1="14" x2="7" y2="14"/><line x1="9" y1="8" x2="15" y2="8"/><line x1="17" y1="16" x2="23" y2="16"/></svg>'],
    ['my-list', '/my-list', t('nav_my_list'), '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/></svg>'],
    ['history', '/history', t('history'), '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l3 2"/></svg>'],
    ['notifications', '/notifications', t('notifications'), '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>'],
    ['accounts', '/accounts', t('security'), '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>'],
  ];
  return `
    <div class="container">
      <div class="account-layout">
        <aside class="account-sidebar">
          ${nav
            .map(
              ([key, href, label, icon]) =>
                `<a class="acc-nav-link ${activeKey === key ? 'active' : ''}" href="${href}" data-link>${icon}<span>${esc(label)}</span></a>`
            )
            .join('')}
        </aside>
        <div style="min-width:0;max-width:780px;">${innerHtml}</div>
      </div>
    </div>
  `;
}

function renderSessionsBlock(sessions) {
  return `
    <div style="margin-top:30px;">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;margin-bottom:10px;flex-wrap:wrap;">
        <h3 style="margin:0;font-size:17px;">${esc(t('sessions'))}</h3>
        <button type="button" class="btn btn-sm" id="btn-logout-all">↪ ${esc(t('logout_all'))}</button>
      </div>
      <div>
        ${sessions
          .map(
            (s) => `
          <div class="session-row">
            <div class="session-left">
              <span class="social-ico" aria-hidden="true">
                <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg>
              </span>
              <div style="min-width:0;">
                <div style="font-weight:700;font-size:13px;word-break:break-word;">
                  ${esc((s.user_agent || 'Session').slice(0, 96))}
                  ${s.is_current ? `<span style="color:var(--accent);font-weight:700;"> · ${esc(t('this_device'))}</span>` : ''}
                </div>
                <div style="color:var(--muted);font-size:12px;">
                  ${new Date(s.last_used_at).toLocaleDateString()} · ${new Date(s.expires_at).toLocaleDateString()}
                </div>
              </div>
            </div>
            ${!s.is_current ? `<button type="button" class="btn btn-sm" data-revoke-session="${esc(s.id)}">${esc(t('logout'))}</button>` : ''}
          </div>`
          )
          .join('')}
      </div>
    </div>
  `;
}

function bindSessionsHandlers(reloadFn) {
  document.getElementById('btn-logout-all')?.addEventListener('click', async () => {
    await apiFetch('/api/v1/auth/logout-all', { method: 'POST' });
    setAccessToken(null);
    state.user = null;
    renderHeader();
    navigate('/');
  });
  $root.querySelectorAll('[data-revoke-session]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await apiFetch(`/api/v1/users/me/sessions/${btn.dataset.revokeSession}`, { method: 'DELETE' });
      await reloadFn();
    });
  });
}

async function renderProfile() {
  if (!state.user) return openAuthModal();
  const me = await apiFetch('/api/v1/users/me');
  state.user = me;

  $root.innerHTML = renderAccountShell(
    'profile',
    `
      <div class="dub-eyebrow"><span>✦ ${esc(BRAND_NAME)}</span></div>
      <h1 style="margin:0 0 18px;font-size:32px;">${esc(t('profile'))}</h1>
      <form class="panel" id="profile-form" style="display:grid;gap:14px;">
        <div style="display:flex;align-items:center;gap:16px;flex-wrap:wrap;">
          ${
            me.avatar_url
              ? `<img src="${esc(me.avatar_url)}" style="width:68px;height:68px;border-radius:50%;object-fit:cover;border:2px solid var(--accent);" />`
              : `<div class="avatar-sm" style="width:68px;height:68px;font-size:26px;">${esc((me.display_name || 'U').slice(0, 1).toUpperCase())}</div>`
          }
          <div>
            <input type="file" id="avatar-file-input" accept="image/png,image/jpeg,image/webp" />
            <div style="color:var(--muted);font-size:12px;">PNG, JPEG, WebP · ${esc(me.email || '')}</div>
          </div>
        </div>
        <div class="form-grid-2">
          <div class="field"><label>Username</label><input class="input" name="username" value="${esc(me.username || '')}" required pattern="^[A-Za-z0-9_]{3,30}$" /></div>
          <div class="field"><label>Display name</label><input class="input" name="display_name" value="${esc(me.display_name || '')}" required /></div>
        </div>
        <div class="field"><label>Bio</label><textarea class="textarea" name="bio">${esc(me.bio || '')}</textarea></div>
        <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;">
          <button type="submit" class="btn btn-primary">✓ ${esc(t('save'))}</button>
          <button type="button" class="btn btn-danger btn-sm" id="btn-logout">${esc(t('logout'))}</button>
        </div>
      </form>
    `
  );

  document.getElementById('avatar-file-input')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const fd = new FormData();
    fd.append('file', file);
    try {
      const res = await apiFetch('/api/v1/users/me/avatar', { method: 'POST', formData: fd });
      state.user = res.user;
      toast(t('profile_saved'));
      renderHeader();
      renderProfile();
    } catch (err) {
      toast(err.message, true);
    }
  });

  document.getElementById('profile-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    try {
      state.user = await apiFetch('/api/v1/users/me', {
        method: 'PATCH',
        body: {
          username: fd.get('username'),
          display_name: fd.get('display_name'),
          bio: fd.get('bio') || null,
        },
      });
      toast(t('profile_saved'));
      renderHeader();
    } catch (err) {
      toast(err.message, true);
    }
  });

  document.getElementById('btn-logout')?.addEventListener('click', performLogout);
}

async function renderSettings() {
  if (!state.user) return openAuthModal();
  const [settings, sessions] = await Promise.all([
    apiFetch('/api/v1/users/me/settings'),
    apiFetch('/api/v1/users/me/sessions'),
  ]);
  state.settings = settings;

  $root.innerHTML = renderAccountShell(
    'settings',
    `
      <div class="dub-eyebrow"><span>✦ ${esc(BRAND_NAME)}</span></div>
      <h1 style="margin:0 0 4px;font-size:32px;">${esc(t('settings'))}</h1>
      <p style="margin:0 0 12px;color:var(--muted);">${esc(t('settings_sub'))}</p>

      <form id="settings-form">
        <div class="settings-group">
          <h3>${esc(t('appearance'))}</h3>
          <div class="setting-row">
            <div class="setting-row-info"><strong>${esc(t('color_theme'))}</strong></div>
            <select class="select" name="theme">
              <option value="dark" ${settings.theme === 'dark' ? 'selected' : ''}>${esc(t('theme_dark'))}</option>
              <option value="light" ${settings.theme === 'light' ? 'selected' : ''}>${esc(t('theme_light'))}</option>
              <option value="system" ${settings.theme === 'system' ? 'selected' : ''}>${esc(t('theme_system'))}</option>
            </select>
          </div>
          <div class="setting-row">
            <div class="setting-row-info"><strong>${esc(t('ui_language_label'))}</strong></div>
            <select class="select" name="ui_language">
              <option value="ru" ${settings.ui_language === 'ru' ? 'selected' : ''}>Русский</option>
              <option value="uz" ${settings.ui_language === 'uz' ? 'selected' : ''}>O'zbekcha</option>
              <option value="en" ${settings.ui_language === 'en' ? 'selected' : ''}>English</option>
            </select>
          </div>
        </div>

        <div class="settings-group">
          <h3>${esc(t('player_section'))}</h3>
          <div class="setting-row">
            <div class="setting-row-info"><strong>${esc(t('video_quality'))}</strong></div>
            <select class="select" name="preferred_quality">
              <option value="0" ${!settings.preferred_quality ? 'selected' : ''}>${esc(t('quality_auto'))}</option>
              ${[1080, 720, 480, 360, 240]
                .map((q) => `<option value="${q}" ${settings.preferred_quality === q ? 'selected' : ''}>${q}p</option>`)
                .join('')}
            </select>
          </div>
          <label class="setting-row" style="cursor:pointer;">
            <div class="setting-row-info"><strong>${esc(t('autoplay_next'))}</strong></div>
            <input type="checkbox" name="autoplay_next" ${settings.autoplay_next ? 'checked' : ''} />
          </label>
          <label class="setting-row" style="cursor:pointer;">
            <div class="setting-row-info"><strong>${esc(t('skip_intro'))}</strong></div>
            <input type="checkbox" name="skip_intro" ${settings.skip_intro ? 'checked' : ''} />
          </label>
        </div>

        <div class="settings-group">
          <h3>${esc(t('privacy_section'))}</h3>
          <div class="setting-row">
            <div class="setting-row-info"><strong>${esc(t('list_visibility_label'))}</strong></div>
            <select class="select" name="list_visibility">
              <option value="public" ${settings.list_visibility === 'public' ? 'selected' : ''}>${esc(t('vis_public'))}</option>
              <option value="private" ${settings.list_visibility === 'private' ? 'selected' : ''}>${esc(t('vis_private'))}</option>
            </select>
          </div>
          <label class="setting-row" style="cursor:pointer;">
            <div class="setting-row-info"><strong>${esc(t('notify_new_ep_label'))}</strong></div>
            <input type="checkbox" name="notify_new_episodes" ${settings.notify_new_episodes ? 'checked' : ''} />
          </label>
        </div>

        <div style="margin-top:16px;">
          <button type="submit" class="btn btn-primary">✓ ${esc(t('save'))}</button>
        </div>
      </form>

      ${(() => {
        const c = getLocalConsent();
        return `
        <div class="settings-group" style="margin-top:24px;">
          <h3>Аналитика и приватность</h3>
          <label class="setting-row" style="cursor:pointer;">
            <div class="setting-row-info">
              <strong>Разрешить first-party аналитику Mastozon</strong>
              <div style="font-size:12px;color:var(--muted);">Помогает улучшать каталог и видеоплеер без сторонних трекеров</div>
            </div>
            <input type="checkbox" id="an-consent-allowed" ${c.analytics_allowed ? 'checked' : ''} />
          </label>
          <label class="setting-row" style="cursor:pointer;">
            <div class="setting-row-info">
              <strong>Связывать анонимную историю с моим аккаунтом</strong>
              <div style="font-size:12px;color:var(--muted);">Позволяет учитывать визиты до входа вместе с вашим профилем</div>
            </div>
            <input type="checkbox" id="an-consent-link" ${c.link_history_allowed ? 'checked' : ''} />
          </label>
          <label class="setting-row" style="cursor:pointer;">
            <div class="setting-row-info">
              <strong>Агрегированная география по стране</strong>
              <div style="font-size:12px;color:var(--muted);">Только код страны без точных координат и хранения IP</div>
            </div>
            <input type="checkbox" id="an-consent-geo" ${c.geo_allowed ? 'checked' : ''} />
          </label>
          <div style="display:flex;gap:10px;flex-wrap:wrap;margin-top:12px;">
            <button type="button" class="btn btn-sm" id="btn-save-analytics-consent">Сохранить настройки аналитики</button>
            <button type="button" class="btn btn-danger btn-sm" id="btn-delete-analytics-data">Удалить / анонимизировать мои данные аналитики</button>
          </div>
        </div>`;
      })()}

      ${renderSessionsBlock(sessions)}
    `
  );

  document.getElementById('settings-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    try {
      const updated = await apiFetch('/api/v1/users/me/settings', {
        method: 'PATCH',
        body: {
          ui_language: fd.get('ui_language'),
          theme: fd.get('theme'),
          list_visibility: fd.get('list_visibility'),
          preferred_quality: Number(fd.get('preferred_quality')),
          autoplay_next: fd.get('autoplay_next') === 'on',
          skip_intro: fd.get('skip_intro') === 'on',
          notify_new_episodes: fd.get('notify_new_episodes') === 'on',
        },
      });
      state.settings = updated;
      setLang(updated.ui_language);
      applyTheme(updated.theme);
      toast(t('settings_saved'));
      renderHeader();
      renderFooter();
      renderSettings();
    } catch (err) {
      toast(err.message, true);
    }
  });

  document.getElementById('btn-save-analytics-consent')?.addEventListener('click', async () => {
    const allowed = Boolean(document.getElementById('an-consent-allowed')?.checked);
    const link = Boolean(document.getElementById('an-consent-link')?.checked);
    const geo = Boolean(document.getElementById('an-consent-geo')?.checked);
    await saveAnalyticsConsent({
      analytics_allowed: allowed,
      link_history_allowed: allowed && link,
      geo_allowed: allowed && geo,
    });
    toast('Настройки приватности сохранены');
  });

  document.getElementById('btn-delete-analytics-data')?.addEventListener('click', async () => {
    if (!window.confirm('Анонимизировать вашу историю аналитики и отключить сбор данных?')) return;
    try {
      await deleteMyAnalyticsData();
      toast('Данные аналитики анонимизированы и сбор отключён');
      renderSettings();
    } catch (err) {
      toast(err.message, true);
    }
  });

  bindSessionsHandlers(renderSettings);
}

async function renderSecurity() {
  if (!state.user) return openAuthModal();
  const [me, sessions] = await Promise.all([
    apiFetch('/api/v1/users/me'),
    apiFetch('/api/v1/users/me/sessions'),
  ]);
  state.user = me;

  const sp = new URLSearchParams(window.location.search);
  if (sp.get('linked') === 'yandex') {
    toast('Яндекс ID подключён!');
    window.history.replaceState({}, '', '/accounts');
  } else if (sp.get('linked') === 'telegram') {
    toast('Telegram подключён!');
    window.history.replaceState({}, '', '/accounts');
  } else if (sp.get('link_error')) {
    toast(sp.get('link_error'), true);
    window.history.replaceState({}, '', '/accounts');
  }

  const googleLinked = Boolean(me.google?.linked || me.providers?.google);
  const yandexLinked = Boolean(me.yandex?.linked || me.providers?.yandex);
  const tgLinked = Boolean(me.telegram?.linked || me.providers?.telegram);

  $root.innerHTML = renderAccountShell(
    'accounts',
    `
      <div class="dub-eyebrow"><span>✦ ${esc(BRAND_NAME)}</span></div>
      <h1 style="margin:0 0 4px;font-size:32px;">${esc(t('security'))}</h1>
      <p style="margin:0 0 22px;color:var(--muted);">${esc(t('security_sub'))}</p>

      <h3 style="margin:0 0 4px;font-size:17px;">${esc(t('linked_socials'))}</h3>
      <p style="margin:0 0 12px;color:var(--muted);font-size:13px;">${esc(t('linked_socials_sub'))}</p>

      <div>
        <!-- Google -->
        <div class="social-row">
          <div class="social-left">
            <span class="social-ico">G</span>
            <div>
              <strong>Google</strong>
              <div style="font-size:12.5px;color:var(--muted);">
                ${googleLinked ? `${esc(me.email || '')} · ${esc(t('connected'))}` : esc(t('not_connected'))}
              </div>
            </div>
          </div>
          <span class="status-chip ${googleLinked ? 'linked' : ''}">${googleLinked ? '✓ ' + esc(t('connected')) : esc(t('not_connected'))}</span>
        </div>

        <!-- Яндекс ID -->
        <div class="social-row">
          <div class="social-left">
            <span class="social-ico" style="color:#fc3f1d;">Я</span>
            <div>
              <strong>Яндекс ID</strong>
              <div style="font-size:12.5px;color:var(--muted);">
                ${yandexLinked ? `ID ${esc(me.yandex?.id || '')} · ${esc(t('connected'))}` : esc(t('not_connected'))}
              </div>
            </div>
          </div>
          <div style="display:flex;gap:8px;align-items:center;">
            ${
              yandexLinked
                ? `<span class="status-chip linked">✓ ${esc(t('connected'))}</span>
                   <button type="button" class="btn btn-sm" id="btn-ya-unlink">${esc(t('disconnect'))}</button>`
                : `<button type="button" class="btn btn-primary btn-sm" id="btn-ya-link">${esc(t('connect'))}</button>`
            }
          </div>
        </div>

        <!-- Telegram -->
        <div class="social-row">
          <div class="social-left">
            <span class="social-ico" style="color:#2aabee;">✈</span>
            <div>
              <strong>Telegram</strong>
              <div style="font-size:12.5px;color:var(--muted);">
                ${
                  tgLinked
                    ? `@${esc(me.telegram?.username || 'telegram')}${me.telegram?.linked_at ? ` · ${new Date(me.telegram.linked_at).toLocaleDateString()}` : ''}`
                    : esc(t('not_connected'))
                }
              </div>
            </div>
          </div>
          <div style="display:flex;gap:8px;align-items:center;">
            ${
              tgLinked
                ? `<span class="status-chip linked">✓ ${esc(t('connected'))}</span>
                   <button type="button" class="btn btn-sm" id="btn-tg-unlink">${esc(t('disconnect'))}</button>`
                : `<button type="button" class="btn btn-primary btn-sm" id="btn-tg-link">${esc(t('connect'))}</button>`
            }
          </div>
        </div>
      </div>

      ${renderSessionsBlock(sessions)}
    `
  );

  document.getElementById('btn-ya-link')?.addEventListener('click', async () => {
    try {
      const data = await apiFetch('/api/v1/users/me/yandex/link', { method: 'POST' });
      if (data?.authorize_url) window.location.href = data.authorize_url;
    } catch (err) {
      toast(err.message, true);
    }
  });
  document.getElementById('btn-ya-unlink')?.addEventListener('click', async () => {
    try {
      await apiFetch('/api/v1/users/me/yandex/link', { method: 'DELETE' });
      renderSecurity();
    } catch (err) {
      toast(err.message, true);
    }
  });

  document.getElementById('btn-tg-link')?.addEventListener('click', async () => {
    try {
      const data = await apiFetch('/api/v1/users/me/telegram/link', { method: 'POST' });
      if (data?.authorize_url) window.location.href = data.authorize_url;
      else if (data?.deep_link) window.open(data.deep_link, '_blank', 'noopener');
    } catch (err) {
      toast(err.message, true);
    }
  });
  document.getElementById('btn-tg-unlink')?.addEventListener('click', async () => {
    try {
      await apiFetch('/api/v1/users/me/telegram/link', { method: 'DELETE' });
      renderSecurity();
    } catch (err) {
      toast(err.message, true);
    }
  });

  bindSessionsHandlers(renderSecurity);
}

async function renderPublicUser(username) {
  const profile = await apiFetch(`/api/v1/users/${encodeURIComponent(username)}`);
  let listHtml = `<p style="color:var(--muted)">Список скрыт настройками приватности.</p>`;
  try {
    const list = await apiFetch(`/api/v1/users/${encodeURIComponent(username)}/anime?limit=30`);
    listHtml = `<div class="poster-grid">${(list.items || []).map(renderAnimeCard).join('') || `<p style="color:var(--muted)">${esc(t('empty_list'))}</p>`}</div>`;
  } catch {
    // private list
  }

  $root.innerHTML = `
    <div class="container">
      <div class="panel" style="display:flex;align-items:center;gap:18px;margin-bottom:24px;">
        ${
          profile.avatar_url
            ? `<img src="${esc(profile.avatar_url)}" style="width:72px;height:72px;border-radius:50%;object-fit:cover;" />`
            : `<div class="avatar-sm" style="width:72px;height:72px;font-size:28px;">${esc((profile.display_name || 'U').slice(0, 1).toUpperCase())}</div>`
        }
        <div>
          <h1 style="margin:0;">${esc(profile.display_name || profile.username)}</h1>
          <div style="color:var(--muted);">@${esc(profile.username)}</div>
          ${profile.bio ? `<p style="margin:6px 0 0;">${esc(profile.bio)}</p>` : ''}
        </div>
      </div>
      ${listHtml}
    </div>
  `;

  trackContentView('profile_view', {
    entityType: 'user',
    entityId: profile.username,
    entityLabel: profile.display_name || profile.username,
  });
}

// =============================================================================
// TEAM & VOICE ACTOR PROFILE (/team & /team?<username>)
// =============================================================================
const SOCIAL_LABELS = {
  telegram: 'Telegram',
  youtube: 'YouTube',
  instagram: 'Instagram',
  vk: 'VK',
  tiktok: 'TikTok',
  website: 'Сайт',
};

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

function renderTeamRoute() {
  const sp = new URLSearchParams(window.location.search);
  const params = Object.fromEntries(sp.entries());
  const keys = Object.keys(params);
  const username = params.u || params.username || (keys.length > 0 ? keys[0] : '');
  if (username) {
    return renderTeamMemberProfile(username);
  }
  return renderTeamDirectory();
}

async function renderTeamDirectory() {
  const members = await apiFetch('/api/team');
  const list = Array.isArray(members) ? members : [];

  $root.innerHTML = `
    <div class="container">
      <div class="team-hero">
        <div class="dub-eyebrow"><span>✦ ${esc(BRAND_NAME)}</span></div>
        <h1 style="margin:0 0 8px;font-size:clamp(28px,5vw,38px);">Команда озвучки</h1>
        <p style="margin:0;color:var(--muted);max-width:560px;">Голоса, которые оживляют любимых персонажей. Нажмите на участника, чтобы открыть его профиль и библиотеку озвучек.</p>
      </div>

      ${
        list.length > 0
          ? `<div class="team-grid">
               ${list
                 .map(
                   (m) => `
                 <a class="team-card" href="/team?${encodeURIComponent(m.username)}" data-link>
                   <div class="team-card-top">
                     ${
                       m.avatar_url
                         ? `<img class="team-avatar" src="${esc(m.avatar_url)}" alt="${esc(m.display_name)}" loading="lazy" />`
                         : `<div class="team-avatar team-avatar-fb">${esc((m.display_name || m.username || '?').slice(0, 1).toUpperCase())}</div>`
                     }
                     <div class="team-card-ident">
                       <div class="team-card-name">${esc(m.display_name)}</div>
                       <div class="team-card-handle">@${esc(m.username)}</div>
                       <div class="team-roles-wrap">
                         ${getMemberRoles(m).map((r) => `<span class="team-role-chip">${esc(r)}</span>`).join('')}
                       </div>
                     </div>
                   </div>
                   ${m.bio ? `<p class="team-card-bio">${esc(m.bio)}</p>` : ''}
                   <div class="team-card-foot">
                     <span>Серий: <strong>${m.episode_count ?? 0}</strong></span>
                     <span>Проектов: <strong>${m.anime_count ?? 0}</strong></span>
                     <span class="team-card-link">Профиль →</span>
                   </div>
                 </a>`
                 )
                 .join('')}
             </div>`
          : `<div class="panel" style="text-align:center;padding:48px;color:var(--muted);">Участники команды пока не добавлены.</div>`
      }
    </div>
  `;
}

async function renderTeamMemberProfile(username) {
  const member = await apiFetch(`/api/team/${encodeURIComponent(username)}`);
  const canEdit = Boolean(
    member.can_edit ||
      (state.user && (state.user.role === 'admin' || (member.user_id && state.user.id === member.user_id)))
  );
  const socials = member.socials && typeof member.socials === 'object' ? Object.entries(member.socials).filter(([, v]) => Boolean(v)) : [];
  const projects = Array.isArray(member.projects) ? member.projects : [];
  const credits = Array.isArray(member.credits) ? member.credits : [];

  $root.innerHTML = `
    <div class="container">
      <div class="breadcrumb">
        <a href="/team" data-link>← Команда озвучки</a>
        <span>›</span>
        <span>${esc(member.display_name)}</span>
      </div>

      <section class="actor-header panel">
        <div class="actor-header-main">
          ${
            member.avatar_url
              ? `<img class="actor-avatar-lg" src="${esc(member.avatar_url)}" alt="${esc(member.display_name)}" />`
              : `<div class="actor-avatar-lg team-avatar-fb">${esc((member.display_name || member.username || '?').slice(0, 1).toUpperCase())}</div>`
          }
          <div class="actor-info">
            <div class="actor-top-row">
              <div>
                <div class="actor-roles-row">
                  ${getMemberRoles(member).map((r) => `<span class="actor-role-pill">${esc(r)}</span>`).join('')}
                </div>
                <h1 class="actor-name">${esc(member.display_name)}</h1>
                <div class="actor-handle">@${esc(member.username)}</div>
              </div>
              <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
                ${
                  member.linked_user_username
                    ? `<a class="btn btn-sm" href="/u/${encodeURIComponent(member.linked_user_username)}" data-link>👤 Профиль</a>`
                    : ''
                }
                ${
                  canEdit
                    ? `<button type="button" class="btn btn-primary btn-sm" id="btn-edit-team-profile">✎ Редактировать профиль</button>`
                    : ''
                }
              </div>
            </div>

            ${member.bio ? `<p class="actor-bio">${esc(member.bio)}</p>` : ''}

            <div class="actor-stats">
              <div class="actor-stat"><strong>${member.anime_count ?? projects.length}</strong><span>Проектов</span></div>
              <div class="actor-stat"><strong>${member.episode_count ?? credits.length}</strong><span>Серий озвучено</span></div>
              <div class="actor-stat"><strong>${credits.length}</strong><span>Ролей</span></div>
            </div>

            ${
              socials.length > 0
                ? `<div class="actor-socials">
                     ${socials
                       .map(
                         ([k, url]) =>
                           `<a class="pill" href="${esc(url)}" target="_blank" rel="noopener">${esc(SOCIAL_LABELS[k] || k)} ↗</a>`
                       )
                       .join('')}
                   </div>`
                : ''
            }
          </div>
        </div>
      </section>

      <section class="actor-library">
        <div class="section-head">
          <h2 style="font-size:22px;margin:0;">Библиотека озвучек</h2>
          <span style="color:var(--muted);font-size:13px;">${projects.length} проектов · ${credits.length} ролей</span>
        </div>

        ${
          projects.length > 0
            ? `<div class="actor-projects">
                 ${projects
                   .map(
                     (p) => `
                   <div class="actor-project-card">
                     <a class="actor-project-poster" href="/anime/${esc(p.anime_slug)}" data-link>
                       ${p.poster_url ? `<img src="${esc(p.poster_url)}" alt="${esc(p.anime_title)}" loading="lazy" />` : `<div class="poster-fallback">${esc(p.anime_title.slice(0, 2))}</div>`}
                     </a>
                     <div class="actor-project-body">
                       <a class="actor-project-title" href="/anime/${esc(p.anime_slug)}" data-link>${esc(p.anime_title)}</a>
                       <div class="actor-project-chars">Персонажи: <strong>${esc((p.characters || []).join(', '))}</strong></div>
                       <div class="actor-ep-list">
                         ${(p.episodes || [])
                           .map(
                             (ep) => `
                           <a class="actor-ep-chip" href="/watch/${esc(ep.episode_id)}" data-link>
                             <span class="actor-ep-num">S${ep.season_number}E${esc(ep.display_number || ep.episode_number)}</span>
                             <span class="actor-ep-char">${esc(ep.character_name)}</span>
                             ${ep.episode_title ? `<span class="actor-ep-title">· ${esc(ep.episode_title)}</span>` : ''}
                           </a>`
                           )
                           .join('')}
                       </div>
                     </div>
                   </div>`
                   )
                   .join('')}
               </div>`
            : `<div class="panel" style="text-align:center;padding:36px;color:var(--muted);">Пока нет привязанных серий в библиотеке озвучек.</div>`
        }
      </section>
    </div>
  `;

  if (canEdit) {
    document.getElementById('btn-edit-team-profile')?.addEventListener('click', () => openTeamProfileEditModal(member));
  }

  trackContentView('actor_view', {
    entityType: 'actor',
    entityId: member.username,
    entityLabel: member.display_name,
  });
  trackContentView('profile_view', {
    entityType: 'actor',
    entityId: member.username,
    entityLabel: member.display_name,
  });
}

function openTeamProfileEditModal(member) {
  const socials = member.socials && typeof member.socials === 'object' ? member.socials : {};
  const currentRoles = getMemberRoles(member);
  const currentLower = new Set(currentRoles.map((r) => r.toLowerCase()));
  const presetLower = new Set(TEAM_ROLE_PRESETS.map((r) => r.toLowerCase()));
  const customRoles = currentRoles.filter((r) => !presetLower.has(r.toLowerCase()));

  openModal(`
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:14px;">
      <h2 style="margin:0;font-size:20px;">Редактировать профиль</h2>
      <button type="button" class="icon-btn" id="team-edit-close" aria-label="Закрыть">✕</button>
    </div>

    <div class="team-avatar-upload-row">
      <img id="team-edit-avatar-preview" class="actor-avatar-md" src="${esc(member.avatar_url || '/shared/logo.jpg')}" alt="" />
      <div style="flex:1;min-width:0;">
        <label class="btn btn-sm" style="cursor:pointer;">
          Загрузить аватарку
          <input type="file" id="team-edit-avatar-input" accept="image/png,image/jpeg,image/webp" style="display:none;" />
        </label>
        <div style="font-size:12px;color:var(--muted);margin-top:6px;">PNG, JPEG или WebP, до 10 МБ</div>
      </div>
    </div>

    <form id="team-edit-form" style="display:flex;flex-direction:column;gap:12px;margin-top:14px;">
      <div class="field">
        <label>Имя / никнейм *</label>
        <input class="input" name="display_name" value="${esc(member.display_name || '')}" maxlength="120" required />
      </div>
      <div class="field">
        <label>Роли в команде (можно выбрать несколько)</label>
        <div class="role-picker-grid">
          ${TEAM_ROLE_PRESETS.map(
            (r) => `
            <label class="role-check-pill">
              <input type="checkbox" name="roles" value="${esc(r)}" ${currentLower.has(r.toLowerCase()) ? 'checked' : ''} />
              <span>${esc(r)}</span>
            </label>`
          ).join('')}
        </div>
        <input class="input" name="custom_roles" value="${esc(customRoles.join(', '))}" placeholder="Свои роли через запятую (опционально)" style="margin-top:8px;" />
      </div>
      <div class="field">
        <label>Биография</label>
        <textarea class="textarea" name="bio" rows="4" maxlength="4000" placeholder="Расскажите о себе и любимых ролях...">${esc(member.bio || '')}</textarea>
      </div>
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:10px;">
        <div class="field"><label>Telegram URL</label><input class="input" name="soc_telegram" type="url" value="${esc(socials.telegram || '')}" placeholder="https://t.me/..." /></div>
        <div class="field"><label>YouTube URL</label><input class="input" name="soc_youtube" type="url" value="${esc(socials.youtube || '')}" placeholder="https://youtube.com/..." /></div>
        <div class="field"><label>Instagram URL</label><input class="input" name="soc_instagram" type="url" value="${esc(socials.instagram || '')}" placeholder="https://instagram.com/..." /></div>
        <div class="field"><label>VK URL</label><input class="input" name="soc_vk" type="url" value="${esc(socials.vk || '')}" placeholder="https://vk.com/..." /></div>
      </div>
      <div style="display:flex;gap:10px;justify-content:flex-end;margin-top:6px;">
        <button type="button" class="btn btn-sm" id="team-edit-cancel">Отмена</button>
        <button type="submit" class="btn btn-primary btn-sm" id="team-edit-save">Сохранить</button>
      </div>
    </form>
  `);

  document.getElementById('team-edit-close')?.addEventListener('click', closeModal);
  document.getElementById('team-edit-cancel')?.addEventListener('click', closeModal);

  document.getElementById('team-edit-avatar-input')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) {
      toast('Допустимы только PNG, JPEG или WebP', true);
      return;
    }
    if (file.size > 10 * 1024 * 1024) {
      toast('Файл слишком большой (макс. 10 МБ)', true);
      return;
    }
    const fd = new FormData();
    fd.append('file', file);
    try {
      const res = await apiFetch(`/api/team/${encodeURIComponent(member.username)}/avatar`, {
        method: 'POST',
        formData: fd,
      });
      if (res?.avatar_url) {
        member.avatar_url = res.avatar_url;
        const img = document.getElementById('team-edit-avatar-preview');
        if (img) img.src = res.avatar_url;
      }
      toast('Аватарка обновлена');
    } catch (err) {
      toast(err.message || 'Ошибка загрузки аватарки', true);
    }
  });

  document.getElementById('team-edit-form')?.addEventListener('submit', async (e) => {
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
    const btn = document.getElementById('team-edit-save');
    if (btn) btn.disabled = true;
    try {
      const nextSocials = {};
      for (const k of ['telegram', 'youtube', 'instagram', 'vk']) {
        const val = String(fd.get(`soc_${k}`) || '').trim();
        if (val) nextSocials[k] = val;
      }
      await apiFetch(`/api/team/${encodeURIComponent(member.username)}`, {
        method: 'PATCH',
        body: {
          display_name: String(fd.get('display_name') || '').trim(),
          roles: allRoles,
          bio: String(fd.get('bio') || '').trim(),
          socials: nextSocials,
        },
      });
      closeModal();
      toast('Профиль обновлён');
      await renderTeamMemberProfile(member.username);
    } catch (err) {
      toast(err.message || 'Не удалось сохранить профиль', true);
      if (btn) btn.disabled = false;
    }
  });
}

// =============================================================================
// ROUTER & BOOTSTRAP
// =============================================================================
async function renderRoute() {
  if (typeof state.cleanupView === 'function') {
    state.cleanupView();
    state.cleanupView = null;
  }
  renderHeader();
  const path = window.location.pathname;
  trackPageView({ path: `${path}${window.location.search}`, title: document.title });
  try {
    if (path === '/' || path === '') await renderHome();
    else if (path === '/catalog') await renderCatalog();
    else if (path === '/team' || path === '/team/') await renderTeamRoute();
    else if (path.startsWith('/anime/')) await renderAnimeDetail(decodeURIComponent(path.slice('/anime/'.length)));
    else if (path.startsWith('/watch/')) await renderWatch(decodeURIComponent(path.slice('/watch/'.length)));
    else if (path === '/my-list') await renderMyList();
    else if (path === '/history') await renderHistory();
    else if (path === '/notifications') await renderNotifications();
    else if (path === '/profile') await renderProfile();
    else if (path === '/settings') await renderSettings();
    else if (path === '/accounts') await renderSecurity();
    else if (path.startsWith('/u/')) await renderPublicUser(decodeURIComponent(path.slice('/u/'.length)));
    else $root.innerHTML = `<div class="container"><h1>404</h1><a class="btn btn-primary" href="/" data-link>${esc(t('nav_home'))}</a></div>`;
  } catch (err) {
    $root.innerHTML = `<div class="container"><div class="panel"><h2>Ошибка</h2><p style="color:var(--muted)">${esc(err.message)}</p><a class="btn btn-primary btn-sm" href="/" data-link>${esc(t('nav_home'))}</a></div></div>`;
  }
}

async function loadUserExtras() {
  if (!state.user) return;
  try {
    const [settings, notif] = await Promise.all([
      apiFetch('/api/v1/users/me/settings'),
      apiFetch('/api/v1/users/me/notifications?unread=true&limit=1'),
    ]);
    state.settings = settings;
    state.unreadCount = notif?.total || 0;
    if (settings?.theme) applyTheme(settings.theme);
  } catch {
    // ignore
  }
}

async function boot() {
  applyTheme(state.theme);
  initNewYearSeason();
  document.documentElement.lang = getLang();
  const bootTxt = document.getElementById('boot-loader-text');
  if (bootTxt) bootTxt.textContent = t('loading');

  document.addEventListener('click', (e) => {
    if (!e.target.closest('#user-menu-wrap')) {
      document.getElementById('user-dropdown')?.classList.remove('open');
    }
    const link = e.target.closest('a[data-link]');
    if (!link || e.metaKey || e.ctrlKey || e.shiftKey) return;
    e.preventDefault();
    document.getElementById('user-dropdown')?.classList.remove('open');
    navigate(link.getAttribute('href'));
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === '/' && document.activeElement?.tagName !== 'INPUT' && document.activeElement?.tagName !== 'TEXTAREA') {
      e.preventDefault();
      document.getElementById('global-search-input')?.focus();
    }
  });

  window.addEventListener('popstate', renderRoute);

  const [cfg, genres, tags, session] = await Promise.all([
    apiFetch('/api/v1/admin/client-config').catch(() => ({})),
    apiFetch('/api/v1/genres').catch(() => []),
    apiFetch('/api/v1/tags').catch(() => []),
    refreshSession().catch(() => null),
  ]);

  state.clientConfig = cfg || {};
  state.genres = genres || [];
  state.tags = tags || [];
  if (session?.user) {
    state.user = session.user;
    await loadUserExtras();
  }

  renderHeader();
  renderFooter();
  initAnalyticsSdk().catch(() => {});
  await renderRoute();
  $loader?.classList.add('hidden');

  if (!state.user && !localStorage.getItem(FIRST_VISIT_PROMPT_KEY)) {
    openAuthModal({ isFirstVisit: true });
  }
}

boot();
