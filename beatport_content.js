/**
 * beatport_content.js — runs on Beatport pages.
 *
 * Scrapes track listings from Beatport's __NEXT_DATA__ JSON.
 * Supported page types:
 *   /genre/{slug}/top-100          → genre chart (rank-aware, multi-page)
 *   /genre/{slug}/new-releases     → latest releases (multi-page)
 *   /genre/{slug}/{id}/tracks      → genre tracks (sorted by release date)
 *   /label/{slug}/releases         → label catalogue
 *   /artist/{slug}/tracks          → artist discography
 *
 * Multi-page scraping:
 *   When the popup sends maxPages > 1, additional pages are fetched from the
 *   same origin (?page=2, ?page=3 …) using a standard fetch. Each Beatport
 *   listing page is server-rendered and contains its own __NEXT_DATA__, so the
 *   same parser works for every page. Page 2 = ranks 101-200, page 3 = 201-300,
 *   and so on — these are the true hidden-gem zone.
 *
 * Gem score (0-100):
 *   - Tracks on page 1 of top-100 (rank 1-50) : ≤ 15 — mainstream
 *   - Tracks on page 1 of top-100 (rank 51-100): up to 40
 *   - Tracks on page 2 (rank 101-200)          : base 55
 *   - Tracks on page 3+ (rank 201+)             : base 70 — genuinely underground
 *   - New-release tracks (no chart rank)        : recency-only, up to 90
 *   Combined with recency bonus (releases < 90 days) for max score of 100.
 */
