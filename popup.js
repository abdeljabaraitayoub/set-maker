import { buildSet, estimateEnergy, estimateDanceability, PRESETS } from './lib/setBuilder.js';
import { CAMELOT_MAP } from './lib/camelot.js';

// ── State ─────────────────────────────────────────────────────────────────────
let trackPool = [];
let currentSet = [];
let lastBuildOpts = null;

async function saveState() {
  await chrome.storage.session.set({ beatstats_pool: trackPool, beatstats_set: currentSet });
}

async function restoreState() {
  const { beatstats_pool, beatstats_set } = await chrome.storage.session.get(['beatstats_pool', 'beatstats_set']);
  if (beatstats_pool?.length) {
    trackPool = beatstats_pool;
    renderPool();
    document.getElementById('sec-config').classList.remove('hidden');
  }
  if (beatstats_set?.length) {
    currentSet = beatstats_set;
    renderSet();
  }
}

// ── Camelot colour palette ────────────────────────────────────────────────────
const CAM_COLORS = {
  '1A':'#d946ef','1B':'#a855f7','2A':'#7c3aed','2B':'#6366f1',
  '3A':'#3b82f6','3B':'#0ea5e9','4A':'#06b6d4','4B':'#14b8a6',
  '5A':'#22c55e','5B':'#84cc16','6A':'#eab308','6B':'#f59e0b',
  '7A':'#f97316','7B':'#ef4444','8A':'#f43f5e','8B':'#ec4899',
  '9A':'#c026d3','9B':'#9333ea','10A':'#8b5cf6','10B':'#6366f1',
  '11A':'#3b82f6','11B':'#06b6d4','12A':'#10b981','12B':'#22c55e',
};

function ebar(v) {
  const pct = Math.round(v * 100);
  const hue = Math.round(v * 120); // 0=red 60=yellow 120=green
  return `<span class="ebar" style="--p:${pct}%;--h:${hue}" title="${pct}%">${pct}<small>%</small></span>`;
}

function kbadge(k) {
  const key = (k || '').toUpperCase();
  const c   = CAM_COLORS[key] || '#64748b';
  const label = key || '?';
  return `<span class="kbadge" style="background:${c}22;color:${c};border:1px solid ${c}44">${label}</span>`;
}

function gemBar(score) {
  const pct = Math.round(score);
  // 0-49 = grey, 50-69 = gold, 70-100 = green
  const color = pct >= 70 ? '#22c55e' : pct >= 50 ? '#f59e0b' : '#64748b';
  const gem   = pct >= 60 ? '💎' : '';
  return `<span class="gem-score" style="color:${color}" title="Gem score ${pct}/100">${gem}${pct}<small>%</small></span>`;
}

