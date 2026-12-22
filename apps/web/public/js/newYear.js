// =============================================================================
// MASTOZON NEW YEAR SEASONAL THEME (December 1 – January 10, automatic)
// =============================================================================
const SNOW_PREF_KEY = 'mastozon_ny_snow';

export function isNewYearSeason(now = new Date()) {
  try {
    const sp = new URLSearchParams(window.location.search);
    if (sp.get('newyear') === '1') return true;
    if (sp.get('newyear') === '0') return false;
  } catch {
    // ignore in non-browser contexts
  }
  const month = now.getMonth(); // 0 = Jan, 11 = Dec
  const day = now.getDate();
  return (month === 11 && day >= 1) || (month === 0 && day <= 10);
}

export function getNewYearNumber(now = new Date()) {
  return now.getMonth() === 11 ? now.getFullYear() + 1 : now.getFullYear();
}

export function isSnowEnabled() {
  try {
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return false;
    return localStorage.getItem(SNOW_PREF_KEY) !== '0';
  } catch {
    return true;
  }
}

export function toggleSnow() {
  const next = !isSnowEnabled();
  try {
    localStorage.setItem(SNOW_PREF_KEY, next ? '1' : '0');
  } catch {
    // ignore
  }
  if (next) startSnowfall();
  else stopSnowfall();
  return next;
}

export const SANTA_HAT_SVG = `
<svg class="ny-santa-hat" viewBox="0 0 64 52" aria-hidden="true">
  <path d="M12 36 C16 14, 34 6, 52 16 C45 20, 42 26, 44 35 Z" fill="#d92638"/>
  <path d="M16 33 C20 18, 33 11, 46 17" fill="none" stroke="#ff6b7a" stroke-width="2.5" stroke-linecap="round" opacity="0.55"/>
  <rect x="8" y="33" width="39" height="10" rx="5" fill="#f8fafc"/>
  <circle cx="54" cy="18" r="6.5" fill="#f8fafc"/>
</svg>`;

export function renderGarlandHtml(variant = 'header') {
  const showIcicles = variant === 'header';
  const count = 16;
  const segments = [];
  const bulbColors = ['#ffd166', '#ff4d6d', '#7dd3fc', '#fde68a', '#fb7185'];

  for (let i = 0; i < count; i += 1) {
    const x0 = i * 100;
    const mid = x0 + 50;
    const x1 = x0 + 100;
    const c1 = bulbColors[i % bulbColors.length];
    const c2 = bulbColors[(i + 2) % bulbColors.length];
    const delay1 = ((i * 0.37) % 2.4).toFixed(2);
    const delay2 = (((i + 3) * 0.43) % 2.4).toFixed(2);

    segments.push(`
      <g class="ny-garland-seg">
        <path d="M${x0} 4 Q${mid} 22 ${x1} 4" fill="none" stroke="#1b4332" stroke-width="11" stroke-linecap="round"/>
        <path d="M${x0} 4 Q${mid} 21 ${x1} 4" fill="none" stroke="#2d6a4f" stroke-width="6.5" stroke-linecap="round" stroke-dasharray="6 4"/>
        <path d="M${x0 + 8} 8 Q${mid} 24 ${x1 - 8} 8" fill="none" stroke="#40916c" stroke-width="2.5" stroke-linecap="round" stroke-dasharray="3 5" opacity="0.75"/>
        <circle cx="${x0 + 26}" cy="13" r="3.4" fill="${c1}" class="ny-bulb" style="animation-delay:${delay1}s"/>
        <circle cx="${x0 + 50}" cy="16" r="3.8" fill="${c2}" class="ny-bulb" style="animation-delay:${delay2}s"/>
        <circle cx="${x0 + 74}" cy="13" r="3.2" fill="${c1}" class="ny-bulb" style="animation-delay:${delay1}s"/>
        ${
          i % 2 === 0
            ? `<ellipse cx="${mid}" cy="11" rx="4.2" ry="6" fill="#7f4f24" opacity="0.88" transform="rotate(-12 ${mid} 11)"/>`
            : `<g fill="#e63946"><circle cx="${mid - 3}" cy="11" r="2.2"/><circle cx="${mid + 2}" cy="12" r="2.2"/><circle cx="${mid}" cy="8" r="2.2"/></g>`
        }
        ${
          showIcicles && i % 2 === 1
            ? `<polygon points="${x0 + 18},12 ${x0 + 24},12 ${x0 + 21},${26 + (i % 3) * 5}" fill="rgba(224,242,254,0.72)"/>
               <polygon points="${x0 + 66},12 ${x0 + 70},12 ${x0 + 68},${22 + (i % 2) * 6}" fill="rgba(224,242,254,0.58)"/>`
            : ''
        }
      </g>
    `);
  }

  return `
    <div class="ny-garland ny-garland-${variant}" aria-hidden="true">
      <svg viewBox="0 0 ${count * 100} 38" preserveAspectRatio="none" width="100%" height="38">
        <defs>
          <filter id="ny-glow-${variant}" x="-30%" y="-30%" width="160%" height="160%">
            <feGaussianBlur stdDeviation="2.2" result="blur"/>
            <feMerge><feMergeNode in="blur"/><feMergeNode in="SourceGraphic"/></feMerge>
          </filter>
        </defs>
        <g filter="url(#ny-glow-${variant})">${segments.join('')}</g>
      </svg>
    </div>
  `;
}

