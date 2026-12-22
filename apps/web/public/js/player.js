import { attachVideoAnalytics } from './analytics.js';
import { apiFetch, esc } from './api.js';
import { t } from './i18n.js';

let hlsScriptPromise = null;

function loadHlsJs() {
  if (window.Hls) return Promise.resolve(window.Hls);
  if (!hlsScriptPromise) {
    hlsScriptPromise = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'https://cdn.jsdelivr.net/npm/hls.js@1.5.18/dist/hls.min.js';
      s.async = true;
      s.onload = () => resolve(window.Hls);
      s.onerror = () => reject(new Error('Failed to load hls.js'));
      document.head.appendChild(s);
    });
  }
  return hlsScriptPromise;
}

function isHlsSource(src) {
  return Boolean(src && (src.protocol === 'hls' || /\.m3u8(\?|$)/i.test(src.url || '')));
}

export function mountEpisodePlayer({
  container,
  episode,
  user,
  settings,
  onNavigateEpisode,
  onReport,
}) {
  const sources = episode.sources || [];
  const subtitles = episode.subtitles || [];
  const markers = episode.markers || [];
  const preferredQuality = settings?.preferred_quality || 1080;

  // Prefer default source, then HLS adaptive stream, then preferred MP4 height
  let activeSource =
    sources.find((s) => s.is_default) ||
    sources.find((s) => isHlsSource(s)) ||
    sources.find((s) => s.height === preferredQuality) ||
    sources[0] ||
    null;

  let hlsInstance = null;
  let autoplayNext = settings?.autoplay_next ?? true;
  let skipIntroAuto = settings?.skip_intro ?? false;
  let lastSavedSec = -1;
  let saveTimer = null;
  let cleanupVideoAnalytics = null;
  let destroyed = false;

  const isActiveHls = isHlsSource(activeSource);

  container.innerHTML = `
    <div class="player-shell" id="player-shell">
      ${
        !activeSource
          ? `<div style="height:100%;display:grid;place-items:center;color:var(--muted);padding:20px;text-align:center;">
               Видеофайл ещё не загружен для этой серии.
             </div>`
          : activeSource.protocol === 'embed'
            ? `<iframe src="${esc(activeSource.url)}" allowfullscreen allow="autoplay; fullscreen"></iframe>`
            : `<video id="mz-video" controls playsinline preload="metadata" poster="${esc(episode.thumbnail_url || episode.poster_url || '')}" crossorigin="anonymous">
                 ${!isActiveHls ? `<source src="${esc(activeSource.url)}" type="video/mp4" />` : ''}
                 ${subtitles
                   .filter((s) => s.format === 'vtt')
                   .map(
                     (s) =>
                       `<track kind="subtitles" srclang="${esc(s.language_code)}" label="${esc(s.label)}" src="${esc(s.url)}" />`
                   )
                   .join('')}
               </video>
               <button type="button" class="skip-overlay" id="skip-overlay"></button>`
      }
    </div>

    <div class="player-bar">
      <div class="player-controls-group">
        ${
          sources.length > 0 && activeSource?.protocol !== 'embed'
            ? `<label class="checkbox-inline">${esc(t('quality'))}
                 <select id="pl-quality" class="select" style="width:auto;padding:6px 10px;">
                   ${
                     isActiveHls
                       ? `<option value="hls:-1" selected>Auto (ABR)</option>`
                       : sources
                           .map(
                             (s) =>
                               `<option value="src:${esc(s.id)}" ${activeSource && s.id === activeSource.id ? 'selected' : ''}>${
                                 s.height ? `${s.height}p` : esc(s.source_name)
                               } (${esc(s.protocol.toUpperCase())})</option>`
                           )
                           .join('')
                   }
                 </select>
               </label>`
            : ''
        }
        ${
          activeSource && activeSource.protocol !== 'embed'
            ? `<label class="checkbox-inline">${esc(t('speed'))}
                 <select id="pl-speed" class="select" style="width:auto;padding:6px 10px;">
                   ${[0.5, 0.75, 1, 1.25, 1.5, 2]
                     .map((r) => `<option value="${r}" ${r === 1 ? 'selected' : ''}>${r}×</option>`)
                     .join('')}
                 </select>
               </label>
               <button type="button" class="btn btn-sm" id="pl-pip" title="${esc(t('pip'))}">PiP</button>`
            : ''
        }
        ${
          episode.previous_episode_id
            ? `<button type="button" class="btn btn-sm" id="pl-prev">← ${esc(t('prev_ep'))}</button>`
            : ''
        }
        ${
          episode.next_episode_id
            ? `<button type="button" class="btn btn-primary btn-sm" id="pl-next">${esc(t('next_ep'))} →</button>`
            : ''
        }
      </div>

      <div class="player-controls-group">
        <label class="checkbox-inline">
          <input type="checkbox" id="pl-autoplay" ${autoplayNext ? 'checked' : ''} />
          <span>${esc(t('autoplay_next'))}</span>
        </label>
        ${
          user
            ? `<button type="button" class="btn btn-sm" id="pl-mark-watched">${esc(t('mark_watched'))}</button>`
            : ''
        }
        <button type="button" class="btn btn-sm" id="pl-report">${esc(t('report_issue'))}</button>
      </div>
    </div>
  `;

  const video = container.querySelector('#mz-video');
  const skipBtn = container.querySelector('#skip-overlay');
  const qualitySelect = container.querySelector('#pl-quality');

  function destroyHls() {
    if (hlsInstance) {
      hlsInstance.destroy();
      hlsInstance = null;
    }
  }

  async function attachHlsSource(src, resumeSeconds = 0, shouldPlay = false) {
    if (!video || destroyed) return;
    destroyHls();

    try {
      const Hls = await loadHlsJs();
      if (destroyed) return;

      if (Hls && Hls.isSupported()) {
        const hls = new Hls({
          startLevel: -1, // ABR Auto by default
          capLevelToPlayerSize: true,
          maxBufferLength: 30,
          maxMaxBufferLength: 60,
          enableWorker: true,
        });
        hlsInstance = hls;

        hls.loadSource(src.url);
        hls.attachMedia(video);

        hls.on(Hls.Events.MANIFEST_PARSED, (_evt, data) => {
          if (destroyed) return;

          // Build Auto + sorted manual renditions (1080p, 720p, 480p, 360p, 240p)
          if (qualitySelect) {
            const levels = (data.levels || [])
              .map((lvl, idx) => ({ idx, height: lvl.height || 0, bitrate: lvl.bitrate || 0 }))
              .sort((a, b) => b.height - a.height || b.bitrate - a.bitrate);

            qualitySelect.innerHTML = [
              `<option value="hls:-1" selected>Auto</option>`,
              ...levels.map(
                (l) =>
                  `<option value="hls:${l.idx}">${l.height ? `${l.height}p` : `${Math.round(l.bitrate / 1000)}k`}</option>`
              ),
              ...sources
                .filter((s) => s.id !== src.id && s.protocol !== 'embed')
                .map(
                  (s) =>
                    `<option value="src:${esc(s.id)}">${s.height ? `${s.height}p` : esc(s.source_name)} (${esc(
                      s.protocol.toUpperCase()
                    )})</option>`
                ),
            ].join('');
          }

          if (resumeSeconds > 0) video.currentTime = resumeSeconds;
          if (shouldPlay) video.play().catch(() => {});
        });

        // Reflect active ABR resolution inside the Auto option label
        hls.on(Hls.Events.LEVEL_SWITCHED, (_evt, data) => {
          const autoOpt = qualitySelect?.querySelector('option[value="hls:-1"]');
          const lvl = hls.levels?.[data.level];
          if (autoOpt && lvl?.height) {
            autoOpt.textContent = `Auto (${lvl.height}p)`;
          }
        });

        // Automatic network & media error recovery
        hls.on(Hls.Events.ERROR, (_evt, data) => {
          if (!data.fatal) return;
          if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
            hls.startLoad();
          } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
            hls.recoverMediaError();
          } else {
            destroyHls();
          }
        });
        return;
      }
    } catch {
      // Fall through to native Safari/iOS HLS playback
    }

    // Native HLS fallback (Safari / iOS)
    if (video.canPlayType('application/vnd.apple.mpegurl')) {
      video.src = src.url;
      if (qualitySelect) {
        qualitySelect.innerHTML = `<option value="native" selected>Auto (Native HLS)</option>`;
      }
      video.addEventListener(
        'loadedmetadata',
        () => {
          if (resumeSeconds > 0) video.currentTime = resumeSeconds;
          if (shouldPlay) video.play().catch(() => {});
        },
        { once: true }
      );
    }
  }

  async function saveProgress(positionSec, durationSec, completed = false) {
    if (!user) return;
    const pos = Math.max(0, Math.floor(positionSec || 0));
    const dur = Math.max(1, Math.floor(durationSec || episode.duration_seconds || 1440));
    if (!completed && Math.abs(pos - lastSavedSec) < 5) return;
    lastSavedSec = pos;
    try {
      await apiFetch(`/api/v1/users/me/progress/${episode.id}`, {
        method: 'PUT',
        body: { position_seconds: pos, duration_seconds: dur, completed },
      });
    } catch {
      // silent progress sync
    }
  }

  if (video && activeSource && activeSource.protocol !== 'embed') {
    cleanupVideoAnalytics = attachVideoAnalytics(video, {
      videoId: episode.id,
      episodeId: episode.id,
      animeId: episode.anime_id,
      title: `${episode.anime_title || 'Anime'} · S${episode.season_number || 1}E${episode.display_number || episode.number}`,
    });

    if (isActiveHls) {
      attachHlsSource(activeSource);
    }

    // Load saved progress
    if (user) {
      apiFetch(`/api/v1/users/me/progress/${episode.id}`)
        .then((prog) => {
          if (prog && prog.position_seconds > 5 && !prog.completed) {
            const seekTo = () => {
              if (video.duration && prog.position_seconds < video.duration - 10) {
                video.currentTime = prog.position_seconds;
              }
            };
            if (video.readyState >= 1) seekTo();
            else video.addEventListener('loadedmetadata', seekTo, { once: true });
          }
        })
        .catch(() => {});
    }

    let currentMarker = null;
    video.addEventListener('timeupdate', () => {
      const now = video.currentTime;
      const found = markers.find((m) => now >= m.start_seconds && now < m.end_seconds);
      if (found && found.kind === 'intro' && skipIntroAuto && !video.paused) {
        video.currentTime = found.end_seconds;
        return;
      }
      if (found !== currentMarker) {
        currentMarker = found || null;
        if (currentMarker && skipBtn) {
          const labelKey =
            currentMarker.kind === 'intro'
              ? 'skip_intro'
              : currentMarker.kind === 'outro'
                ? 'skip_outro'
                : 'skip_recap';
          skipBtn.textContent = `${t(labelKey)} ⏭`;
          skipBtn.classList.add('visible');
        } else if (skipBtn) {
          skipBtn.classList.remove('visible');
        }
      }
    });

    skipBtn?.addEventListener('click', () => {
      if (currentMarker) video.currentTime = currentMarker.end_seconds;
    });

    video.addEventListener('pause', () => saveProgress(video.currentTime, video.duration, false));
    video.addEventListener('ended', () => {
      saveProgress(video.duration || video.currentTime, video.duration, true);
      if (autoplayNext && episode.next_episode_id) {
        onNavigateEpisode(episode.next_episode_id);
      }
    });

    saveTimer = setInterval(() => {
      if (video && !video.paused && video.currentTime > 0) {
        saveProgress(video.currentTime, video.duration, false);
      }
    }, 10000);

    container.querySelector('#pl-speed')?.addEventListener('change', (e) => {
      video.playbackRate = Number(e.target.value) || 1;
    });

    container.querySelector('#pl-pip')?.addEventListener('click', async () => {
      try {
        if (document.pictureInPictureElement) await document.exitPictureInPicture();
        else if (document.pictureInPictureEnabled) await video.requestPictureInPicture();
      } catch {
        // PiP unsupported
      }
    });
  }

  qualitySelect?.addEventListener('change', (e) => {
    const val = String(e.target.value || '');
    if (val.startsWith('hls:') && hlsInstance) {
      const levelIndex = Number.parseInt(val.slice(4), 10);
      // -1 re-enables automatic ABR; >= 0 switches immediately to chosen rendition
      hlsInstance.currentLevel = Number.isFinite(levelIndex) ? levelIndex : -1;
      return;
    }

    if (val.startsWith('src:') && video) {
      const srcId = val.slice(4);
      const nextSrc = sources.find((s) => s.id === srcId);
      if (!nextSrc) return;
      const prevTime = video.currentTime;
      const wasPlaying = !video.paused;
      activeSource = nextSrc;

      if (isHlsSource(nextSrc)) {
        attachHlsSource(nextSrc, prevTime, wasPlaying);
      } else {
        destroyHls();
        video.src = nextSrc.url;
        video.addEventListener(
          'loadedmetadata',
          () => {
            video.currentTime = prevTime;
            if (wasPlaying) video.play().catch(() => {});
          },
          { once: true }
        );
      }
    }
  });

  container.querySelector('#pl-autoplay')?.addEventListener('change', (e) => {
    autoplayNext = e.target.checked;
  });
  container.querySelector('#pl-prev')?.addEventListener('click', () => {
    if (episode.previous_episode_id) onNavigateEpisode(episode.previous_episode_id);
  });
  container.querySelector('#pl-next')?.addEventListener('click', () => {
    if (episode.next_episode_id) onNavigateEpisode(episode.next_episode_id);
  });
  container.querySelector('#pl-mark-watched')?.addEventListener('click', () => {
    saveProgress(video?.duration || episode.duration_seconds || 1440, video?.duration || episode.duration_seconds || 1440, true);
  });
  container.querySelector('#pl-report')?.addEventListener('click', () => onReport());

  return () => {
    destroyed = true;
    if (saveTimer) clearInterval(saveTimer);
    if (typeof cleanupVideoAnalytics === 'function') cleanupVideoAnalytics();
    destroyHls();
  };
}