// ── Helpers ───────────────────────────────────────────────────────────────────
function esc(s) { return String(s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;'); }
function setMsg(el, type, text) { el.className = `msg ${type}`; el.textContent = text; }
function sendBg(msg) { return new Promise(resolve => chrome.runtime.sendMessage(msg, resolve)); }

function compatLabel(prev, curr) {
  if (!prev || !curr) return { cls: '', txt: '' };
  if (prev.toUpperCase() === curr.toUpperCase()) return { cls: 'compat-ok',  txt: '● Same' };
  const m1 = prev.match(/^(\d+)([AB])$/i), m2 = curr.match(/^(\d+)([AB])$/i);
  if (!m1 || !m2) return { cls: 'compat-bad', txt: '○ –' };
  const n1 = +m1[1], mod1 = m1[2].toUpperCase();
  const n2 = +m2[1], mod2 = m2[2].toUpperCase();
  if (n1 === n2 && mod1 !== mod2) return { cls: 'compat-ok',  txt: '◕ Parallel' };
  const d = Math.min(Math.abs(n1-n2), 12-Math.abs(n1-n2));
  if (d === 1 && mod1 === mod2)   return { cls: 'compat-mid', txt: '◑ Adjacent' };
  return { cls: 'compat-bad', txt: '○ Jump' };
}

// ── Spotify status ────────────────────────────────────────────────────────────
async function refreshSpotifyStatus() {
  const { authenticated } = await sendBg({ action: 'SPOTIFY_STATUS' });
  const dot   = document.getElementById('spotify-dot');
  const btn   = document.getElementById('btn-spotify');
  if (authenticated) {
    dot.className  = 'dot on';
    btn.textContent = 'Disconnect';
  } else {
    dot.className  = 'dot off';
    btn.textContent = 'Connect Spotify';
  }
  return authenticated;
}

async function refreshDeezerStatus() {
  const { authenticated } = await sendBg({ action: 'DEEZER_STATUS' });
  const dot = document.getElementById('deezer-dot');
  const btn = document.getElementById('btn-deezer');
  if (authenticated) {
    dot.className   = 'dot on';
    btn.textContent = 'Disconnect Deezer';
  } else {
    dot.className   = 'dot off';
    btn.textContent = 'Open Deezer';
  }
  return authenticated;
}

document.getElementById('btn-spotify').addEventListener('click', async () => {
  const auth = await refreshSpotifyStatus();
  if (auth) {
    await sendBg({ action: 'SPOTIFY_LOGOUT' });
    await refreshSpotifyStatus();
    return;
  }
  const { spotify_client_id: clientId } = await chrome.storage.local.get('spotify_client_id');
  if (!clientId) { alert('Set your Spotify Client ID in Options first (⚙ button).'); return; }
  const result = await sendBg({ action: 'SPOTIFY_AUTH', clientId });
  if (result.error) { alert(`Spotify auth failed: ${result.error}`); return; }
  await refreshSpotifyStatus();
});

document.getElementById('btn-deezer').addEventListener('click', async () => {
  const auth = await refreshDeezerStatus();
  if (auth) {
    await sendBg({ action: 'DEEZER_LOGOUT' });
    await refreshDeezerStatus();
    return;
  }
  // No credentials needed — just open deezer.com so the user can log in
  const result = await sendBg({ action: 'DEEZER_AUTH' });
  if (result.error) { alert(`Deezer: ${result.error}`); return; }
  await refreshDeezerStatus();
});

document.getElementById('btn-options').addEventListener('click', () => {
  chrome.runtime.openOptionsPage();
});

// ── Fetch tracks ──────────────────────────────────────────────────────────────
document.getElementById('btn-fetch').addEventListener('click', async () => {
  const msg = document.getElementById('fetch-msg');
  setMsg(msg, 'loading', 'Scraping tracks… fetching BPM/key from detail pages (may take ~10s)…');

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

  if (!tab?.url?.includes('beatstats.com')) {
    setMsg(msg, 'err', 'Please navigate to a beatstats.com page first.');
    return;
  }

  // Ping to check content script is alive; inject if not
  try {
    await chrome.tabs.sendMessage(tab.id, { action: 'PING' });
  } catch {
    try { await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content_script.js'] }); }
    catch (e) { setMsg(msg, 'err', `Could not inject content script: ${e.message}`); return; }
  }

  const res = await chrome.tabs.sendMessage(tab.id, { action: 'GET_TRACKS' }).catch(() => null);

  if (!res || !res.tracks?.length) {
    setMsg(msg, 'err', 'No tracks found. Navigate to beatstats.com/tracks/… or use the manual paste fallback below.');
    document.getElementById('manual-paste-details').open = true;
    return;
  }

  trackPool = res.tracks;
  renderPool();
  await saveState();
  setMsg(msg, 'ok', `✓ Found ${trackPool.length} tracks.`);
  document.getElementById('sec-config').classList.remove('hidden');
});

// ── Fetch tracks from Beatport ──────────────────────────────────────────────────────────────────────
document.getElementById('btn-fetch-beatport').addEventListener('click', async () => {
  const msg      = document.getElementById('fetch-msg');
  const maxPages = parseInt(document.getElementById('cfg-bp-pages').value) || 1;
  const pageNote = maxPages > 1 ? ` (${maxPages} pages — up to ${maxPages * 100} tracks)` : '';
  setMsg(msg, 'loading', `Scraping Beatport page${pageNote}…`);

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

  if (!tab?.url?.includes('beatport.com')) {
    setMsg(msg, 'err', 'Please navigate to a Beatport page first (genre/top-100 or /new-releases).');
    return;
  }

  try {
    await chrome.tabs.sendMessage(tab.id, { action: 'PING' });
  } catch {
    try { await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['beatport_content.js'] }); }
    catch (e) { setMsg(msg, 'err', `Could not inject Beatport script: ${e.message}`); return; }
  }

  const res = await chrome.tabs.sendMessage(tab.id, {
    action: 'GET_BEATPORT_TRACKS',
    maxPages: parseInt(document.getElementById('cfg-bp-pages').value) || 1,
  }).catch(() => null);

  if (!res || res.error) {
    setMsg(msg, 'err', res?.error || 'No tracks found. Navigate to a Beatport genre top-100 or new-releases page.');
    return;
  }
  if (!res.tracks?.length) {
    setMsg(msg, 'err', 'No tracks found on this Beatport page.');
    return;
  }

  // Merge into pool or replace
  if (trackPool.length > 0) {
    const choice = confirm(
      `You already have ${trackPool.length} tracks in your pool.

OK = Add Beatport tracks to existing pool
Cancel = Replace pool with Beatport tracks`
    );
    if (choice) {
      // Merge: avoid exact duplicates by trackId
      const existingIds = new Set(trackPool.map(t => t.trackId).filter(Boolean));
      const newTracks = res.tracks.filter(t => !existingIds.has(t.trackId));
      trackPool = [...trackPool, ...newTracks];
    } else {
      trackPool = res.tracks;
    }
  } else {
    trackPool = res.tracks;
  }

  renderPool();
  await saveState();

  const gemCount = trackPool.filter(t => t.source === 'beatport' && t.gemScore >= 60).length;
  const pageLabel = res.pageType === 'top-100' ? 'chart' : res.pageType === 'new-releases' ? 'new releases' : 'catalogue';
  const pagesNote = (res.pages ?? 1) > 1 ? `, ${res.pages} pages (ranks 1–${res.tracks.length})` : '';
  const gemNote  = gemCount > 0 ? ` · 💎 ${gemCount} hidden gems detected` : '';
  setMsg(msg, 'ok', `✓ ${res.tracks.length} Beatport ${pageLabel} tracks loaded${pagesNote}${gemNote}`);
  document.getElementById('sec-config').classList.remove('hidden');
});

// ── Fetch tracks from Spotify Playlist ──────────────────────────────────────
document.getElementById('btn-fetch-spotify-playlist').addEventListener('click', async () => {
  const msg         = document.getElementById('fetch-msg');
  const urlInput    = document.getElementById('cfg-spotify-playlist-url');
  const playlistUrl = urlInput.value.trim();

  if (!playlistUrl) {
    setMsg(msg, 'err', 'Paste a Spotify playlist URL or ID first.');
    return;
  }

  // Require Spotify auth
  const { authenticated } = await sendBg({ action: 'SPOTIFY_STATUS' });
  if (!authenticated) {
    setMsg(msg, 'err', 'Connect Spotify first (click "Connect Spotify" in the header).');
    return;
  }

  setMsg(msg, 'loading', 'Fetching playlist tracks from Spotify… then enriching BPM + key via Beatport (may take ~20s)…');

  const res = await sendBg({ action: 'SPOTIFY_GET_PLAYLIST', playlistUrl });

  if (res?.error) {
    setMsg(msg, 'err', `Error: ${res.error}`);
    return;
  }

  if (!res?.tracks?.length) {
    setMsg(msg, 'err', 'No tracks found in that playlist.');
    return;
  }

  // Merge into pool or replace
  if (trackPool.length > 0) {
    const choice = confirm(
      `You already have ${trackPool.length} tracks in your pool.\n\nOK = Add Spotify playlist tracks to existing pool\nCancel = Replace pool with Spotify tracks`
    );
    if (choice) {
      const existingIds = new Set(trackPool.map(t => t.spotifyId).filter(Boolean));
      const newTracks   = res.tracks.filter(t => !existingIds.has(t.spotifyId));
      trackPool = [...trackPool, ...newTracks];
    } else {
      trackPool = res.tracks;
    }
  } else {
    trackPool = res.tracks;
  }

  renderPool();
  await saveState();

  const nameNote = res.playlistName ? ` "${res.playlistName}"` : '';
  let bpmNote;
  if (res.gotBpm === res.total) {
    bpmNote = ` · BPM + key for all ${res.total} tracks ✓`;
  } else if (res.gotBpm > 0) {
    bpmNote = ` · BPM found for ${res.gotBpm}/${res.total}`;
    if (res.audioFeaturesBlocked) bpmNote += ' (Spotify Extended Access not enabled — used Beatport fallback)';
  } else {
    bpmNote = res.audioFeaturesBlocked
      ? ' · No BPM/key from Spotify (API deprecated for new apps) — Tunebat fallback also found nothing'
      : ' · No BPM/key found via Tunebat. Use ⚡ Enrich to retry.';
  }
  setMsg(msg, res.gotBpm > 0 ? 'ok' : 'warn', `✓ ${res.tracks.length} tracks imported from Spotify playlist${nameNote}${bpmNote}`);
  if (res.audioFeaturesBlocked) {
    const extMsg = document.getElementById('fetch-msg');
    extMsg.innerHTML =
      `⚠ Spotify deprecated the audio-features API for apps created after Nov 2024 — BPM/key cannot be fetched via Spotify. ` +
      `Tracks were enriched via Tunebat where possible. ` +
      `For full coverage, use the <strong>⚡ Enrich with Spotify</strong> button (requires a pre-Nov-2024 Spotify Developer app) ` +
      `or scrape tracks directly from <strong>Beatport</strong> instead.`;
    extMsg.className = 'msg warn';
  }
  document.getElementById('sec-config').classList.remove('hidden');
});

// ── Page preset buttons (1 / 2 / 3 / 5) ─────────────────────────────────────
document.querySelectorAll('.pages-preset').forEach(btn => {
  btn.addEventListener('click', () => {
    document.getElementById('cfg-bp-pages').value = btn.dataset.pages;
    document.querySelectorAll('.pages-preset').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    updateBeatportHint();
  });
});
document.getElementById('cfg-bp-pages').addEventListener('change', updateBeatportHint);

// ── Live Beatport page-type hint ──────────────────────────────────────────────
// Detects the URL of the active Beatport tab and shows whether it supports
// multi-page scraping. top-100 is a single fixed list — pages > 1 are ignored.
async function updateBeatportHint() {
  const hint = document.getElementById('bp-page-hint');
  const pagesInput = document.getElementById('cfg-bp-pages');
  const presetBtns = document.querySelectorAll('.pages-preset');

  let url = '';
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    url = tab?.url || '';
  } catch { /* no tabs permission in some contexts */ }

  const path = url.toLowerCase();
  const onBeatport = path.includes('beatport.com');

  if (!onBeatport) {
    hint.textContent = '';
    hint.className = 'hint bp-page-hint';
    return;
  }

  const isTop100     = path.includes('/top-100');
  const isNewRel     = path.includes('/new-release');
  const isGenreTracks = /\/genre\/[^/]+\/\d+\/tracks/.test(path);
  const isLabel      = path.includes('/label/') && path.includes('/releases');
  const isArtist     = path.includes('/artist/') && path.includes('/tracks');

  if (isTop100) {
    hint.textContent = '⚠ top-100 = fixed 100 tracks, no pagination — pages selector ignored';
    hint.className   = 'hint bp-page-hint warn';
    // Lock to 1 page so the selector doesn't mislead
    pagesInput.value = 1;
    presetBtns.forEach(b => { b.classList.toggle('active', b.dataset.pages === '1'); b.disabled = b.dataset.pages !== '1'; });
  } else if (isNewRel || isGenreTracks || isLabel || isArtist) {
    const pages = parseInt(pagesInput.value) || 1;
    let desc, note;
    if (isGenreTracks) {
      // Page 1 uses whatever per_page is in the URL; pages 2+ auto-use 150
      const perPage1 = parseInt(new URLSearchParams(url.split('?')[1]).get('per_page')) || 25;
      const total = pages === 1 ? perPage1 : perPage1 + (pages - 1) * 150;
      desc = 'genre/tracks (newest first)';
      note = pages > 1
        ? `~${total} tracks (page 1: ${perPage1}, pages 2+: 150/page) — not ranked by popularity`
        : `${perPage1} tracks — set pages > 1 for up to 150 tracks/page (max ~${150 * 4} with 4 pages)`;
    } else {
      const kind = isNewRel ? 'new-releases' : isLabel ? 'label releases' : 'artist tracks';
      const total = pages * 100;
      desc = kind;
      note = `~${total} tracks`;
    }
    hint.textContent = `✓ ${desc} — ${note}`;
    hint.className   = 'hint bp-page-hint ok';
    presetBtns.forEach(b => { b.disabled = false; });
  } else {
    hint.textContent = 'Navigate to a supported Beatport listing page to scrape.';
    hint.className   = 'hint bp-page-hint';
    presetBtns.forEach(b => { b.disabled = false; });
  }
}

