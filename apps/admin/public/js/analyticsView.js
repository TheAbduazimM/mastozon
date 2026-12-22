import { api, esc } from './api.js';

const PRESETS = [
  ['today', 'Сегодня'],
  ['yesterday', 'Вчера'],
  ['7d', '7 дней'],
  ['28d', '28 дней'],
  ['90d', '90 дней'],
  ['this_month', 'Этот месяц'],
  ['last_month', 'Прошлый месяц'],
  ['custom', 'Произвольный'],
];

const SOURCE_LABELS = {
  direct: 'Прямые переходы',
  telegram: 'Telegram',
  youtube: 'YouTube',
  google: 'Google',
  search: 'Другие поисковики',
  shortlink: 'Короткие ссылки (l.mastozon.by)',
  social: 'Соцсети',
  referral: 'Внешние сайты',
};

const anState = {
  tab: 'overview',
  preset: '7d',
  from: '',
  to: '',
  sortState: {},
};

function fmtDur(sec) {
  const s = Math.max(0, Math.round(Number(sec || 0)));
  if (s < 60) return `${s} с`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  if (m < 60) return `${m} м ${rem} с`;
  const h = Math.floor(m / 60);
  return `${h} ч ${m % 60} м`;
}

function fmtDateTime(iso) {
  if (!iso) return '—';
  try {
    return new Date(iso).toLocaleString('ru-RU', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return String(iso);
  }
}

function buildRangeQuery(nocache = false) {
  const qs = new URLSearchParams({ preset: anState.preset });
  if (anState.preset === 'custom' && anState.from && anState.to) {
    qs.set('from', anState.from);
    qs.set('to', anState.to);
  }
  if (nocache) qs.set('nocache', '1');
  return qs.toString();
}

// =============================================================================
// LIGHTWEIGHT RESPONSIVE SVG CHARTS (ZERO EXTERNAL DEPENDENCIES)
// =============================================================================
function renderLineChartSvg(series, keys) {
  if (!Array.isArray(series) || series.length === 0) {
    return `<div style="padding:32px;text-align:center;color:var(--admin-muted);">Нет данных за выбранный период</div>`;
  }
  const W = 760;
  const H = 220;
  const padL = 42;
  const padR = 16;
  const padT = 16;
  const padB = 30;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  let maxVal = 1;
  for (const row of series) {
    for (const k of keys) {
      maxVal = Math.max(maxVal, Number(row[k.field] || 0));
    }
  }
  const niceMax = Math.ceil(maxVal * 1.15);
  const stepX = series.length > 1 ? plotW / (series.length - 1) : 0;

  const gridLines = [0, 0.25, 0.5, 0.75, 1]
    .map((f) => {
      const y = padT + plotH * (1 - f);
      const val = Math.round(niceMax * f);
      return `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="rgba(255,255,255,0.07)" stroke-width="1" />
              <text x="${padL - 8}" y="${y + 4}" text-anchor="end" fill="var(--admin-muted)" font-size="10">${val}</text>`;
    })
    .join('');

  const paths = keys
    .map((k) => {
      const pts = series.map((row, idx) => {
        const x = padL + (series.length === 1 ? plotW / 2 : idx * stepX);
        const y = padT + plotH * (1 - Number(row[k.field] || 0) / niceMax);
        return { x, y, val: Number(row[k.field] || 0), date: row.date };
      });
      const d = pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
      const areaD = `${d} L${pts[pts.length - 1].x.toFixed(1)},${(padT + plotH).toFixed(1)} L${pts[0].x.toFixed(1)},${(padT + plotH).toFixed(1)} Z`;
      const circles =
        pts.length <= 35
          ? pts
              .map(
                (p) =>
                  `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="3.5" fill="${k.color}"><title>${esc(p.date)} · ${esc(k.label)}: ${p.val}</title></circle>`
              )
              .join('')
          : '';
      return `
        <path d="${areaD}" fill="${k.color}" fill-opacity="0.10" />
        <path d="${d}" fill="none" stroke="${k.color}" stroke-width="2.4" stroke-linejoin="round" stroke-linecap="round" />
        ${circles}
      `;
    })
    .join('');

  const labelStep = Math.max(1, Math.ceil(series.length / 8));
  const xLabels = series
    .map((row, idx) => {
      if (idx % labelStep !== 0 && idx !== series.length - 1) return '';
      const x = padL + (series.length === 1 ? plotW / 2 : idx * stepX);
      return `<text x="${x.toFixed(1)}" y="${H - 8}" text-anchor="middle" fill="var(--admin-muted)" font-size="10">${esc(row.date.slice(5))}</text>`;
    })
    .join('');

  return `
    <div class="an-legend">
      ${keys.map((k) => `<span><i style="background:${k.color};"></i>${esc(k.label)}</span>`).join('')}
    </div>
    <svg viewBox="0 0 ${W} ${H}" class="an-svg-chart" role="img" aria-label="Analytics trend chart">
      ${gridLines}
      ${paths}
      ${xLabels}
    </svg>
  `;
}

function renderBarChartSvg(series, field, label, color) {
  if (!Array.isArray(series) || series.length === 0) {
    return `<div style="padding:32px;text-align:center;color:var(--admin-muted);">Нет данных</div>`;
  }
  const W = 760;
  const H = 200;
  const padL = 42;
  const padR = 14;
  const padT = 14;
  const padB = 30;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const maxVal = Math.max(1, ...series.map((r) => Number(r[field] || 0)));
  const niceMax = Math.ceil(maxVal * 1.15);
  const slotW = plotW / series.length;
  const barW = Math.max(4, Math.min(28, slotW * 0.65));

  const gridLines = [0, 0.5, 1]
    .map((f) => {
      const y = padT + plotH * (1 - f);
      return `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="rgba(255,255,255,0.07)" />
              <text x="${padL - 8}" y="${y + 4}" text-anchor="end" fill="var(--admin-muted)" font-size="10">${Math.round(niceMax * f)}</text>`;
    })
    .join('');

  const bars = series
    .map((row, idx) => {
      const val = Number(row[field] || 0);
      const h = (val / niceMax) * plotH;
      const x = padL + idx * slotW + (slotW - barW) / 2;
      const y = padT + plotH - h;
      return `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(1, h).toFixed(1)}" rx="3" fill="${color}"><title>${esc(row.date)} · ${esc(label)}: ${val}</title></rect>`;
    })
    .join('');

  const labelStep = Math.max(1, Math.ceil(series.length / 8));
  const xLabels = series
    .map((row, idx) => {
      if (idx % labelStep !== 0 && idx !== series.length - 1) return '';
      const x = padL + idx * slotW + slotW / 2;
      return `<text x="${x.toFixed(1)}" y="${H - 8}" text-anchor="middle" fill="var(--admin-muted)" font-size="10">${esc(row.date.slice(5))}</text>`;
    })
    .join('');

  return `
    <svg viewBox="0 0 ${W} ${H}" class="an-svg-chart" role="img" aria-label="${esc(label)}">
      ${gridLines}
      ${bars}
      ${xLabels}
    </svg>
  `;
}

function renderHorizontalBars(items, { labelKey = 'label', valueKey = 'sessions', subKey = null, labelMap = null } = {}) {
  if (!Array.isArray(items) || items.length === 0) {
    return `<div style="color:var(--admin-muted);font-size:13px;padding:8px 0;">Нет данных за период</div>`;
  }
  const total = items.reduce((acc, r) => acc + Number(r[valueKey] || 0), 0) || 1;
  return `
    <div class="an-hbar-list">
      ${items
        .map((r) => {
          const val = Number(r[valueKey] || 0);
          const pct = Math.round((val / total) * 100);
          const rawLabel = r[labelKey] || '—';
          const lbl = labelMap?.[rawLabel] || rawLabel;
          return `
            <div class="an-hbar-item">
              <div class="an-hbar-head">
                <span>${esc(lbl)}</span>
                <strong>${val}${subKey ? ` <small style="color:var(--admin-muted);font-weight:500;">(уник: ${r[subKey] || 0})</small>` : ''} · ${pct}%</strong>
              </div>
              <div class="progress-bar"><div style="width:${pct}%"></div></div>
            </div>`;
        })
        .join('')}
    </div>
  `;
}

function renderSortableTable(tableId, columns, rows, emptyText = 'Нет данных за выбранный период') {
  if (!Array.isArray(rows) || rows.length === 0) {
    return `<div style="color:var(--admin-muted);font-size:13px;padding:12px 0;">${esc(emptyText)}</div>`;
  }
  const st = anState.sortState[tableId] || { key: null, dir: 'desc' };
  const sorted = [...rows];
  if (st.key) {
    sorted.sort((a, b) => {
      const av = a[st.key];
      const bv = b[st.key];
      const cmp =
        typeof av === 'number' && typeof bv === 'number'
          ? av - bv
          : String(av ?? '').localeCompare(String(bv ?? ''), 'ru');
      return st.dir === 'asc' ? cmp : -cmp;
    });
  }

  return `
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            ${columns
              .map((c) => {
                const arrow = st.key === c.key ? (st.dir === 'asc' ? ' ▲' : ' ▼') : '';
                return `<th class="an-sort-th" data-sort-table="${esc(tableId)}" data-sort-key="${esc(c.key)}">${esc(c.label)}${arrow}</th>`;
              })
              .join('')}
          </tr>
        </thead>
        <tbody>
          ${sorted
            .map(
              (r) =>
                `<tr>${columns
                  .map((c) => `<td>${c.render ? c.render(r) : esc(r[c.key] ?? '—')}</td>`)
                  .join('')}</tr>`
            )
            .join('')}
        </tbody>
      </table>
    </div>
  `;
}

// =============================================================================
// MAIN ANALYTICS SECTION (#analytics)
// =============================================================================
export async function viewAnalytics($c, { user, toast, nocache = false } = {}) {
  $c.innerHTML = `
    <div class="page-head">
      <div>
        <div class="eyebrow">MASTOZON ANALYTICS</div>
        <h1>Аналитика платформы</h1>
        <div class="page-sub">Реальная статистика посещений, аудитории, контента, видеоплеера и источников трафика</div>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
        <button class="btn btn-sm" id="an-refresh-btn">↻ Обновить</button>
        ${user?.role === 'admin' ? `<button class="btn btn-sm" id="an-aggregate-btn">⚡ Пересчитать сводку</button>` : ''}
      </div>
    </div>

    <div class="card an-filter-bar">
      <div class="an-preset-pills">
        ${PRESETS.map(
          ([k, lbl]) =>
            `<button type="button" class="pill ${anState.preset === k ? 'active' : ''}" data-an-preset="${k}">${esc(lbl)}</button>`
        ).join('')}
      </div>
      <div id="an-custom-dates" style="display:${anState.preset === 'custom' ? 'flex' : 'none'};gap:8px;align-items:center;flex-wrap:wrap;margin-top:10px;">
        <input class="input" type="date" id="an-date-from" value="${esc(anState.from)}" style="width:auto;" />
        <span style="color:var(--admin-muted);">—</span>
        <input class="input" type="date" id="an-date-to" value="${esc(anState.to)}" style="width:auto;" />
        <button type="button" class="btn btn-primary btn-sm" id="an-apply-custom">Применить</button>
      </div>
    </div>

    <div class="tabs" style="margin-top:18px;">
      ${[
        ['overview', 'Обзор'],
        ['audience', 'Аудитория'],
        ['content', 'Контент'],
        ['video', 'Видеоплеер'],
        ['sources', 'Источники и UTM'],
      ]
        .map(
          ([k, lbl]) =>
            `<button type="button" class="tab-btn ${anState.tab === k ? 'active' : ''}" data-an-tab="${k}">${esc(lbl)}</button>`
        )
        .join('')}
    </div>

    <div id="an-tab-body"><div class="card" style="color:var(--admin-muted);">Загрузка отчёта...</div></div>
  `;

  $c.querySelectorAll('[data-an-preset]').forEach((b) =>
    b.addEventListener('click', () => {
      anState.preset = b.dataset.anPreset;
      if (anState.preset === 'custom') {
        const now = new Date();
        if (!anState.to) anState.to = now.toISOString().slice(0, 10);
        if (!anState.from) anState.from = new Date(now.getTime() - 6 * 86400_000).toISOString().slice(0, 10);
      }
      viewAnalytics($c, { user, toast });
    })
  );

  document.getElementById('an-apply-custom')?.addEventListener('click', () => {
    anState.from = document.getElementById('an-date-from')?.value || '';
    anState.to = document.getElementById('an-date-to')?.value || '';
    viewAnalytics($c, { user, toast, nocache: true });
  });

  document.getElementById('an-refresh-btn')?.addEventListener('click', () => {
    viewAnalytics($c, { user, toast, nocache: true });
  });

  document.getElementById('an-aggregate-btn')?.addEventListener('click', async () => {
    try {
      await api('/api/v1/admin/analytics/aggregate', { method: 'POST' });
      toast?.('Суточная агрегация и очистка выполнены');
      viewAnalytics($c, { user, toast, nocache: true });
    } catch (err) {
      toast?.(err.message, true);
    }
  });

  $c.querySelectorAll('[data-an-tab]').forEach((b) =>
    b.addEventListener('click', () => {
      anState.tab = b.dataset.anTab;
      viewAnalytics($c, { user, toast });
    })
  );

  const $body = document.getElementById('an-tab-body');
  const q = buildRangeQuery(nocache);

  try {
    if (anState.tab === 'overview') {
      const data = await api(`/api/v1/admin/analytics/overview?${q}`);
      const k = data.kpis || {};
      $body.innerHTML = `
        <div class="kpi-grid">
          <div class="card"><div class="kpi-meta">Уникальные посетители</div><div class="kpi-val">${k.unique_visitors ?? 0}</div><div class="kpi-meta">За период ${esc(data.range.fromDate)} — ${esc(data.range.toDate)}</div></div>
          <div class="card"><div class="kpi-meta">Всего посещений (сессий)</div><div class="kpi-val">${k.total_visits ?? 0}</div><div class="kpi-meta">Ср. длительность: ${fmtDur(k.avg_session_duration_seconds)}</div></div>
          <div class="card"><div class="kpi-meta">Просмотры страниц</div><div class="kpi-val">${k.page_views ?? 0}</div><div class="kpi-meta">Ср. страниц/сессию: ${k.avg_pages_per_session ?? 0}</div></div>
          <div class="card"><div class="kpi-meta">Зарегистрированные посетители</div><div class="kpi-val">${k.registered_visitors ?? 0}</div><div class="kpi-meta">Всего аккаунтов: ${k.total_registered_users ?? 0}</div></div>
          <div class="card"><div class="kpi-meta">Новые регистрации</div><div class="kpi-val" style="color:var(--admin-accent);">${k.new_registrations ?? 0}</div><div class="kpi-meta">За выбранный период</div></div>
          <div class="card"><div class="kpi-meta">Повторные посетители</div><div class="kpi-val">${k.returning_visitors ?? 0}</div><div class="kpi-meta">Вернулись на сайт</div></div>
          <div class="card"><div class="kpi-meta">Ср. длительность сессии</div><div class="kpi-val" style="font-size:26px;">${fmtDur(k.avg_session_duration_seconds)}</div><div class="kpi-meta">По активным сессиям</div></div>
          <div class="card"><div class="kpi-meta">Ср. страниц за сессию</div><div class="kpi-val">${k.avg_pages_per_session ?? 0}</div><div class="kpi-meta">Глубина просмотра</div></div>
        </div>

        <div class="card" style="margin-bottom:18px;">
          <h3 style="margin:0 0 10px;">Посещения и уникальные посетители</h3>
          ${renderLineChartSvg(data.series || [], [
            { field: 'total_visits', label: 'Посещения (сессии)', color: '#ff9ec4' },
            { field: 'unique_visitors', label: 'Уникальные посетители', color: '#60a5fa' },
            { field: 'returning_visitors', label: 'Повторные', color: '#34d399' },
          ])}
        </div>

        <div class="grid-2">
          <div class="card">
            <h3 style="margin:0 0 10px;">Просмотры страниц по дням</h3>
            ${renderBarChartSvg(data.series || [], 'page_views', 'Просмотры', '#ff9ec4')}
          </div>
          <div class="card">
            <h3 style="margin:0 0 10px;">Новые регистрации по дням</h3>
            ${renderBarChartSvg(data.series || [], 'new_registrations', 'Регистрации', '#34d399')}
          </div>
        </div>
      `;
    } else if (anState.tab === 'audience') {
      const data = await api(`/api/v1/admin/analytics/audience?${q}`);
      const s = data.summary || {};
      $body.innerHTML = `
        <div class="kpi-grid">
          <div class="card"><div class="kpi-meta">Новые посетители</div><div class="kpi-val">${s.new_visitors ?? 0}</div></div>
          <div class="card"><div class="kpi-meta">Вернувшиеся посетители</div><div class="kpi-val">${s.returning_visitors ?? 0}</div></div>
          <div class="card"><div class="kpi-meta">Авторизованные</div><div class="kpi-val" style="color:var(--admin-accent);">${s.authenticated_visitors ?? 0}</div></div>
          <div class="card"><div class="kpi-meta">Анонимные</div><div class="kpi-val">${s.anonymous_visitors ?? 0}</div></div>
          <div class="card"><div class="kpi-meta">Доля повторных посещений</div><div class="kpi-val">${s.returning_sessions_share_percent ?? 0}%</div></div>
        </div>

        <div class="card" style="margin-bottom:18px;">
          <h3 style="margin:0 0 10px;">Динамика регистраций</h3>
          ${renderBarChartSvg(data.registrations_series || [], 'registrations', 'Регистрации', '#34d399')}
        </div>

        <div class="grid-2" style="margin-bottom:18px;">
          <div class="card"><h3 style="margin:0 0 12px;">Устройства</h3>${renderHorizontalBars(data.devices, { subKey: 'visitors' })}</div>
          <div class="card"><h3 style="margin:0 0 12px;">Браузеры</h3>${renderHorizontalBars(data.browsers, { subKey: 'visitors' })}</div>
        </div>

        <div class="grid-2">
          <div class="card"><h3 style="margin:0 0 12px;">Операционные системы</h3>${renderHorizontalBars(data.os, { subKey: 'visitors' })}</div>
          <div class="card">
            <h3 style="margin:0 0 6px;">География по странам (агрегировано)</h3>
            <div style="font-size:12px;color:var(--admin-muted);margin-bottom:12px;">Учитываются только сессии с согласием пользователя; координаты и IP не хранятся.</div>
            ${renderHorizontalBars(data.countries, { labelKey: 'country_code', valueKey: 'visitors', subKey: 'sessions' })}
          </div>
        </div>
      `;
    } else if (anState.tab === 'content') {
      const data = await api(`/api/v1/admin/analytics/content?${q}`);
      const renderTables = () => {
        $body.innerHTML = `
          <div style="display:flex;flex-direction:column;gap:18px;">
            <div class="card">
              <h3 style="margin:0 0 12px;">Самые посещаемые страницы</h3>
              ${renderSortableTable(
                'top_pages',
                [
                  { key: 'path', label: 'Страница', render: (r) => `<strong>${esc(r.path)}</strong><div style="font-size:12px;color:var(--admin-muted);">${esc(r.title || '')}</div>` },
                  { key: 'views', label: 'Просмотры' },
                  { key: 'unique_visitors', label: 'Уникальные' },
                  { key: 'avg_time_seconds', label: 'Ср. время', render: (r) => fmtDur(r.avg_time_seconds) },
                ],
                data.top_pages
              )}
            </div>

            <div class="grid-2">
              <div class="card">
                <h3 style="margin:0 0 12px;">Популярные проекты</h3>
                ${renderSortableTable(
                  'top_projects',
                  [
                    { key: 'title', label: 'Проект' },
                    { key: 'views', label: 'Просмотры' },
                    { key: 'unique_visitors', label: 'Уникальные' },
                  ],
                  data.top_projects
                )}
              </div>
              <div class="card">
                <h3 style="margin:0 0 12px;">Популярные серии</h3>
                ${renderSortableTable(
                  'top_episodes',
                  [
                    { key: 'title', label: 'Серия' },
                    { key: 'views', label: 'Просмотры' },
                    { key: 'unique_visitors', label: 'Уникальные' },
                  ],
                  data.top_episodes
                )}
              </div>
            </div>

            <div class="grid-2">
              <div class="card">
                <h3 style="margin:0 0 12px;">Популярные профили актёров</h3>
                ${renderSortableTable(
                  'top_actors',
                  [
                    { key: 'display_name', label: 'Актёр', render: (r) => `<strong>${esc(r.display_name)}</strong> <span style="color:var(--admin-muted);">@${esc(r.username)}</span>` },
                    { key: 'views', label: 'Просмотры' },
                    { key: 'unique_visitors', label: 'Уникальные' },
                  ],
                  data.top_actors
                )}
              </div>
              <div class="card">
                <h3 style="margin:0 0 12px;">Популярные трейлеры</h3>
                ${renderSortableTable(
                  'top_trailers',
                  [
                    { key: 'title', label: 'Трейлер' },
                    { key: 'views', label: 'Просмотры' },
                    { key: 'unique_visitors', label: 'Уникальные' },
                  ],
                  data.top_trailers
                )}
              </div>
            </div>
          </div>
        `;
        bindSortHandlers($body, renderTables);
      };
      renderTables();
    } else if (anState.tab === 'video') {
      const data = await api(`/api/v1/admin/analytics/video?${q}`);
      const s = data.summary || {};
      const f = data.funnel || {};
      const base = Math.max(1, f.start || 1);
      const funnelSteps = [
        ['Старт', f.start || 0],
        ['25%', f.p25 || 0],
        ['50%', f.p50 || 0],
        ['75%', f.p75 || 0],
        ['90%', f.p90 || 0],
        ['Досмотр (100%)', f.complete || 0],
      ];

      const renderVideoView = () => {
        $body.innerHTML = `
          <div class="kpi-grid">
            <div class="card"><div class="kpi-meta">Запуски видео</div><div class="kpi-val">${s.starts ?? 0}</div></div>
            <div class="card"><div class="kpi-meta">Уникальные зрители</div><div class="kpi-val">${s.unique_viewers ?? 0}</div></div>
            <div class="card"><div class="kpi-meta">Среднее время просмотра</div><div class="kpi-val" style="font-size:26px;">${fmtDur(s.avg_watch_seconds)}</div></div>
            <div class="card"><div class="kpi-meta">Средний % досмотра</div><div class="kpi-val" style="color:var(--admin-accent);">${s.avg_completion_percent ?? 0}%</div></div>
            <div class="card"><div class="kpi-meta">Завершённые просмотры</div><div class="kpi-val">${s.completes ?? 0}</div></div>
            <div class="card"><div class="kpi-meta">Повторные воспроизведения</div><div class="kpi-val">${s.replays ?? 0}</div></div>
          </div>

          <div class="card" style="margin-bottom:18px;">
            <h3 style="margin:0 0 12px;">Воронка удержания видеоплеера</h3>
            <div class="an-hbar-list">
              ${funnelSteps
                .map(([lbl, cnt]) => {
                  const pct = f.start > 0 ? Math.min(100, Math.round((cnt / base) * 100)) : 0;
                  return `
                    <div class="an-hbar-item">
                      <div class="an-hbar-head"><span>${esc(lbl)}</span><strong>${cnt} (${pct}%)</strong></div>
                      <div class="progress-bar"><div style="width:${pct}%"></div></div>
                    </div>`;
                })
                .join('')}
            </div>
          </div>

          <div class="card">
            <h3 style="margin:0 0 12px;">Статистика по видео и сериям</h3>
            ${renderSortableTable(
              'video_table',
              [
                { key: 'title', label: 'Видео / Серия' },
                { key: 'starts', label: 'Запуски' },
                { key: 'unique_viewers', label: 'Уник. зрители' },
                { key: 'completes', label: 'Досмотры' },
                { key: 'replays', label: 'Повторы' },
                { key: 'avg_watch_seconds', label: 'Ср. время', render: (r) => fmtDur(r.avg_watch_seconds) },
                { key: 'avg_completion_percent', label: 'Ср. %', render: (r) => `${r.avg_completion_percent ?? 0}%` },
              ],
              data.videos
            )}
          </div>
        `;
        bindSortHandlers($body, renderVideoView);
      };
      renderVideoView();
    } else if (anState.tab === 'sources') {
      const data = await api(`/api/v1/admin/analytics/sources?${q}`);
      const renderSourcesView = () => {
        $body.innerHTML = `
          <div style="display:flex;flex-direction:column;gap:18px;">
            <div class="grid-2">
              <div class="card">
                <h3 style="margin:0 0 12px;">Каналы трафика</h3>
                ${renderHorizontalBars(data.channels, { labelKey: 'source', valueKey: 'sessions', subKey: 'unique_visitors', labelMap: SOURCE_LABELS })}
              </div>
              <div class="card">
                <h3 style="margin:0 0 12px;">Внешние сайты (Referrers)</h3>
                ${renderSortableTable(
                  'referrers',
                  [
                    { key: 'referrer_host', label: 'Домен' },
                    { key: 'sessions', label: 'Сессии' },
                    { key: 'unique_visitors', label: 'Уникальные' },
                  ],
                  data.referrers
                )}
              </div>
            </div>

            <div class="grid-2">
              <div class="card">
                <h3 style="margin:0 0 12px;">Эффективность Telegram</h3>
                ${renderSortableTable(
                  'tg_links',
                  [
                    { key: 'label', label: 'Кампания / ссылка' },
                    { key: 'entry_path', label: 'Точка входа' },
                    { key: 'sessions', label: 'Сессии' },
                    { key: 'unique_visitors', label: 'Уникальные' },
                  ],
                  data.telegram_links
                )}
              </div>
              <div class="card">
                <h3 style="margin:0 0 12px;">Эффективность YouTube</h3>
                ${renderSortableTable(
                  'yt_links',
                  [
                    { key: 'label', label: 'Публикация / кампания' },
                    { key: 'entry_path', label: 'Точка входа' },
                    { key: 'sessions', label: 'Сессии' },
                    { key: 'unique_visitors', label: 'Уникальные' },
                  ],
                  data.youtube_links
                )}
              </div>
            </div>

            <div class="card">
              <h3 style="margin:0 0 12px;">Короткие ссылки (l.mastozon.by)</h3>
              ${renderSortableTable(
                'short_links',
                [
                  { key: 'code', label: 'Код ссылки' },
                  { key: 'target', label: 'Назначение' },
                  { key: 'utm_campaign', label: 'Кампания' },
                  { key: 'sessions', label: 'Переходы' },
                  { key: 'unique_visitors', label: 'Уникальные' },
                ],
                data.short_links
              )}
            </div>

            <div class="card">
              <h3 style="margin:0 0 12px;">UTM-кампании</h3>
              ${renderSortableTable(
                'utm_table',
                [
                  { key: 'utm_source', label: 'utm_source' },
                  { key: 'utm_medium', label: 'utm_medium' },
                  { key: 'utm_campaign', label: 'utm_campaign' },
                  { key: 'utm_content', label: 'utm_content' },
                  { key: 'sessions', label: 'Сессии' },
                  { key: 'unique_visitors', label: 'Уникальные' },
                  { key: 'page_views', label: 'Просмотры' },
                ],
                data.utm_campaigns
              )}
            </div>
          </div>
        `;
        bindSortHandlers($body, renderSourcesView);
      };
      renderSourcesView();
    }
  } catch (err) {
    $body.innerHTML = `<div class="card" style="color:var(--admin-red);">Ошибка загрузки аналитики: ${esc(err.message)}</div>`;
  }
}

function bindSortHandlers($container, rerender) {
  $container.querySelectorAll('.an-sort-th').forEach((th) => {
    th.addEventListener('click', () => {
      const tid = th.dataset.sortTable;
      const key = th.dataset.sortKey;
      const cur = anState.sortState[tid];
      if (cur && cur.key === key) {
        cur.dir = cur.dir === 'desc' ? 'asc' : 'desc';
      } else {
        anState.sortState[tid] = { key, dir: 'desc' };
      }
      rerender();
    });
  });
}

// =============================================================================
// INDIVIDUAL USER ANALYTICS CARD MODAL (REQUIRES can_view_analytics_pii)
// =============================================================================
export async function openUserAnalyticsModal(userId, { openModal, closeModal }) {
  openModal(`<div style="padding:16px;color:var(--admin-muted);">Загрузка карточки аналитики пользователя...</div>`);
  try {
    const data = await api(`/api/v1/admin/analytics/users/${encodeURIComponent(userId)}`);
    const u = data.user || {};
    const s = data.summary || {};

    openModal(`
      <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:12px;margin-bottom:16px;">
        <div style="display:flex;align-items:center;gap:12px;">
          ${
            u.avatar_url
              ? `<img src="${esc(u.avatar_url)}" alt="" style="width:48px;height:48px;border-radius:50%;object-fit:cover;" />`
              : `<div style="width:48px;height:48px;border-radius:50%;background:var(--admin-panel2);display:grid;place-items:center;font-weight:800;">${esc((u.display_name || u.username || 'U').slice(0, 1).toUpperCase())}</div>`
          }
          <div>
            <h2 style="margin:0;font-size:20px;">${esc(u.display_name || u.username)}</h2>
            <div style="font-size:12.5px;color:var(--admin-muted);">@${esc(u.username)} · Роль: ${esc(u.role)}</div>
          </div>
        </div>
        <button type="button" class="btn btn-sm" id="an-user-modal-close">✕</button>
      </div>

      <div class="kpi-grid" style="grid-template-columns:repeat(auto-fit,minmax(145px,1fr));margin-bottom:16px;">
        <div class="card" style="padding:12px;"><div class="kpi-meta">Регистрация</div><div style="font-weight:700;margin-top:4px;font-size:13px;">${fmtDateTime(s.registered_at)}</div></div>
        <div class="card" style="padding:12px;"><div class="kpi-meta">Первое посещение</div><div style="font-weight:700;margin-top:4px;font-size:13px;">${fmtDateTime(s.first_visit_at)}</div></div>
        <div class="card" style="padding:12px;"><div class="kpi-meta">Последняя активность</div><div style="font-weight:700;margin-top:4px;font-size:13px;">${fmtDateTime(s.last_activity_at)}</div></div>
        <div class="card" style="padding:12px;"><div class="kpi-meta">Всего посещений</div><div style="font-weight:800;font-size:20px;margin-top:2px;">${s.total_visits ?? 0}</div></div>
        <div class="card" style="padding:12px;"><div class="kpi-meta">Возвращений</div><div style="font-weight:800;font-size:20px;margin-top:2px;">${s.return_visits ?? 0}</div></div>
        <div class="card" style="padding:12px;"><div class="kpi-meta">Просмотров страниц</div><div style="font-weight:800;font-size:20px;margin-top:2px;">${s.total_page_views ?? 0}</div></div>
      </div>

      <div style="display:flex;flex-direction:column;gap:14px;max-height:52vh;overflow-y:auto;padding-right:4px;">
        <div>
          <h4 style="margin:0 0 8px;">Просмотренные проекты (${(data.viewed_projects || []).length})</h4>
          ${renderSortableTable(
            'u_projects',
            [
              { key: 'title', label: 'Проект' },
              { key: 'views', label: 'Просмотры' },
              { key: 'last_viewed_at', label: 'Последний раз', render: (r) => fmtDateTime(r.last_viewed_at) },
            ],
            data.viewed_projects,
            'Нет данных'
          )}
        </div>

        <div>
          <h4 style="margin:0 0 8px;">История просмотров видео (${(data.video_history || []).length})</h4>
          ${renderSortableTable(
            'u_videos',
            [
              { key: 'title', label: 'Серия / Видео' },
              { key: 'starts', label: 'Запуски' },
              { key: 'max_percent', label: 'Макс. %', render: (r) => `${r.max_percent ?? 0}%` },
              { key: 'completed', label: 'Досмотрено', render: (r) => (r.completed ? '<span class="badge badge-green">Да</span>' : 'Нет') },
              { key: 'last_watched_at', label: 'Когда', render: (r) => fmtDateTime(r.last_watched_at) },
            ],
            data.video_history,
            'Нет данных'
          )}
        </div>

        <div>
          <h4 style="margin:0 0 8px;">Последние сессии</h4>
          ${renderSortableTable(
            'u_sessions',
            [
              { key: 'started_at', label: 'Начало', render: (r) => fmtDateTime(r.started_at) },
              { key: 'duration_seconds', label: 'Длительность', render: (r) => fmtDur(r.duration_seconds) },
              { key: 'page_views_count', label: 'Страниц' },
              { key: 'traffic_source', label: 'Источник', render: (r) => esc(SOURCE_LABELS[r.traffic_source] || r.traffic_source) },
              { key: 'device_type', label: 'Устройство', render: (r) => esc(`${r.device_type} · ${r.browser}`) },
            ],
            data.recent_sessions,
            'Нет данных'
          )}
        </div>
      </div>
    `);

    document.getElementById('an-user-modal-close')?.addEventListener('click', closeModal);
  } catch (err) {
    openModal(`
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">
        <h3 style="margin:0;color:var(--admin-red);">Доступ ограничен</h3>
        <button type="button" class="btn btn-sm" id="an-user-modal-close">✕</button>
      </div>
      <p style="color:var(--admin-muted);margin:0;">${esc(err.message)}</p>
    `);
    document.getElementById('an-user-modal-close')?.addEventListener('click', closeModal);
  }
}
