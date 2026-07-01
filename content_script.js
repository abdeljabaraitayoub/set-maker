/**
 * content_script.js — runs on every BeatStats page.
 *
 * DOM investigation results (2026-06):
 *  • BeatStats is a classic server-rendered site (no __NEXT_DATA__ / Next.js).
 *  • List page  (/tracks/home/list)  → #content-artists, repeated [id="top10artistchart-full"]
 *    Available fields: rank, artist, title, genre, trackId.  NO BPM / KEY.
 *  • Detail page (/track/track/{id}) → #track-boxes divs, span.tracktexta + span.tracktextb
 *    Available fields: BPM, KEY (format "9B - G Major"), LENGTH, RELEASED, GENRE, LABEL.
 *
 * Strategy: scrape the list page, then fetch each detail page in parallel (8 concurrent)
 * to enrich with BPM/key before returning to the popup.
 */
(function () {
  'use strict';

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg.action === 'GET_TRACKS') {
      scrapeTracks().then(sendResponse).catch(e => sendResponse({ tracks: [], error: e.message }));
      return true; // keep channel open for async response
    }
    if (msg.action === 'PING') {
      sendResponse({ ok: true });
    }
    return true;
  });

  // ── Main scraper (async) ─────────────────────────────────────────────────────
  async function scrapeTracks() {
    const basic = scrapeListPage();

    if (basic.length > 0) {
      await enrichWithBpmKey(basic);
      return { tracks: basic, url: location.href };
    }

    // Fallback: already on a detail page
    const detail = scrapeDetailPage(document);
    if (detail) return { tracks: [detail], url: location.href };

    return { tracks: [], url: location.href };
  }

  // ── List page scraper ────────────────────────────────────────────────────────
  // BeatStats reuses the same IDs per track entry (invalid HTML, but
  // querySelectorAll('[id="…"]') selects all of them by attribute value).
  function scrapeListPage() {
    const container = document.querySelector('#content-artists');
    if (!container) return [];

    const tracks   = [];
    const fullDivs = container.querySelectorAll('[id="top10artistchart-full"]');

    fullDivs.forEach((div, i) => {
      const linkEl  = div.querySelector('a[href*="/track/track/"]');
      const trackId = linkEl?.href.match(/\/track\/track\/(\d+)/)?.[1] || null;

      // Rank: first text node of the number div (avoids arrow-image text)
      const rankEl   = div.querySelector('[id="top10artistchart-number"]');
      const rankText = rankEl?.firstChild?.textContent?.trim() || '';
      const rank     = parseInt(rankText, 10) || (i + 1);

      const artist = div.querySelector('[id="top10trackchart-artistname"]')?.textContent?.trim() || '';
      const title  = div.querySelector('[id="top10trackchart-title"] strong')?.textContent?.trim() || '';
      const genre  = div.querySelector('[id="genreplacement"] .curved-box')?.textContent?.trim() || '';
      const beatportUrl = div.querySelector('a[href*="beatport.com/track/"]')?.href || '';

      if (title && trackId) {
        tracks.push({ title, artist, rank, genre, trackId, beatportUrl, bpm: 0, key: '', camelot: '', label: '' });
      }
    });

    return tracks;
  }

  // ── BPM/Key enrichment ───────────────────────────────────────────────────────
  // Fetches each individual track detail page with up to 8 concurrent requests,
  // then parses the #track-boxes elements to extract BPM and KEY.
  async function enrichWithBpmKey(tracks) {
    const CONCURRENCY = 8;
    for (let i = 0; i < tracks.length; i += CONCURRENCY) {
      const batch = tracks.slice(i, i + CONCURRENCY);
      await Promise.all(batch.map(async (track) => {
        try {
          const res = await fetch(`/track/track/${track.trackId}`, { credentials: 'include' });
          if (!res.ok) return;
          const html = await res.text();
          const doc  = new DOMParser().parseFromString(html, 'text/html');
          parseTrackBoxes(doc, track);
        } catch { /* skip silently */ }
      }));
    }
  }

  // ── Detail page scraper (when already on /track/track/{id}) ─────────────────
  function scrapeDetailPage(doc) {
    if (!doc.querySelector('#track-boxes')) return null;
    const track = { title: '', artist: '', bpm: 0, key: '', camelot: '', label: '', genre: '', rank: 1 };
    track.artist = doc.querySelector('[id="top10trackchart-artistname"]')?.textContent?.trim() || '';
    track.title  = doc.querySelector('[id="top10trackchart-title"] strong')?.textContent?.trim() || '';
    parseTrackBoxes(doc, track);
    return track.title ? track : null;
  }

  // ── Parse #track-boxes ───────────────────────────────────────────────────────
  // Structure: <div id="track-boxes">
  //              <span class="tracktexta">BPM</span><br>
  //              <span class="tracktextb">123</span>
  //            </div>
  // KEY value format: "9B - G Major"  →  camelot = "9B"
  function parseTrackBoxes(doc, target) {
    doc.querySelectorAll('#track-boxes').forEach(box => {
      const label = box.querySelector('.tracktexta')?.textContent?.trim();
      const value = box.querySelector('.tracktextb')?.textContent?.trim() || '';
      switch (label) {
        case 'BPM':
          target.bpm = parseFloat(value) || 0;
          break;
        case 'KEY': {
          target.key = value;
          const m = value.match(/^(\d{1,2}[AB])/i);
          target.camelot = m ? m[1].toUpperCase() : '';
          break;
        }
        case 'LABEL':
          target.label = value;
          break;
        case 'GENRE':
          if (!target.genre) target.genre = value;
          break;
      }
    });
  }
})();