// Run on popup open and whenever the user changes tabs
updateBeatportHint();
chrome.tabs.onActivated?.addListener(updateBeatportHint);

// ── Select Gems button ──────────────────────────────────────────────────────────────────────
document.getElementById('btn-gems').addEventListener('click', () => {
  // Check only Beatport tracks with gemScore ≥ 60; uncheck all others
  document.querySelectorAll('.inc').forEach(cb => {
    const t = trackPool[+cb.dataset.i];
    cb.checked = t?.source === 'beatport' && (t?.gemScore ?? 0) >= 60;
  });
});

// ── Release date filter ───────────────────────────────────────────────────────
function applyDateFilter() {
  const from = document.getElementById('cfg-date-from').value; // 'YYYY-MM-DD' or ''
  const to   = document.getElementById('cfg-date-to').value;
  const countEl = document.getElementById('date-filter-count');

  if (!from && !to) { countEl.textContent = ''; return; }

  let matched = 0;
  document.querySelectorAll('.inc').forEach(cb => {
    const t = trackPool[+cb.dataset.i];
    const d = t?.releaseDate || '';
    const afterFrom = !from || d >= from;
    const beforeTo  = !to   || d <= to;
    cb.checked = afterFrom && beforeTo;
    if (cb.checked) matched++;
  });
  countEl.textContent = `${matched} track${matched !== 1 ? 's' : ''} selected`;
}