(function () {
  'use strict';

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg.action === 'GET_BEATPORT_TRACKS') {
      const maxPages = typeof msg.maxPages === 'number' && msg.maxPages > 0
        ? Math.min(msg.maxPages, 20)
        : 1;

      scrapeBeatport(maxPages)
        .then(sendResponse)
        .catch(e => sendResponse({ tracks: [], error: e.message }));
      return true; // keep channel open for async response
    }
    if (msg.action === 'PING') {
      sendResponse({ ok: true });
      return true;
    }
    if (msg.action === 'BEATPORT_SEARCH_ENRICH') {
      // Route BPM+key searches through this Beatport tab so they carry browser
      // cookies and pass Cloudflare — service worker fetches get 403 without them.
      searchEnrichTracks(msg.tracks)
        .then(sendResponse)
        .catch(e => sendResponse({ error: e.message, results: {} }));
      return true;
    }
  });

  // ── Main entry ───────────────────────────────────────────────────────────────
  async function scrapeBeatport(maxPages) {
    const path = location.pathname.toLowerCase();
    const isTopChart    = path.includes('/top-100');
    const isNewRel      = path.includes('/new-release');
    const isGenreTracks = /\/genre\/[^/]+\/\d+\/tracks/.test(path);
    const pageType = isTopChart ? 'top-100'
      : isNewRel        ? 'new-releases'
      : isGenreTracks   ? 'genre-tracks'
      : 'catalogue';

    // ── All page types use __NEXT_DATA__ (genre/tracks also dehydrates its
    // ["tracks",{genre_id,...}] query). Fall back to DOM scraping only if the
    // JSON is missing or empty (e.g. client-side navigation edge cases).
    const el = document.getElementById('__NEXT_DATA__');
    if (!el) throw new Error('No __NEXT_DATA__ found — make sure you are on a Beatport listing page.');
    let firstData;
    try { firstData = JSON.parse(el.textContent); }
    catch (e) { throw new Error('Could not parse Beatport page data: ' + e.message); }
    const firstQueries = firstData?.props?.pageProps?.dehydratedState?.queries ?? [];
    const firstRaw     = findTrackResults(firstQueries, pageType, path);

    if (!firstRaw || firstRaw.length === 0) {
      // Last resort: DOM scraping for genre/tracks pages
      if (isGenreTracks) {
        return await scrapeGenreTracksDOM(maxPages, pageType);
      }
      throw new Error(
        'No tracks found on this page.\n\n' +
        'Supported pages:\n' +
        '• beatport.com/genre/{genre}/top-100\n' +
        '• beatport.com/genre/{genre}/new-releases\n' +
        '• beatport.com/genre/{genre}/{id}/tracks\n' +
        '• beatport.com/label/{label}/releases\n' +
        '• beatport.com/artist/{artist}/tracks'
      );
    }

    const tracksPerPage = firstRaw.length;
    let   allRaw        = firstRaw.map((t, idx) => ({ raw: t, globalIdx: idx, page: 1 }));

    const baseUrl    = location.href.split('?')[0];
    const baseParams = new URLSearchParams(location.search);
    // Genre/tracks supports up to 150 per page — maximise each fetch so
    // 2 pages → 300 tracks, 4 pages → 600 tracks, etc.
    if (isGenreTracks && maxPages > 1) baseParams.set('per_page', '150');

    for (let page = 2; page <= maxPages; page++) {
      baseParams.set('page', page);
      const pageRaw = await fetchPageTracks(`${baseUrl}?${baseParams.toString()}`, pageType);
      if (!pageRaw || pageRaw.length === 0) break;
      const offset = tracksPerPage * (page - 1);
      allRaw = allRaw.concat(pageRaw.map((t, idx) => ({ raw: t, globalIdx: offset + idx, page })));
    }

    const tracks = allRaw.map(({ raw, globalIdx, page }) =>
      normTrack(raw, globalIdx, page, pageType)
    );

    return { tracks, pageType, pages: maxPages, url: location.href };
  }

  // ── DOM scraping for genre/tracks (data not in __NEXT_DATA__) ───────────────
  async function scrapeGenreTracksDOM(maxPages, pageType) {
    // Page 1: current live document
    const page1 = scrapeTracksFromDoc(document, 0, 1, pageType);
    if (!page1.length) throw new Error(
      'No tracks found in page DOM.\nMake sure you are on a Beatport genre/tracks page\n' +
      '(e.g. beatport.com/genre/amapiano/98/tracks) and the page has fully loaded.'
    );

    let all = page1;
    const baseParams = new URLSearchParams(location.search);
    baseParams.delete('page');

    for (let page = 2; page <= maxPages; page++) {
      baseParams.set('page', page);
      const url = `${location.pathname}?${baseParams.toString()}`;
      let html;
      try {
        const res = await fetch(url, { credentials: 'include' });
        if (!res.ok) break;
        html = await res.text();
      } catch { break; }
      const doc = new DOMParser().parseFromString(html, 'text/html');
      const batch = scrapeTracksFromDoc(doc, all.length, page, pageType);
      if (!batch.length) break;
      all = all.concat(batch);
    }

    return { tracks: all, pageType, pages: maxPages, url: location.href };
  }

  // Parse tracks from a DOM Document (live or DOMParser-built from fetched HTML).
  //
  // Beatport renders genre/tracks as a table with 6 columns per row:
  //   [0] artwork   [1] title+artists   [2] label   [3] genre+BPM-Key   [4] date   [5] cart
  //
  // The separator between BPM and key is a plain hyphen: "113 BPM - Bb Minor"
  // The date cell contains a bare ISO date: "2026-06-27"
  // We anchor on these exact cell positions — no fragile class names needed.
  function scrapeTracksFromDoc(doc, globalOffset, page, pageType) {
    const results = [];

    // Find table rows that contain a track link — works for both <tr> and role="row"
    const allRows = [
      ...doc.querySelectorAll('table tr'),
      ...doc.querySelectorAll('[role="row"]'),
    ];
    const seen = new Set();

    for (const row of allRows) {
      const cells = [...row.querySelectorAll('td, [role="cell"]')];
      if (cells.length < 5) continue;

      // Cell [1]: track title link + artist links
      const titleCell  = cells[1];
      const trackLink  = titleCell?.querySelector('a[href*="/track/"]');
      if (!trackLink) continue;

      const hrefM = (trackLink.getAttribute('href') || '').match(/\/track\/([^/?#]+)\/(\d+)/);
      if (!hrefM) continue;
      const trackId = hrefM[2];
      if (seen.has(trackId)) continue;
      seen.add(trackId);

      const slug  = hrefM[1];
      const title = trackLink.textContent.trim();
      if (!title) continue;

      const artistLinks = [...titleCell.querySelectorAll('a[href*="/artist/"]')];
      const artist = artistLinks.map(a => a.textContent.trim()).filter(Boolean).join(', ');

      // Cell [2]: label
      const label = cells[2]?.querySelector('a[href*="/label/"]')?.textContent.trim() || '';

      // Cell [3]: "Amapiano 143 BPM - Bb Minor"
      const bpmCellText = cells[3]?.textContent || '';
      const bpmM  = bpmCellText.match(/(\d{2,3})\s*BPM/i);
      const bpm   = bpmM ? parseInt(bpmM[1]) : 0;
      const keyM  = bpmCellText.match(/BPM\s*-\s*(.+)/i);
      const key   = keyM ? keyM[1].trim() : '';
      const genre = cells[3]?.querySelector('a[href*="/genre/"]')?.textContent.trim() || '';

      // Cell [4]: "2026-06-27"
      const releaseDate = (cells[4]?.textContent || '').trim().match(/20\d{2}-\d{2}-\d{2}/)?.[0] || '';
      const ageDays = releaseDate
        ? Math.max(0, Math.floor((Date.now() - Date.parse(releaseDate)) / 86400000))
        : 999;

      const globalIdx = globalOffset + results.length;
      const rank      = globalIdx + 1;
      const gemScore  = calcGemScore(rank, ageDays, page, pageType);

      results.push({
        title,
        artist,
        bpm,
        key,
        camelot:     '',   // resolved by setBuilder via toCamelot(key)
        genre,
        label,
        trackId:     String(trackId),
        beatportUrl: `https://www.beatport.com/track/${slug}/${trackId}`,
        releaseDate,
        ageDays,
        rank,
        source:      'beatport',
        sourcePage:  page,
        gemScore,
        isNewRelease: ageDays <= 90,
      });
    }

    return results;
  }

  // ── Fetch one additional page and return its raw track array ────────────────
  async function fetchPageTracks(url, pageType) {
    let html;
    try {
      const res = await fetch(url, { credentials: 'include' });
      if (!res.ok) return null;
      html = await res.text();
    } catch { return null; }

    const m = html.match(/<script\s+id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
    if (!m) return null;

    let data;
    try { data = JSON.parse(m[1]); } catch { return null; }

    const queries = data?.props?.pageProps?.dehydratedState?.queries ?? [];
    return findTrackResults(queries, pageType, new URL(url).pathname.toLowerCase());
  }

  // ── Find the track array inside dehydrated queries ───────────────────────────
  // Beatport embeds multiple queries per page (chart widget, featured, similar…).
  // Strategy:
  //   1. Extract numeric ID and path segments from the current URL.
  //   2. Score every query: +2 if its queryKey/queryHash contains the page's numeric ID,
  //      -10 if it looks like a chart/top-100 query (on non-chart pages).
  //   3. Among top-scored queries, pick the LARGEST matching array.
  //   4. Fall back to global largest if nothing scores positively.
  function findTrackResults(queries, pageType, path) {
    const isChartPage = pageType === 'top-100';

    // Extract numeric ID from path, e.g. /genre/amapiano/98/tracks → "98"
    const numId = (path || '').match(/\/(\d{2,})\//)?.[1] || '';
    // Path leaf segments to match, e.g. ["genre","amapiano","98","tracks"]
    const pathSegs = (path || '').split('/').filter(Boolean);

    // Debug: log all query keys so we can diagnose mismatches
    if (typeof console !== 'undefined') {
      console.group('[BeatStats] __NEXT_DATA__ queries on', pageType, path);
      queries.forEach((q, i) => {
        const data = q?.state?.data;
        const counts = [];
        if (Array.isArray(data?.results))            counts.push(`results:${data.results.length}`);
        if (Array.isArray(data?.tracks?.results))    counts.push(`tracks.results:${data.tracks.results.length}`);
        if (Array.isArray(data?.items))              counts.push(`items:${data.items.length}`);
        if (Array.isArray(data?.tracks) && data.tracks?.length) counts.push(`tracks[]:${data.tracks.length}`);
        // Infinite query (useInfiniteQuery): data.pages[N].results
        if (Array.isArray(data?.pages)) {
          data.pages.forEach((pg, pi) => {
            if (Array.isArray(pg?.results)) counts.push(`pages[${pi}].results:${pg.results.length}`);
            if (Array.isArray(pg?.tracks?.results)) counts.push(`pages[${pi}].tracks.results:${pg.tracks.results.length}`);
          });
        }
        console.log(`  [${i}] key=${JSON.stringify(q?.queryKey)} hash=${q?.queryHash} data=[${counts.join(', ')}]`);
      });
      console.groupEnd();
    }

    function scoreQuery(q) {
      const keyStr = JSON.stringify(q?.queryKey ?? '') + (q?.queryHash ?? '');
      const lower  = keyStr.toLowerCase();
      let score = 0;
      // Positive: key contains page's numeric ID (genre ID, label ID, etc.)
      if (numId && keyStr.includes(numId)) score += 2;
      // Positive: key contains a path segment specific to this page type
      if (pageType === 'genre-tracks'  && (lower.includes('/tracks') || lower.includes('tracks'))) score += 1;
      if (pageType === 'new-releases'  && lower.includes('new-release')) score += 1;
      // Negative: looks like an embedded chart/top-100 widget (penalise on non-chart pages)
      if (!isChartPage && (lower.includes('chart') || lower.includes('top-100') || lower.includes('/top/'))) score -= 10;
      return score;
    }

    let best = null, bestScore = -Infinity;

    for (const q of queries) {
      const data = q?.state?.data;
      if (!data) continue;
      const score = scoreQuery(q);

      // Candidate arrays to check — includes infinite-query pages (useInfiniteQuery)
      const candidates = [
        data.results,
        data.tracks?.results,
        data.items,
        data.tracks,
      ];
      // Infinite query: data.pages is an array of page-result objects
      if (Array.isArray(data.pages)) {
        for (const pg of data.pages) {
          candidates.push(pg?.results, pg?.tracks?.results, pg?.items);
        }
      }

      for (const arr of candidates) {
        if (!isTrackArray(arr)) continue;
        if (score > bestScore || (score === bestScore && arr.length > (best?.length ?? 0))) {
          best = arr; bestScore = score;
        } else if (score === bestScore && arr.length > (best?.length ?? 0)) {
          best = arr;
        }
      }
    }

    return best;
  }

  function isTrackArray(arr) {
    return Array.isArray(arr) && arr.length > 0 &&
           (arr[0]?.bpm !== undefined || arr[0]?.artists !== undefined);
  }

  // ── Normalise a single Beatport track object ─────────────────────────────────
  function normTrack(t, globalIdx, page, pageType) {
    const baseName = t.name     || '';
    const mixName  = t.mix_name || '';
    const title = (mixName && mixName !== 'Original Mix')
      ? `${baseName} (${mixName})`
      : baseName;

    const artist = Array.isArray(t.artists)
      ? t.artists.map(a => a.name || '').filter(Boolean).join(', ')
      : (t.artists?.name || '');

    const cn = t.key?.camelot_number;
    const cl = t.key?.camelot_letter?.toUpperCase();
    const camelot = cn && cl ? `${cn}${cl}` : '';

    // Absolute rank across all scraped pages (1-based)
    // genre-tracks pages are sorted by release date so rank = recency order
    const rank = (pageType === 'top-100' || pageType === 'new-releases' || pageType === 'genre-tracks')
      ? globalIdx + 1
      : 0;

    const releaseDate = t.new_release_date || t.publish_date || '';
    const ageDays = releaseDate
      ? Math.max(0, Math.floor((Date.now() - Date.parse(releaseDate)) / 86400000))
      : 999;

    const beatportUrl = (t.slug && t.id)
      ? `https://www.beatport.com/track/${t.slug}/${t.id}`
      : '';

    const gemScore = calcGemScore(rank, ageDays, page, pageType);

    return {
      title,
      artist,
      bpm:         t.bpm       || 0,
      key:         t.key?.name || '',
      camelot,
      genre:       t.genre?.name || '',
      label:       t.label?.name || t.release?.label?.name || '',
      trackId:     String(t.id  || ''),
      beatportUrl,
      releaseDate,
      ageDays,
      rank,
      source:      'beatport',
      sourcePage:  page,
      gemScore,
      isNewRelease: ageDays <= 90,
    };
  }

  // ── Hidden gem score (0–100) ─────────────────────────────────────────────────
  //
  // A "hidden gem" is a track with enough quality to appear on Beatport but
  // not yet overexposed. The deeper the chart rank, the higher the base score.
  //
  // Rank bands (top-100 page type):
  //   1–50   mainstream (everywhere)               base 10
  //   51–100 chart tail (some play, not dominant)  base 30
  //   101–200 page-2 zone (most DJs skip this)     base 55
  //   201–300 page-3 zone (truly underground)      base 70
  //   301+    deep catalogue                        base 80
  //
  // New-releases / label / artist pages: no rank context → base 35.
  //
  // Recency bonus (all page types):
  //   ≤  7 days  +50   brand new — almost nobody has it yet
  //   ≤ 14 days  +40
  //   ≤ 30 days  +28
  //   ≤ 60 days  +16
  //   ≤ 90 days  + 8
  //   > 90 days  + 0
  function calcGemScore(rank, ageDays, page, pageType) {
    let base = 0;

    if (pageType === 'top-100') {
      if      (rank <= 50)  base = 10;
      else if (rank <= 100) base = 30;
      else if (rank <= 200) base = 55;
      else if (rank <= 300) base = 70;
      else                  base = 80;
    } else if (pageType === 'genre-tracks') {
      // /genre/{id}/tracks is sorted by release date (newest first).
      // Every track here is already off the chart radar — strong base.
      base = 55;
    } else {
      base = 35; // new-releases / label / artist — no chart bias
    }

    let recency = 0;
    if      (ageDays <=  7) recency = 50;
    else if (ageDays <= 14) recency = 40;
    else if (ageDays <= 30) recency = 28;
    else if (ageDays <= 60) recency = 16;
    else if (ageDays <= 90) recency =  8;

    return Math.min(100, base + recency);
  }

  // ── BPM+key enrichment via Beatport search (called from background via message) ─
  // Runs inside this Beatport tab so fetch carries browser cookies → no 403.
  // tracks: [{spotifyId, title, artist}]
  // Returns: { [spotifyId]: { bpm, camelot, keyName } }
  async function searchEnrichTracks(tracks) {
    const results = {};
    const CONC    = 3;
    const normStr = s => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

    for (let i = 0; i < tracks.length; i += CONC) {
      await Promise.all(tracks.slice(i, i + CONC).map(async (track) => {
        try {
          const q   = `${track.title} ${track.artist}`.trim().slice(0, 100);
          const url = `https://www.beatport.com/search/tracks?q=${encodeURIComponent(q)}&per_page=5`;
          const res = await fetch(url, { credentials: 'include' });
          if (!res.ok) { console.warn('[BeatStats] search HTTP', res.status, q); return; }
          const html = await res.text();
          const m    = html.match(/<script\s+id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
          if (!m) return;
          const data    = JSON.parse(m[1]);
          const queries = data?.props?.pageProps?.dehydratedState?.queries ?? [];
          let bpTracks  = [];
          for (const qry of queries) {
            const arr = qry?.state?.data?.data;
            if (Array.isArray(arr) && arr.length) { bpTracks = arr; break; }
          }
          if (!bpTracks.length) return;

          const titleN = normStr(track.title);
          const best   =
            bpTracks.find(t => {
              const tN = normStr(t.track_name ?? t.name ?? '');
              return tN && titleN && (tN === titleN || tN.includes(titleN) || titleN.includes(tN));
            }) ?? bpTracks[0];
          if (!best) return;

          const bpm     = typeof best.bpm === 'number' && best.bpm > 0 ? best.bpm : null;
          // Prefer camelot fields directly; fall back to key_name string
          const cn      = best.key?.camelot_number;
          const cl      = best.key?.camelot_letter?.toUpperCase();
          const camelot = cn && cl ? `${cn}${cl}` : null;
          const keyName = best.key_name ?? best.key?.name ?? null;

          if (bpm || camelot) {
            results[track.spotifyId] = { bpm, camelot, keyName };
            console.log('[BeatStats] search enriched', track.title, '→ bpm:', bpm, 'camelot:', camelot);
          }
        } catch (e) {
          console.warn('[BeatStats] search enrich error for', track.title, ':', e.message);
        }
      }));
      if (i + CONC < tracks.length) await new Promise(r => setTimeout(r, 150));
    }
    return results;
  }

})();