// Lightweight canvas snowfall (pauses when tab hidden, zero layout thrash)
let snowRaf = null;
let snowCanvas = null;

export function stopSnowfall() {
  if (snowRaf) {
    cancelAnimationFrame(snowRaf);
    snowRaf = null;
  }
  if (snowCanvas) {
    snowCanvas.remove();
    snowCanvas = null;
  }
}

export function startSnowfall() {
  if (!isNewYearSeason() || !isSnowEnabled()) return;
  if (snowCanvas) return;

  const canvas = document.createElement('canvas');
  canvas.id = 'ny-snow-canvas';
  canvas.className = 'ny-snow-canvas';
  canvas.setAttribute('aria-hidden', 'true');
  document.body.appendChild(canvas);
  snowCanvas = canvas;

  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  let w = 0;
  let h = 0;
  const resize = () => {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    w = window.innerWidth;
    h = window.innerHeight;
    canvas.width = Math.floor(w * dpr);
    canvas.height = Math.floor(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  };
  resize();
  window.addEventListener('resize', resize, { passive: true });

  const count = w < 640 ? 28 : 48;
  const flakes = Array.from({ length: count }, () => ({
    x: Math.random() * w,
    y: Math.random() * h,
    r: 1.1 + Math.random() * 2.4,
    vy: 0.35 + Math.random() * 0.75,
    vx: (Math.random() - 0.5) * 0.35,
    phase: Math.random() * Math.PI * 2,
    alpha: 0.25 + Math.random() * 0.55,
  }));

  const step = () => {
    if (!snowCanvas) return;
    if (document.visibilityState === 'visible') {
      ctx.clearRect(0, 0, w, h);
      for (const f of flakes) {
        f.phase += 0.012;
        f.y += f.vy;
        f.x += f.vx + Math.sin(f.phase) * 0.28;
        if (f.y > h + 6) {
          f.y = -6;
          f.x = Math.random() * w;
        }
        if (f.x < -8) f.x = w + 8;
        if (f.x > w + 8) f.x = -8;

        ctx.beginPath();
        ctx.arc(f.x, f.y, f.r, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(240, 248, 255, ${f.alpha})`;
        ctx.fill();
      }
    }
    snowRaf = requestAnimationFrame(step);
  };
  snowRaf = requestAnimationFrame(step);
}

export function initNewYearSeason() {
  const active = isNewYearSeason();
  if (active) {
    document.documentElement.dataset.season = 'newyear';
    startSnowfall();
  } else {
    delete document.documentElement.dataset.season;
    stopSnowfall();
  }
  return active;
}