document.getElementById('btn-date-filter').addEventListener('click', applyDateFilter);
document.getElementById('btn-date-clear').addEventListener('click', () => {
  document.getElementById('cfg-date-from').value = '';
  document.getElementById('cfg-date-to').value   = '';
  document.getElementById('date-filter-count').textContent = '';
  document.querySelectorAll('.inc').forEach(cb => { cb.checked = true; });
});

// ── Pool table ────────────────────────────────────────────────────────────────
function sortedPoolIndices() {
  const sort = document.getElementById('cfg-pool-sort')?.value || 'original';
  const indices = trackPool.map((_, i) => i);
  if (sort === 'original') return indices;
  return indices.sort((a, b) => {
    const tA = trackPool[a], tB = trackPool[b];
    switch (sort) {
      case 'rank-asc':     return (tA.rank || 99999) - (tB.rank || 99999);
      case 'rank-desc':    return (tB.rank || 0) - (tA.rank || 0);
      case 'gem-desc':     return (tB.gemScore ?? 0) - (tA.gemScore ?? 0);
      case 'spotify-desc': return (tB.spotifyPopularity ?? -1) - (tA.spotifyPopularity ?? -1);
      case 'date-desc':    return (tB.releaseDate || '').localeCompare(tA.releaseDate || '');
      case 'date-asc':     return (tA.releaseDate || '').localeCompare(tB.releaseDate || '');
      case 'bpm-asc':      return (tA.bpm || 0) - (tB.bpm || 0);
      case 'bpm-desc':     return (tB.bpm || 0) - (tA.bpm || 0);
      default:             return 0;
    }
  });
}

document.getElementById('cfg-pool-sort')?.addEventListener('change', renderPool);
function renderPool() {
  const sec  = document.getElementById('sec-pool');
  const body = document.getElementById('pool-body');
  document.getElementById('pool-count').textContent = trackPool.length;
  body.innerHTML = '';

  const hasBeatport = trackPool.some(t => t.source === 'beatport');
  document.getElementById('btn-gems').style.display = hasBeatport ? '' : 'none';

  const poolSize = trackPool.length;
  sortedPoolIndices().forEach((i) => {
    const t = trackPool[i];
    const energy = t.energy ?? estimateEnergy(t.bpm);
    const dance  = t.danceability ?? estimateDanceability(t.bpm, t.rank, poolSize, t.spotifyPopularity);
    const isBP   = t.source === 'beatport';
    const isDZ   = t.source === 'deezer-radio';
    const isSP   = t.source === 'spotify-radio';
    const srcBadge = isBP ? '<span class="src-badge bp">BP</span>'
                   : isDZ ? '<span class="src-badge dz">DZ</span>'
                   : isSP ? '<span class="src-badge sp">SP</span>'
                   :        '<span class="src-badge bs">BS</span>';
    const rankLabel = t.rank ? t.rank : (isBP ? '—' : i + 1);
    const gemCell  = isBP
      ? `<td title="Hidden gem score: ${t.gemScore ?? 0}/100">${gemBar(t.gemScore ?? 0)}</td>`
      : '<td class="muted">—</td>';
    const seedTitle = (isDZ || isSP) && t.deezerLink ? t.deezerLink : `${t.artist} - ${t.title}`;
    const tr = document.createElement('tr');
    if (isBP && (t.gemScore ?? 0) >= 60) tr.classList.add('gem-row');
    if (isDZ) tr.classList.add('dz-row');
    if (isSP) tr.classList.add('sp-row');
    tr.innerHTML = `
      <td>${srcBadge} ${rankLabel}</td>
      <td title="${esc(t.title)}${t.releaseDate ? ' (★ ' + t.releaseDate + ')' : ''}">${esc(t.title.slice(0,26))}${t.title.length>26?'…':''}</td>
      <td title="${esc(t.artist)}">${esc(t.artist.slice(0,18))}${t.artist.length>18?'…':''}</td>
      <td>${t.bpm || '—'}</td>
      <td>${kbadge(t.camelot)}</td>
      <td>${ebar(energy)}</td>
      <td>${ebar(dance)}</td>
      ${gemCell}
      <td><input type="checkbox" class="inc" data-i="${i}" checked/></td>
      <td><button class="btn-seed" data-i="${i}" data-seed="${esc(seedTitle)}" title="Discover similar tracks via Deezer radio">📡</button></td>`;
    body.appendChild(tr);
  });

  sec.classList.remove('hidden');
}

// ── Discover from a song (Deezer Radio) ──────────────────────────────────────
document.getElementById('btn-discover')?.addEventListener('click', async () => {
  const msg  = document.getElementById('discover-msg');
  const seed = document.getElementById('discover-seed').value.trim();
  if (!seed) { setMsg(msg, 'err', 'Enter a song name or Deezer URL first.'); return; }

  const deezerAuth = await refreshDeezerStatus();
  if (!deezerAuth) {
    setMsg(msg, 'err', 'Connect Deezer first (top-right button). You must be logged in at deezer.com.');
    return;
  }

  const depth     = parseInt(document.getElementById('discover-depth').value)  || 1;
  const maxTracks = parseInt(document.getElementById('discover-max').value)     || 80;
  const hopLabel  = depth === 1 ? 'hop 1 (≤25 tracks)…' : 'hop 1 + hop 2 (up to ~100 tracks)…';
  setMsg(msg, 'loading', `📡 Exploring Deezer radio — ${hopLabel}`);
  document.getElementById('btn-discover').disabled = true;

  const result = await sendBg({ action: 'DEEZER_RADIO_DISCOVER', seed, depth, maxTracks });
  document.getElementById('btn-discover').disabled = false;

  if (result.error) { setMsg(msg, 'err', `Error: ${result.error}`); return; }
  if (!result.tracks?.length) {
    setMsg(msg, 'err', 'No similar tracks found. Try a different seed song.');
    return;
  }

  // Merge into pool — deduplicate by normalised "artist|title"
  const existingKeys = new Set(
    trackPool.map(t => `${t.artist.toLowerCase()}|${t.title.toLowerCase()}`)
  );
  const newTracks = result.tracks.filter(
    t => !existingKeys.has(`${t.artist.toLowerCase()}|${t.title.toLowerCase()}`)
  );

  trackPool = [...trackPool, ...newTracks];
  renderPool();
  document.getElementById('sec-config').classList.remove('hidden');

  // Auto-generate (or refresh) the set silently so the user sees results immediately
  buildAndRenderSet({ silent: true });

  await saveState();

  const dupNote = newTracks.length < result.total ? ` (${result.total - newTracks.length} duplicates skipped)` : '';
  const hopNote = result.fallback
    ? `⚠ Track has no Deezer radio — added ${newTracks.length} search results instead. Try discovering from one of those.`
    : `✓ Added ${newTracks.length} tracks from "${result.seedArtist} — ${result.seedTitle}" radio (${result.hops} hop${result.hops > 1 ? 's' : ''}).${dupNote}`;
  setMsg(msg, result.fallback ? 'info' : 'ok', hopNote);
});

// Clicking 📡 on a pool row pre-fills the discover panel with that track as seed
document.getElementById('pool-body').addEventListener('click', e => {
  const btn = e.target.closest('.btn-seed');
  if (!btn) return;
  document.getElementById('discover-seed').value = btn.dataset.seed || '';
  const details = document.getElementById('discover-details');
  details.open = true;
  document.getElementById('sec-fetch').scrollIntoView({ behavior: 'smooth', block: 'start' });
});

// ── Generate set (shared helper) ─────────────────────────────────────────────
function buildAndRenderSet({ silent = false } = {}) {
  const included = [...document.querySelectorAll('.inc:checked')]
    .map(cb => trackPool[+cb.dataset.i]);

  if (!included.length) { if (!silent) alert('No tracks selected.'); return false; }

  const targetLength = parseInt(document.getElementById('cfg-length').value) || 20;
  if (included.length < 3) {
    if (!silent)
      alert(`Only ${included.length} track(s) in your pool.\n\nScrape a BeatStats chart page or discover more tracks to build a set.`);
    return false;
  }
  if (!silent && included.length < targetLength) {
    const ok = confirm(`Your pool only has ${included.length} tracks but you requested ${targetLength}.\nThe set will be shorter than expected. Continue?`);
    if (!ok) return false;
  }

  const opts = {
    targetLength,
    bpmMin:       parseFloat(document.getElementById('cfg-bpm-min').value) || undefined,
    bpmMax:       parseFloat(document.getElementById('cfg-bpm-max').value) || undefined,
    startKey:     document.getElementById('cfg-start-key').value           || undefined,
    startBpm:     parseFloat(document.getElementById('cfg-start-bpm').value) || undefined,
    harmonicOnly: document.getElementById('cfg-harmonic-only').checked,
    hitInPeak:    document.getElementById('cfg-hit-in-peak').checked,
    maxBpmJump:   parseFloat(document.getElementById('cfg-max-bpm-jump').value) || 6,
    preset:       document.getElementById('cfg-preset').value || 'classic',
  };

  try {
    currentSet = buildSet(included, opts);
    lastBuildOpts = opts;
    renderSet();
    suggestSetTitle(currentSet, opts);
    saveState();
    return true;
  } catch (e) {
    if (!silent) alert(`Set generation failed: ${e.message}`);
    return false;
  }
}

document.getElementById('btn-generate').addEventListener('click', () => buildAndRenderSet());

// ── Auto-suggest a playlist title ───────────────────────────────────────────────
function suggestSetTitle(set, opts) {
  if (!set.length) return;

  // Top genre (by frequency)
  const genreCounts = {};
  for (const t of set) if (t.genre) genreCounts[t.genre] = (genreCounts[t.genre] || 0) + 1;
  const topGenre = Object.entries(genreCounts).sort((a,b) => b[1]-a[1])[0]?.[0] || '';

  // BPM range of tracks in the set
  const bpms = set.map(t => t.bpm).filter(Boolean);
  const minBpm = bpms.length ? Math.min(...bpms) : 0;
  const maxBpm = bpms.length ? Math.max(...bpms) : 0;
  const bpmPart = (minBpm && maxBpm)
    ? (minBpm === maxBpm ? `${minBpm} BPM` : `${minBpm}–${maxBpm} BPM`)
    : '';

  // Preset adjective
  const presetLabels = {
    classic:     'Classic Arc',
    melodic:     'Melodic Journey',
    'peak-hour': 'Peak Hour',
    underground: 'Underground',
    festival:    'Mainstage',
  };
  const presetPart = presetLabels[opts.preset] || 'Set';

  // Modifier tags
  const tags = [];
  if (opts.harmonicOnly) tags.push('Harmonic');
  if (opts.bpmMin || opts.bpmMax) tags.push('BPM-Filtered');

  // Source flavour — if set contains Beatport hidden gems
  const gemCount = set.filter(t => t.source === 'beatport' && (t.gemScore ?? 0) >= 60).length;
  if (gemCount >= 3) tags.push('w/ Hidden Gems');

  // Assemble: "Techno Underground · 128–135 BPM · Harmonic"
  const parts = [
    topGenre && presetPart ? `${topGenre} ${presetPart}` : (topGenre || presetPart),
    bpmPart,
    ...tags,
  ].filter(Boolean);

  const title = parts.join(' · ');
  const input = document.getElementById('cfg-playlist-name');
  input.value = title;
  updateNamePreview();
}

// ── Set table ─────────────────────────────────────────────────────────────────
function renderSet() {
  const sec  = document.getElementById('sec-set');
  const body = document.getElementById('set-body');
  document.getElementById('set-count').textContent = currentSet.length;
  body.innerHTML = '';

  currentSet.forEach((t, i) => {
    const prev   = i > 0 ? currentSet[i-1].camelot : null;
    const compat = compatLabel(prev, t.camelot);
    const energy = t.energy       ?? estimateEnergy(t.bpm);
    const dance  = t.danceability ?? estimateDanceability(t.bpm, t.rank, trackPool.length, t.spotifyPopularity);
    const prevBpm = i > 0 ? currentSet[i-1].bpm : null;
    const bpmDiff = prevBpm && t.bpm ? Math.abs(t.bpm - prevBpm) : 0;
    const bpmCell = prevBpm
      ? (t.bpmJumpOk === false
          ? `<span style="color:#f87171;font-weight:700" title="BPM jump ${bpmDiff} exceeds limit — pool too small">${t.bpm} ⚠</span>`
          : `<span title="Jump: ${bpmDiff > 0 ? '+' : ''}${t.bpm - prevBpm}">${t.bpm||'—'}</span>`)
      : `${t.bpm||'—'}`;
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td>${i+1}</td>
      <td><span class="ph ph-${t.phase}">${t.phase}</span></td>
      <td title="${esc(t.title)}">${esc(t.title.slice(0,24))}${t.title.length>24?'…':''}</td>
      <td title="${esc(t.artist)}">${esc(t.artist.slice(0,16))}${t.artist.length>16?'…':''}</td>
      <td>${bpmCell}</td>
      <td>${kbadge(t.camelot)}</td>
      <td>${ebar(energy)}</td>
      <td>${ebar(dance)}</td>
      <td class="${compat.cls}">${compat.txt}</td>
      <td>${t.beatportUrl ? `<a href="${t.beatportUrl}" target="_blank" class="buy-link" title="Buy on Beatport">🛒</a>` : ''}</td>`;
    body.appendChild(tr);
  });

  sec.classList.remove('hidden');
  sec.scrollIntoView({ behavior: 'smooth' });
}

// ── Export CSV / JSON ─────────────────────────────────────────────────────────
document.getElementById('btn-m3u').addEventListener('click', () => {
  const lines = ['#EXTM3U', ''];
  currentSet.forEach((t, i) => {
    // #EXTINF duration (unknown = -1), display name
    lines.push(`#EXTINF:-1,${t.artist} - ${t.title}`);
    // Rekordbox will match this to a local file once you download the tracks.
    // If your files are named "Artist - Title.mp3" Rekordbox can auto-link them.
    lines.push(`${t.artist} - ${t.title}.mp3`);
    if (t.beatportUrl) lines.push(`# Buy: ${t.beatportUrl}`);
    lines.push('');
  });
  const slug = document.getElementById('cfg-playlist-name').value.trim().replace(/[^\w\s-]/g,'').replace(/\s+/g,'-').toLowerCase() || 'beatstats-set';
  downloadText(lines.join('\n'), `${slug}.m3u`, 'audio/x-mpegurl');
});

document.getElementById('btn-csv').addEventListener('click', () => {
  const rows = ['#,Phase,Title,Artist,BPM,Key,Camelot,Energy,Danceability']
    .concat(currentSet.map((t,i) => {
      const energy = (t.energy       ?? estimateEnergy(t.bpm)).toFixed(2);
      const dance  = (t.danceability ?? estimateDanceability(t.bpm, t.rank, trackPool.length, t.spotifyPopularity)).toFixed(2);
      return `${i+1},${t.phase},"${t.title}","${t.artist}",${t.bpm},"${t.key}","${t.camelot}",${energy},${dance}`;
    }));
  const slug = document.getElementById('cfg-playlist-name').value.trim().replace(/[^\w\s-]/g,'').replace(/\s+/g,'-').toLowerCase() || 'beatstats-set';
  downloadText(rows.join('\n'), `${slug}.csv`, 'text/csv');
});

document.getElementById('btn-json').addEventListener('click', () => {
  const slug = document.getElementById('cfg-playlist-name').value.trim().replace(/[^\w\s-]/g,'').replace(/\s+/g,'-').toLowerCase() || 'beatstats-set';
  downloadText(JSON.stringify(currentSet, null, 2), `${slug}.json`, 'application/json');
});

document.getElementById('btn-debug-dump').addEventListener('click', () => {
  const slug = document.getElementById('cfg-playlist-name').value.trim().replace(/[^\w\s-]/g,'').replace(/\s+/g,'-').toLowerCase() || 'beatstats-set';
  const dump = {
    generatedAt: new Date().toISOString(),
    buildOpts: lastBuildOpts,
    set: currentSet,
    pool: trackPool,
  };
  downloadText(JSON.stringify(dump, null, 2), `${slug}-debug.json`, 'application/json');
});

function downloadText(content, filename, mime) {
  const a    = document.createElement('a');
  a.href     = URL.createObjectURL(new Blob([content], { type: mime }));
  a.download = filename;
  a.click();
}

// ── Export to Spotify ─────────────────────────────────────────────────────────
// ── Playlist name preview ────────────────────────────────────────────────────
function updateNamePreview() {
  const prefix = document.getElementById('cfg-playlist-prefix').value.trim();
  const name   = document.getElementById('cfg-playlist-name').value.trim();
  const full   = prefix && name ? `${prefix} — ${name}` : (prefix || name || 'BeatStats Set');
  document.getElementById('playlist-name-preview').textContent = full;
  return full;
}
document.getElementById('cfg-playlist-prefix').addEventListener('input', updateNamePreview);
document.getElementById('cfg-playlist-name').addEventListener('input', updateNamePreview);

document.getElementById('btn-spotify-export').addEventListener('click', async () => {
  const msg  = document.getElementById('export-msg');
  const name = updateNamePreview();

  const auth = await refreshSpotifyStatus();
  if (!auth) {
    setMsg(msg, 'err', 'Connect Spotify first (top-right button).');
    return;
  }

  // ── Debug: log exactly what we're sending so we can see title/artist format
  console.group('[BeatStats] Spotify export — tracks being sent');
  currentSet.forEach((t, i) =>
    console.log(`  [${i}] title="${t.title}"  artist="${t.artist}"  spotifyUri=${t.spotifyUri ?? '—'}`)
  );
  console.groupEnd();

  setMsg(msg, 'loading', `Searching ${currentSet.length} tracks on Spotify…`);

  const result = await sendBg({ action: 'SPOTIFY_CREATE_PLAYLIST', data: { tracks: currentSet, playlistName: name, playlistPrefix: document.getElementById('cfg-playlist-prefix').value.trim(), preferExtended: document.getElementById('cfg-prefer-extended').checked } });

  if (result.error) { setMsg(msg, 'err', `Error: ${result.error}`); return; }

  const nf  = result.notFound?.length ? ` (${result.notFound.length} not found)` : '';
  const url = result.playlistUrl ? `\n${result.playlistUrl}` : '';

  // Show not-found list in console so user can inspect
  if (result.notFound?.length) {
    console.log('[BeatStats] Not found on Spotify:');
    result.notFound.forEach((s, i) => console.log(`  [${i}] ${s}`));
  }
  if (result.debugSearched?.length) {
    console.log('[BeatStats] Search queries used:');
    result.debugSearched.forEach((s, i) => console.log(`  [${i}] ${s}`));
  }

  setMsg(msg, result.added === 0 ? 'err' : 'ok',
    `✓ Playlist created — ${result.added} tracks added${nf}.${url}`
  );

  // Show not-found list inline in the popup if everything failed
  if (result.added === 0 && result.notFound?.length) {
    const detail = document.createElement('details');
    detail.style.cssText = 'margin-top:6px;font-size:11px;color:#f87171';
    detail.innerHTML = `<summary style="cursor:pointer">▶ Show unmatched tracks (${result.notFound.length})</summary>
      <ol style="margin:4px 0 0 16px;padding:0">
        ${result.notFound.map(s => `<li>${esc(s)}</li>`).join('')}
      </ol>`;
    msg.appendChild(detail);
  }
});

document.getElementById('btn-deezer-export').addEventListener('click', async () => {
  const msg  = document.getElementById('export-msg');
  const name = updateNamePreview();

  const auth = await refreshDeezerStatus();
  if (!auth) {
    setMsg(msg, 'err', 'Connect Deezer first (top-right button).');
    return;
  }

  setMsg(msg, 'loading', `Searching ${currentSet.length} tracks on Deezer…`);

  const result = await sendBg({
    action: 'DEEZER_CREATE_PLAYLIST',
    data: {
      tracks:         currentSet,
      playlistName:   name,
      playlistPrefix: document.getElementById('cfg-playlist-prefix').value.trim(),
    },
  });

  if (result.error) { setMsg(msg, 'err', `Error: ${result.error}`); return; }

  const nf  = result.notFound?.length ? ` (${result.notFound.length} not found on Deezer)` : '';
  const url = result.playlistUrl ? `\n${result.playlistUrl}` : '';

  if (result.notFound?.length) {
    console.log('[BeatStats] Not found on Deezer:');
    result.notFound.forEach((s, i) => console.log(`  [${i}] ${s}`));
  }

  setMsg(msg, result.added === 0 ? 'err' : 'ok',
    `✓ Deezer playlist created — ${result.added} tracks added${nf}.${url}`
  );

  if (result.added === 0 && result.notFound?.length) {
    const detail = document.createElement('details');
    detail.style.cssText = 'margin-top:6px;font-size:11px;color:#f87171';
    detail.innerHTML = `<summary style="cursor:pointer">▶ Unmatched on Deezer (${result.notFound.length})</summary>
      <ol style="margin:4px 0 0 16px;padding:0">${result.notFound.map(s => `<li>${esc(s)}</li>`).join('')}</ol>`;
    msg.appendChild(detail);
  }
});



// ── Spotify enrichment ─────────────────────────────────────────────────────
document.getElementById('btn-enrich').addEventListener('click', async () => {
  const msg  = document.getElementById('enrich-msg');
  const auth = await refreshSpotifyStatus();
  if (!auth) { setMsg(msg, 'err', 'Connect Spotify first (top-right button).'); return; }

  setMsg(msg, 'loading', `Fetching Spotify energy & danceability for ${trackPool.length} tracks…`);
  document.getElementById('btn-enrich').disabled = true;

  const result = await sendBg({ action: 'SPOTIFY_ENRICH_TRACKS', tracks: trackPool,
    preferExtended: document.getElementById('cfg-prefer-extended').checked });

  document.getElementById('btn-enrich').disabled = false;

  // Always update pool — even without audio features we now have
  // spotifyPopularity on matched tracks which improves danceability estimates.
  trackPool = result.tracks;
  renderPool();
  saveState();

  if (!result.available && result.usedPopularity) {
    setMsg(msg, 'ok',
      `✓ Matched ${result.matched} tracks on Spotify. Audio Features API restricted — using Spotify popularity score as danceability signal.`);
    return;
  }
  if (result.error && !result.available) {
    setMsg(msg, 'err', result.error); return;
  }
  setMsg(msg, 'ok',
    `✓ Enriched ${result.enrichedCount} / ${result.matched} matched tracks with real Spotify energy & danceability.`);
});

// ── Manual paste fallback ────────────────────────────────────────────────────
document.getElementById('btn-paste').addEventListener('click', () => {
  const pmsg  = document.getElementById('paste-msg');
  const raw   = document.getElementById('paste-input').value.trim();
  if (!raw) { setMsg(pmsg, 'err', 'Paste some JSON first.'); return; }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    setMsg(pmsg, 'err', 'Invalid JSON — check for trailing commas or missing quotes.'); return;
  }

  // Accept either an array or an object with a tracks/items/data array inside
  const arr = Array.isArray(parsed) ? parsed
    : parsed.tracks ?? parsed.items ?? parsed.data ?? parsed.results ?? null;

  if (!Array.isArray(arr) || !arr.length) {
    setMsg(pmsg, 'err', 'No track array found. Paste an array like [{title,artist,bpm,key}, …].'); return;
  }

  trackPool = arr.map((t, i) => ({
    title:   String(t.title   || t.name    || '').trim(),
    artist:  String(t.artist  || t.artists || '').trim(),
    bpm:     parseFloat(t.bpm)  || 0,
    key:     String(t.key     || t.camelot || '').trim(),
    camelot: String(t.camelot || t.key     || '').trim(),
    rank:    parseInt(t.rank  || t.position || 0, 10) || i + 1,
    label:   String(t.label   || '').trim(),
  })).filter(t => t.title);

  if (!trackPool.length) {
    setMsg(pmsg, 'err', 'No valid tracks found in the pasted data (need at least a title field).'); return;
  }

  renderPool();
  saveState();
  setMsg(pmsg, 'ok', `✓ Loaded ${trackPool.length} tracks from pasted data.`);
  document.getElementById('sec-config').classList.remove('hidden');
  document.getElementById('manual-paste-details').open = false;
});

// ── Init ──────────────────────────────────────────────────────────────────────
refreshSpotifyStatus();
refreshDeezerStatus();
restoreState();

if (new URLSearchParams(location.search).get('spotify') === 'connected') {
  refreshSpotifyStatus();
}
