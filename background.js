/**
 * background.js — Service Worker (Manifest V3)
 *
 * Handles:
 *  • Spotify PKCE OAuth flow via chrome.identity.launchWebAuthFlow
 *  • Token refresh
 *  • Playlist creation (search + add tracks)
 */
'use strict';

import { toCamelot } from './lib/camelot.js';

const SCOPES = 'playlist-modify-public playlist-modify-private user-read-private';

// ── PKCE helpers ──────────────────────────────────────────────────────────────
async function generateVerifier() {
  const buf = new Uint8Array(32);
  crypto.getRandomValues(buf);
  return base64url(buf);
}

async function generateChallenge(verifier) {
  const data   = new TextEncoder().encode(verifier);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return base64url(new Uint8Array(digest));
}

function base64url(buf) {
  return btoa(String.fromCharCode(...buf))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// ── Message dispatcher ────────────────────────────────────────────────────────
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.action === 'SPOTIFY_AUTH')            handleAuth(msg.clientId).then(sendResponse).catch(e => sendResponse({ error: e.message }));
  if (msg.action === 'SPOTIFY_STATUS')          getStatus().then(sendResponse).catch(e => sendResponse({ error: e.message }));
  if (msg.action === 'SPOTIFY_LOGOUT')          logout().then(sendResponse).catch(e => sendResponse({ error: e.message }));
  if (msg.action === 'SPOTIFY_CREATE_PLAYLIST') createPlaylist(msg.data).then(sendResponse).catch(e => sendResponse({ error: e.message }));
  if (msg.action === 'SPOTIFY_ENRICH_TRACKS')  enrichTracks(msg.tracks, msg.preferExtended).then(sendResponse).catch(e => sendResponse({ error: e.message }));
  if (msg.action === 'SPOTIFY_GET_PLAYLIST')   getSpotifyPlaylist(msg.playlistUrl).then(sendResponse).catch(e => sendResponse({ error: e.message }));
  // Deezer
  if (msg.action === 'DEEZER_AUTH')            handleDeezerAuth().then(sendResponse).catch(e => sendResponse({ error: e.message }));
  if (msg.action === 'DEEZER_STATUS')          getDeezerStatus().then(sendResponse).catch(e => sendResponse({ error: e.message }));
  if (msg.action === 'DEEZER_LOGOUT')          deezerLogout().then(sendResponse).catch(e => sendResponse({ error: e.message }));
  if (msg.action === 'DEEZER_CREATE_PLAYLIST') createDeezerPlaylist(msg.data).then(sendResponse).catch(e => sendResponse({ error: e.message }));
  if (msg.action === 'DEEZER_RADIO_DISCOVER') {
    console.log('[BS] ─── DISCOVERY START ───', { seed: msg.seed, depth: msg.depth, maxTracks: msg.maxTracks });
    discoverFromRadio(msg.seed, msg.depth, msg.maxTracks)
      .then(async result => {
        console.log('[BS-DISCOVER] raw result:', result.total, 'tracks, hops:', result.hops,
          '| seed:', result.seedTitle, '–', result.seedArtist,
          result.fallback ? '⚠ fallback=true' : '');
        if (result.tracks?.length) {
          // Step 1 — Beatport search-page scrape: BPM + Camelot key (no auth needed).
          console.log('[BS-STEP1] Beatport search enrichment starting for', result.tracks.length, 'tracks');
          result.tracks = await enrichTracksViaBeatportSearch(result.tracks).catch(e => {
            console.warn('[BS-STEP1] enrichTracksViaBeatportSearch threw:', e.message);
            return result.tracks;
          });
          const bpBpm = result.tracks.filter(t => t.bpm).length;
          const bpKey = result.tracks.filter(t => t.camelot).length;
          console.log('[BS-STEP1] Beatport done — BPM:', bpBpm + '/' + result.tracks.length,
            '| camelot:', bpKey + '/' + result.tracks.length);

          // Step 2 — Spotify: energy / danceability / popularity.
          // Audio features (BPM+key) are blocked for new apps → graceful fallback.
          console.log('[BS-STEP2] Spotify enrichment starting for', result.tracks.length, 'tracks');
          const spResult = await enrichTracks(result.tracks, false).catch(e => {
            console.warn('[BS-STEP2] enrichTracks threw:', e.message);
            return null;
          });
          if (spResult?.tracks) result.tracks = spResult.tracks;
          console.log('[BS-STEP2] Spotify done — audioFeaturesStatus:', spResult?.audioFeaturesStatus ?? 200,
            '| matched:', spResult?.matched ?? '?',
            '| enriched:', spResult?.enrichedCount ?? '?');
        }
        const finalBpm     = result.tracks?.filter(t => t.bpm).length     ?? 0;
        const finalCamelot = result.tracks?.filter(t => t.camelot).length ?? 0;
        console.log('[BS] ─── DISCOVERY DONE ───',
          result.tracks?.length ?? 0, 'tracks returned',
          '| BPM:', finalBpm + '/' + (result.tracks?.length ?? 0),
          '| camelot:', finalCamelot + '/' + (result.tracks?.length ?? 0));
        sendResponse(result);
      })
      .catch(e => {
        console.error('[BS] ─── DISCOVERY ERROR ───', e.message);
        sendResponse({ error: e.message });
      });
  }
  return true;
});

// ── Deezer TONE → Camelot key ─────────────────────────────────────────────────
// Deezer stores the musical key as a small integer in the TONE field of the GW API.
// The exact mapping is logged below until we see real values and can confirm it.
function deezerToneToKey(tone) {
  if (tone == null || tone === '') return null;
  // If already looks like Camelot (e.g. '8A', '12B'), return as-is
  if (/^\d{1,2}[AB]$/i.test(String(tone))) return String(tone).toUpperCase();
  // Numeric: log it so we can confirm the mapping once we see real values
  const n = Number(tone);
  if (!isNaN(n)) {
    // Deezer TONE 0–23: each value maps to a Camelot position.
    // Even = major (B-side), Odd = minor (A-side).  0=1B,1=1A,2=2B,3=2A,...
    const camelotNum = Math.floor(n / 2) + 1;
    const camelotLet = n % 2 === 0 ? 'B' : 'A';
    if (camelotNum >= 1 && camelotNum <= 12) return `${camelotNum}${camelotLet}`;
  }
  return null;
}

// ── Auth ──────────────────────────────────────────────────────────────────────
async function handleAuth(clientId) {
  if (!clientId) throw new Error('Spotify Client ID not set. Open extension Options first.');

  const verifier   = await generateVerifier();
  const challenge  = await generateChallenge(verifier);
  const redirectUri = chrome.identity.getRedirectURL();

  const authUrl = 'https://accounts.spotify.com/authorize?' + new URLSearchParams({
    client_id:             clientId,
    response_type:         'code',
    redirect_uri:          redirectUri,
    scope:                 SCOPES,
    code_challenge_method: 'S256',
    code_challenge:        challenge,
  });

  const responseUrl = await chrome.identity.launchWebAuthFlow({ url: authUrl, interactive: true });
  const code = new URL(responseUrl).searchParams.get('code');
  if (!code) throw new Error('No authorisation code received from Spotify.');

  const tokenRes = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type:    'authorization_code',
      code,
      redirect_uri:  redirectUri,
      client_id:     clientId,
      code_verifier: verifier,
    }),
  });

  const tokens = await tokenRes.json();
  if (tokens.error) throw new Error(tokens.error_description || tokens.error);

  await chrome.storage.local.set({
    spotify_access_token:  tokens.access_token,
    spotify_refresh_token: tokens.refresh_token,
    spotify_expiry:        Date.now() + tokens.expires_in * 1000,
    spotify_client_id:     clientId,
  });

  return { success: true };
}

async function getStatus() {
  const { spotify_access_token } = await chrome.storage.local.get('spotify_access_token');
  return { authenticated: !!spotify_access_token };
}

async function logout() {
  await chrome.storage.local.remove(['spotify_access_token', 'spotify_refresh_token', 'spotify_expiry']);
  return { success: true };
}

// ── Token management ──────────────────────────────────────────────────────────
async function getToken() {
  const stored = await chrome.storage.local.get(['spotify_access_token', 'spotify_refresh_token', 'spotify_expiry']);
  if (!stored.spotify_access_token) throw new Error('Not authenticated. Connect Spotify first.');

  // Refresh 5 minutes before expiry
  if (Date.now() > stored.spotify_expiry - 300_000) {
    const { spotify_client_id } = await chrome.storage.local.get('spotify_client_id');
    const refreshRes = await fetch('https://accounts.spotify.com/api/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type:    'refresh_token',
        refresh_token: stored.spotify_refresh_token,
        client_id:     spotify_client_id || '',
      }),
    });
    const tokens = await refreshRes.json();
    if (tokens.error) {
      // Refresh failed — token is dead. Force re-auth.
      await chrome.storage.local.remove(['spotify_access_token', 'spotify_refresh_token', 'spotify_expiry']);
      throw new Error('Spotify session expired. Please reconnect Spotify (click the Spotify button).');
    }
    await chrome.storage.local.set({
      spotify_access_token: tokens.access_token,
      spotify_expiry:       Date.now() + tokens.expires_in * 1000,
    });
    return tokens.access_token;
  }

  return stored.spotify_access_token;
}

// ── Spotify audio-features enrichment ────────────────────────────────────────────────

// Spotify pitch class (0-11) × mode (0=minor, 1=major) → Camelot wheel key
const SPOTIFY_TO_CAMELOT = [
  // minor (mode=0): C  C#   D   D#   E    F   F#   G   G#   A   A#   B
  ['5A','12A','7A','2A','9A','4A','11A','6A','1A','8A','3A','10A'],
  // major (mode=1): C  C#   D   D#   E    F   F#   G   G#   A   A#   B
  ['8B', '3B','10B','5B','12B','7B','2B', '9B','4B','11B','6B','1B'],
];

/**
 * Enrich tracks with BPM and Camelot key by fetching Beatport's public search
 * page HTML and parsing __NEXT_DATA__ — same technique as beatport_content.js.
 * No API key, no auth, no Beatport tab needed.
 */

async function enrichTracks(tracks, preferExtended = false) {
  const token   = await getToken();
  const headers = { Authorization: `Bearer ${token}` };

  // Step 1 — resolve Spotify IDs by searching (5 concurrent to avoid rate-limits)
  const pool = tracks.map(t => ({ ...t }));
  const CONC = 5;
  for (let i = 0; i < pool.length; i += CONC) {
    await Promise.all(
      pool.slice(i, i + CONC).map(async (track, offset) => {
        const match = await spotifySearch(track, headers, preferExtended);
        if (match) {
          pool[i + offset].spotifyId         = match.id;
          pool[i + offset].spotifyUri        = match.uri;
          pool[i + offset].spotifyPopularity = match.popularity;
          pool[i + offset].previewUrl        = match.previewUrl;
        }
      })
    );
  }

  const matched = pool.filter(t => t.spotifyId);
  console.log(`[enrichTracks] Matched ${matched.length}/${pool.length} tracks on Spotify`);
  pool.forEach(t => {
    if (!t.spotifyId) console.warn(`  ✗ unmatched: "${t.title}" by "${t.artist}"`);
  });

  const ids = pool.map(t => t.spotifyId).filter(Boolean);
  if (!ids.length) return { tracks: pool, available: false, error: 'No tracks could be matched on Spotify.' };

  // Step 2 — batch-fetch audio features (max 100 per request)
  const featureMap = {};
  for (let i = 0; i < ids.length; i += 100) {
    const res = await fetch(
      `https://api.spotify.com/v1/audio-features?ids=${ids.slice(i, i + 100).join(',')}`,
      { headers }
    );
    if (res.status === 403 || res.status === 401) {
      // Audio features restricted — apps created after Nov 2024 need Extended Access.
      // Fix: go to https://developer.spotify.com/dashboard → your app → Edit → Request Extended Quota
      console.warn(
        `[BeatStats] Spotify /v1/audio-features → HTTP ${res.status}.`,
        res.status === 403
          ? 'Your Spotify Developer app does not have Extended Access. ' +
            'Visit https://developer.spotify.com/dashboard, open your app, ' +
            'click Edit → Request Extended Quota Mode to unlock audio features.'
          : 'Token expired or invalid — try re-authenticating.'
      );
      return { tracks: pool, available: false, usedPopularity: true,
               matched: ids.length, enrichedCount: 0,
               audioFeaturesStatus: res.status };
    }
    const data = await res.json();
    (data.audio_features || []).forEach(f => { if (f) featureMap[f.id] = f; });
  }

  // Step 3 — merge features back onto tracks
  let enrichedCount = 0;
  const enriched = pool.map(t => {
    const f = featureMap[t.spotifyId];
    if (!f) return t;
    enrichedCount++;
    const camelot = (f.key >= 0 && f.mode != null) ? (SPOTIFY_TO_CAMELOT[f.mode]?.[f.key] ?? null) : null;
    return {
      ...t,
      bpm:          Math.round(f.tempo),
      key:          camelot,
      camelot:      camelot,
      energy:       f.energy,
      danceability: f.danceability,
      valence:      f.valence,
      spotifyTempo: f.tempo,
    };
  });

  return { tracks: enriched, available: true, matched: ids.length, enrichedCount };
}

// ── Import tracks from a Spotify playlist ────────────────────────────────────
/**
 * Fetches all tracks from a Spotify playlist URL / URI / ID, then enriches
 * them with BPM + Camelot key using two strategies in order:
 *
 *  1. Spotify /v1/audio-features (exact IDs — no search needed, instant batch).
 *     Requires Extended Access on the Spotify Developer app.  If the endpoint
 *     returns 403 this step is skipped gracefully.
 *  2. Beatport search-page scraping for any tracks still missing BPM / key
 *     after step 1 (covers tracks that are on Beatport but not on Spotify
 *     audio-features due to access tier).
 *
 * Accepts any of:
 *   https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M
 *   spotify:playlist:37i9dQZF1DXcBWIGoYBM5M
 *   37i9dQZF1DXcBWIGoYBM5M
 */
async function getSpotifyPlaylist(playlistUrl) {
  const token   = await getToken();
  const headers = { Authorization: `Bearer ${token}` };

  // ── Extract playlist ID ───────────────────────────────────────────────────
  let playlistId = (playlistUrl || '').trim();
  const urlMatch = playlistId.match(/playlist[/:]([A-Za-z0-9]+)/);
  if (urlMatch) playlistId = urlMatch[1];
  if (!/^[A-Za-z0-9]{10,}$/.test(playlistId))
    throw new Error('Could not parse a valid Spotify playlist ID from the input.');

  // ── Fetch playlist metadata (name) ───────────────────────────────────────
  const metaRes = await fetch(`https://api.spotify.com/v1/playlists/${playlistId}?fields=name,tracks.total`, { headers });
  if (!metaRes.ok) {
    const err = await metaRes.json().catch(() => ({}));
    throw new Error(err.error?.message || `Spotify API error ${metaRes.status}`);
  }
  const meta = await metaRes.json();

  // ── Paginate track list (100 per request) ────────────────────────────────
  const tracks = [];
  const fields  = 'items(track(id,name,artists(name),uri,popularity,album(name,release_date))),next';
  let   nextUrl = `https://api.spotify.com/v1/playlists/${playlistId}/tracks?limit=100&fields=${encodeURIComponent(fields)}`;

  while (nextUrl) {
    const res = await fetch(nextUrl, { headers });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error?.message || `Spotify API error ${res.status}`);
    }
    const data = await res.json();
    for (const item of (data.items || [])) {
      const t = item?.track;
      if (!t || !t.id) continue; // skip local files (id is null)
      tracks.push({
        title:             t.name,
        artist:            (t.artists || []).map(a => a.name).join(', ').toUpperCase(),
        spotifyId:         t.id,
        spotifyUri:        t.uri,
        spotifyPopularity: t.popularity ?? null,
        releaseDate:       t.album?.release_date ?? null,
        albumName:         t.album?.name ?? null,
        source:            'spotify-playlist',
      });
    }
    nextUrl = data.next || null;
  }

  if (!tracks.length) throw new Error('Playlist is empty or contains no accessible tracks.');
  console.log(`[BS-SP-PL] Fetched ${tracks.length} tracks from playlist "${meta.name}"`);

  // ── Step 1: Spotify audio features (exact IDs — no search step needed) ───
  // We already have spotifyId for every track, so we skip the expensive search
  // and go straight to the batch audio-features endpoint.
  const spotifyIds = tracks.map(t => t.spotifyId);
  const featureMap = {};
  let audioFeaturesBlocked = false;

  for (let i = 0; i < spotifyIds.length; i += 100) {
    const afRes = await fetch(
      `https://api.spotify.com/v1/audio-features?ids=${spotifyIds.slice(i, i + 100).join(',')}`,
      { headers }
    );
    if (afRes.status === 403 || afRes.status === 401) {
      console.warn(`[BS-SP-PL] Spotify audio-features returned ${afRes.status} — Extended Access not enabled on this app.`);
      audioFeaturesBlocked = true;
      break;
    }
    const afData = await afRes.json();
    (afData.audio_features || []).forEach(f => { if (f) featureMap[f.id] = f; });
  }

  let spotifyEnrichedCount = 0;
  if (!audioFeaturesBlocked) {
    for (const t of tracks) {
      const f = featureMap[t.spotifyId];
      if (!f) continue;
      spotifyEnrichedCount++;
      const camelot = (f.key >= 0 && f.mode != null)
        ? (SPOTIFY_TO_CAMELOT[f.mode]?.[f.key] ?? null) : null;
      t.bpm          = Math.round(f.tempo);
      t.key          = camelot;
      t.camelot      = camelot;
      t.energy       = f.energy;
      t.danceability = f.danceability;
      t.valence      = f.valence;
      t.spotifyTempo = f.tempo;
    }
    console.log(`[BS-SP-PL] Spotify audio features: ${spotifyEnrichedCount}/${tracks.length} enriched`);
  }

  // ── Step 2: SongBPM enrichment ────────────────────────────────────────────
  // Spotify-backed BPM + key database; groups by artist slug so only one HTTP
  // request per distinct first-artist.  Best coverage for Spotify-sourced playlists.
  const afterSpotifyAF = tracks.filter(t => !t.bpm || !t.camelot);
  if (afterSpotifyAF.length > 0) {
    console.log(`[BS-SP-PL] SongBPM enrichment for ${afterSpotifyAF.length} tracks missing BPM/key…`);
    const sbpmEnriched = await enrichTracksWithSongBPM(afterSpotifyAF);
    const sbpmMap = new Map(sbpmEnriched.map(t => [t.spotifyId, t]));
    for (const t of tracks) {
      const e = sbpmMap.get(t.spotifyId);
      if (!e) continue;
      if (e.bpm     && !t.bpm)     t.bpm     = e.bpm;
      if (e.camelot && !t.camelot) { t.key = e.camelot; t.camelot = e.camelot; }
    }
  }

  // ── Step 3: Beatport content-script tab enrichment ───────────────────────
  // Route searches through an open Beatport tab so requests carry browser
  // cookies and bypass Cloudflare (service-worker fetches to beatport.com/search
  // return 403 without them).  Silently skips if no Beatport tab is open.
  const afterSpotify = tracks.filter(t => !t.bpm || !t.camelot);
  if (afterSpotify.length > 0) {
    console.log(`[BS-SP-PL] Beatport tab enrichment for ${afterSpotify.length} tracks missing BPM/key…`);
    const tabEnriched = await enrichTracksViaBeatportTab(afterSpotify);
    const tabMap = new Map(tabEnriched.map(t => [t.spotifyId, t]));
    for (const t of tracks) {
      const e = tabMap.get(t.spotifyId);
      if (!e) continue;
      if (e.bpm     && !t.bpm)     t.bpm     = e.bpm;
      if (e.camelot && !t.camelot) { t.key = e.camelot; t.camelot = e.camelot; }
    }
  }

  const gotBpm     = tracks.filter(t => t.bpm).length;
  const gotCamelot = tracks.filter(t => t.camelot).length;
  console.log(`[BS-SP-PL] Final — BPM: ${gotBpm}/${tracks.length} | camelot: ${gotCamelot}/${tracks.length}`);

  return {
    tracks,
    playlistName:  meta.name,
    total:         tracks.length,
    gotBpm,
    gotCamelot,
    audioFeaturesBlocked,
  };
}

// ── Playlist creation ─────────────────────────────────────────────────────────────────────────
async function createPlaylist({ tracks, playlistName, playlistPrefix, preferExtended = false }) {
  const token   = await getToken();
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

  // Build the final name: "Prefix — Set name"
  // Spotify has no folder API, so the prefix groups sets alphabetically in the library.
  const prefix   = (playlistPrefix || '').trim();
  const setName  = (playlistName  || 'Set 1').trim();
  const fullName = prefix ? `${prefix} — ${setName}` : setName;

  // Get current user
  const me = await (await fetch('https://api.spotify.com/v1/me', { headers })).json();

  // Create the playlist
  const pl = await (await fetch(`https://api.spotify.com/v1/users/${me.id}/playlists`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      name: fullName,
      description: `BeatStats Set Builder · ${prefix || 'Generated set'} · ${new Date().toLocaleDateString()}`,
      public: true,
    }),
  })).json();

  // Resolve URIs — reuse spotifyUri already on the track (from enrichment),
  // only fall back to a live search if the track wasn't previously enriched.
  const uris          = [];
  const notFound      = [];
  const debugSearched = []; // returned to popup for debugging

  for (const t of tracks) {
    if (t.spotifyUri) {
      console.log(`[createPlaylist] reusing cached URI for "${t.title}"`);
      debugSearched.push(`[cached] "${t.title}" by "${t.artist}"`);
      uris.push(t.spotifyUri);
    } else {
      debugSearched.push(`[search] track:"${t.title}" artist:"${t.artist}"`);
      const match = await spotifySearch(t, headers, preferExtended);
      if (match) uris.push(match.uri);
      else notFound.push(`${t.artist} – ${t.title}`);
    }
  }

  // Add tracks in batches of 100
  for (let i = 0; i < uris.length; i += 100) {
    await fetch(`https://api.spotify.com/v1/playlists/${pl.id}/tracks`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ uris: uris.slice(i, i + 100) }),
    });
  }

  return {
    playlistUrl: pl.external_urls?.spotify,
    added:       uris.length,
    notFound,
    debugSearched,
  };
}

async function spotifySearch(track, headers, preferExtended = false) {
  const label = `[spotifySearch] "${track.title}" by "${track.artist}"`;
  console.group(label);

  // When preferExtended: try a dedicated Extended Mix query first.
  // Strip any existing mix tag from the title before appending.
  if (preferExtended) {
    const baseTitle = track.title.replace(/\s*[\[(]?(extended|ext\.?|radio|original)\s*(mix|edit)?[\])]?\s*$/i, '').trim();
    const qExt = `track:${baseTitle} Extended Mix artist:${track.artist}`;
    console.log('Extended Mix query:', qExt);
    const rExt = await fetch(`https://api.spotify.com/v1/search?q=${encodeURIComponent(qExt)}&type=track&limit=5`, { headers });
    const dExt = await rExt.json();
    // Only accept candidates that actually contain "extended" in the title
    const extItems = (dExt.tracks?.items ?? []).filter(it => /extended/i.test(it.name));
    console.log(`Extended Mix candidates: ${extItems.length}`);
    const mExt = bestMatch({ ...track, title: baseTitle }, extItems);
    if (mExt) {
      console.log('\u2713 Matched Extended Mix:', mExt.name, '\u2014', mExt.artists.map(a=>a.name).join(', '));
      console.groupEnd();
      return { uri: mExt.uri, id: mExt.id, popularity: mExt.popularity ?? null, previewUrl: mExt.preview_url ?? null };
    }
    console.log('No Extended Mix found, falling back to regular search');
  }

  // Search with up to 5 candidates so we can pick the best title match.
  const q1  = `track:${track.title} artist:${track.artist}`;
  console.log('Query 1:', q1);
  const r1  = await fetch(`https://api.spotify.com/v1/search?q=${encodeURIComponent(q1)}&type=track&limit=5`, { headers });
  const d1  = await r1.json();
  console.log('Response 1 status:', r1.status, '| items:', d1.tracks?.items?.length ?? 0, d1.error ? `| ERROR: ${d1.error.message}` : '');
  if (d1.tracks?.items?.length) {
    d1.tracks.items.forEach((it, i) => console.log(`  result[${i}]:`, it.name, '—', it.artists.map(a=>a.name).join(', ')));
  }
  const m1  = bestMatch(track, d1.tracks?.items ?? []);
  if (m1) {
    console.log('✓ Matched (q1):', m1.name, '—', m1.artists.map(a=>a.name).join(', '));
    console.groupEnd();
    return { uri: m1.uri, id: m1.id, popularity: m1.popularity ?? null, previewUrl: m1.preview_url ?? null };
  }

  // Broader fallback — still validate before accepting
  const q2  = `${track.artist} ${track.title}`;
  console.log('Query 2 (fallback):', q2);
  const r2  = await fetch(`https://api.spotify.com/v1/search?q=${encodeURIComponent(q2)}&type=track&limit=5`, { headers });
  const d2  = await r2.json();
  console.log('Response 2 status:', r2.status, '| items:', d2.tracks?.items?.length ?? 0, d2.error ? `| ERROR: ${d2.error.message}` : '');
  if (d2.tracks?.items?.length) {
    d2.tracks.items.forEach((it, i) => console.log(`  result[${i}]:`, it.name, '—', it.artists.map(a=>a.name).join(', ')));
  }
  const m2  = bestMatch(track, d2.tracks?.items ?? []);
  if (m2) {
    console.log('✓ Matched (q2):', m2.name, '—', m2.artists.map(a=>a.name).join(', '));
    console.groupEnd();
    return { uri: m2.uri, id: m2.id, popularity: m2.popularity ?? null, previewUrl: m2.preview_url ?? null };
  }

  console.warn('✗ No match found (both queries rejected)');
  console.groupEnd();
  return null;
}

/**
 * From a list of Spotify search results, return the one whose title and
 * artist are close enough to the original track.  Returns null if nothing
 * passes the similarity threshold, so we never add the wrong song.
 */
function bestMatch(track, items) {
  const normTitle  = norm(track.title);
  const normArtist = norm(track.artist);

  let best = null, bestScore = 0;

  for (const item of items) {
    const sTitle  = titleSimilarity(normTitle,  norm(item.name));
    const sArtist = artistSimilarity(normArtist, item.artists.map(a => norm(a.name)).join(' '));
    const score   = sTitle * 0.7 + sArtist * 0.3;
    console.log(`  score ${score.toFixed(2)} (title=${sTitle.toFixed(2)}, artist=${sArtist.toFixed(2)}) for: "${item.name}" — ${item.artists.map(a=>a.name).join(', ')}`);

    if (score > bestScore) { bestScore = score; best = item; }
  }

  // Require title similarity >= 0.6 to avoid mismatches like "If U Ever" → "If We Ever"
  console.log(`  bestScore=${bestScore.toFixed(2)}, threshold=0.60 → ${bestScore >= 0.6 ? 'ACCEPT' : 'REJECT'}`);
  return bestScore >= 0.6 ? best : null;
}

/** Normalise a string: lowercase, strip punctuation, collapse whitespace. */
function norm(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * Word-overlap similarity (Jaccard) between two normalised title strings.
 * "If U Ever" vs "If We Ever": words = {if,u,ever} vs {if,we,ever} → 2/4 = 0.5 → rejected ✓
 * "Cocky" vs "Cocky": 1/1 = 1.0 → accepted ✓
 */
function titleSimilarity(a, b) {
  const wa = new Set(a.split(' ').filter(Boolean));
  const wb = new Set(b.split(' ').filter(Boolean));
  if (!wa.size || !wb.size) return 0;
  let inter = 0;
  for (const w of wa) if (wb.has(w)) inter++;
  return inter / (wa.size + wb.size - inter); // Jaccard
}

/** Looser check for artist — any shared word counts as a hit. */
function artistSimilarity(a, b) {
  const wa = a.split(' ').filter(Boolean);
  const wb = new Set(b.split(' ').filter(Boolean));
  return wa.some(w => wb.has(w)) ? 1 : 0;
}

// ═══════════════════════════════════════════════════════════════════════════════
// ── DEEZER  (no app registration needed — uses the user's browser session) ────
// ═══════════════════════════════════════════════════════════════════════════════
//
// How it works:
//   1. User opens deezer.com and logs in normally in their browser.
//   2. Extension finds that tab and injects/uses deezer_content.js as a proxy.
//   3. deezer_content.js runs inside the Deezer page context, so all fetch()
//      calls automatically carry the user's session cookies.
//   4. We use Deezer's internal GW API (same one the website uses) to create
//      playlists and the public search API to find tracks.

// ── Enrich tracks via Beatport search-page __NEXT_DATA__ (no auth needed) ────
// Fetches beatport.com/search/tracks?q=… as HTML, parses the embedded Next.js
// server state, and extracts BPM + key.  Works without a Bearer token.
// Field paths confirmed from live page (2026-06):
//   data.props.pageProps.dehydratedState.queries[].state.data.data  (track array)
//   track.track_name, track.bpm, track.key_name  (e.g. "E Major")
async function enrichTracksViaBeatportSearch(tracks) {
  const enriched = tracks.map(t => ({ ...t }));
  const CONC = 4;

  for (let i = 0; i < enriched.length; i += CONC) {
    await Promise.all(
      enriched.slice(i, i + CONC).map(async (track, off) => {
        try {
          const q   = encodeURIComponent(`${track.title} ${track.artist}`);
          const url = `https://www.beatport.com/search/tracks?q=${q}&per_page=5`;
          const res = await fetch(url, { credentials: 'omit' });
          if (!res.ok) { console.warn('[BS-BP-SEARCH] HTTP', res.status, '←', url); return; }

          const html = await res.text();
          const m    = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
          if (!m) { console.warn('[BS-BP-SEARCH] __NEXT_DATA__ not found for', track.title); return; }

          const data    = JSON.parse(m[1]);
          const queries = data?.props?.pageProps?.dehydratedState?.queries ?? [];

          // Find the query that carries the track list (.state.data.data — confirmed path)
          let results = [];
          for (const qry of queries) {
            const arr = qry?.state?.data?.data;
            if (Array.isArray(arr) && arr.length) { results = arr; break; }
          }
          if (!results.length) return;

          const titleN  = norm(track.title);
          const artistN = norm(track.artist);
          const best =
            results.find(r => {
              const rT = norm(r.track_name ?? '');
              const rA = (r.artists ?? []).map(a => norm(a.artist_name ?? '')).join(' ');
              return (rT === titleN || titleN.includes(rT) || rT.includes(titleN)) &&
                     (!artistN || rA.includes(norm(artistN.split(' ')[0])));
            }) ??
            results.find(r => norm(r.track_name ?? '') === titleN);

          if (!best) return;

          const bpm     = typeof best.bpm === 'number' ? best.bpm : null;
          const camelot = toCamelot(best.key_name ?? '');

          if (bpm > 0)  enriched[i + off].bpm     = bpm;
          if (camelot) { enriched[i + off].key     = camelot;
                         enriched[i + off].camelot = camelot; }
          console.log('[BS-BP-SEARCH] ✓', track.artist, '–', track.title,
            '→ bpm:', bpm, 'camelot:', camelot, '| key_name:', best.key_name);
        } catch (e) {
          console.warn('[BS-BP-SEARCH] ✗', track.title, '–', e.message);
        }
      })
    );
    if (i + CONC < enriched.length) await new Promise(r => setTimeout(r, 150));
  }

  const gotBpm     = enriched.filter(t => t.bpm).length;
  const gotCamelot = enriched.filter(t => t.camelot).length;
  console.log('[BS-BP-SEARCH] done — BPM:', gotBpm + '/' + enriched.length,
    '| camelot:', gotCamelot + '/' + enriched.length);
  return enriched;
}

// ── Generic helpers: fetch HTML inside a real browser tab via executeScript ───
// Service-worker requests lack cookies and look like bots → Cloudflare/site 403.
// executeScript runs inside the tab's browsing context (real UA + cookies).

// Returns the first non-extension http/https tab (Beatport preferred for same-origin cookies).
async function findAnyBrowserTab() {
  const tabs = await chrome.tabs.query({ url: ['https://*/*', 'http://*/*'] });
  return tabs.find(t => t.url?.startsWith('https://www.beatport.com'))
      ?? tabs.find(t => t.status === 'complete')
      ?? tabs[0]
      ?? null;
}

// Fetch `url` from within `tabId` using executeScript — returns HTML string or null.
async function fetchHtmlViaTab(tabId, url) {
  try {
    const [inj] = await chrome.scripting.executeScript({
      target: { tabId },
      world:  'ISOLATED',
      func:   async (fetchUrl) => {
        try {
          const r = await fetch(fetchUrl, { credentials: 'include' });
          if (!r.ok) return null;
          return r.text();
        } catch { return null; }
      },
      args: [url],
    });
    return inj?.result ?? null;
  } catch (e) {
    console.warn('[BS-TAB-FETCH] executeScript failed for', url, ':', e.message);
    return null;
  }
}

// ── SongBPM.com enrichment ────────────────────────────────────────────────────
// Data sourced from Spotify — good coverage for any track that has ever been
// on Spotify.  URL structure: songbpm.com/@artist-slug lists all artist tracks
// with BPM + key note inline; individual track pages also expose mode ("minor /
// major") needed for Camelot notation.
// Two-phase strategy:
//   Phase 1: one fetch per distinct first-artist slug → BPM + track hrefs
//   Phase 2: one fetch per track href (concurrency=3) → mode → Camelot
// Falls back to tab-based fetch on 403 (same helper used for Tunebat).

/** Convert SongBPM key note ("F♯/G♭", "G", "C♯") + mode string to Camelot */
function sbpmKeyToCamelot(keyNote, modeStr) {
  if (!keyNote || !modeStr) return null;
  const modeS = /min/i.test(modeStr) ? 'min' : 'maj';
  // Take the first enharmonic spelling (before /) and convert Unicode sharps/flats
  const note = String(keyNote).split('/')[0].trim()
    .replace(/♯/g, '#').replace(/♭/g, 'b');
  return toCamelot(`${note}${modeS}`);
}

async function enrichTracksWithSongBPM(tracks) {
  if (!tracks?.length) return tracks;
  const enriched = tracks.map(t => ({ ...t }));
  const normStr  = s => (s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');

  // Slugify: first artist only (before comma), lower, NFD-normalize to strip diacritics,
  // remove non-alnum, spaces → hyphens  (e.g. "Fernández" → "fernandez")
  const toSlug = raw =>
    String(raw || '').split(/\s*,\s*/)[0].trim()
      .normalize('NFD').replace(/[\u0300-\u036f]/g, '')   // strip diacritics
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, '')
      .replace(/\s+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '');

  let sbpmTabId = null; // set on first 403 — remaining fetches go through a tab

  const fetchHtml = async (url) => {
    if (sbpmTabId) return fetchHtmlViaTab(sbpmTabId, url);
    try {
      const res = await fetch(url, { headers: { Accept: 'text/html' } });
      if (res.status === 403) {
        console.warn('[BS-SBPM] SW fetch 403 — switching to tab');
        const t = await findAnyBrowserTab();
        if (!t) return null;
        sbpmTabId = t.id;
        return fetchHtmlViaTab(sbpmTabId, url);
      }
      return res.ok ? res.text() : null;
    } catch (e) { console.warn('[BS-SBPM] fetch error', url, e.message); return null; }
  };

  // ── Phase 1: artist pages ─────────────────────────────────────────────────
  const bySlug = new Map();
  enriched.forEach((t, i) => {
    if (t.bpm && t.camelot) return; // skip already enriched
    const slug = toSlug(t.artist);
    if (slug) { if (!bySlug.has(slug)) bySlug.set(slug, []); bySlug.get(slug).push(i); }
  });

  const phase2 = []; // { idx, href, keyNote }

  for (const [slug, indices] of bySlug) {
    try {
      const html = await fetchHtml(`https://songbpm.com/@${slug}`);
      if (!html) { console.log('[BS-SBPM] no HTML for artist slug:', slug); continue; }

      // Try __NEXT_DATA__ first — might include mode
      let ndSongs = null;
      const ndM = html.match(/<script[^>]+id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
      if (ndM) {
        try {
          const nd = JSON.parse(ndM[1]);
          const pp = nd?.props?.pageProps;
          ndSongs = pp?.songs ?? pp?.artistSongs ?? pp?.tracks ?? null;
        } catch {}
      }

      for (const idx of indices) {
        const t    = enriched[idx];
        if (t.bpm && t.camelot) continue;
        const tN   = normStr(t.title);

        // ── Try __NEXT_DATA__ song objects ──────────────────────────────────
        if (ndSongs?.length) {
          const s = ndSongs.find(s => {
            const sN = normStr(s.name ?? s.trackName ?? s.title ?? '');
            return sN && tN && (sN === tN || sN.includes(tN) || tN.includes(sN));
          });
          if (s) {
            const bpm   = parseInt(s.bpm ?? s.tempo) || null;
            const keyN  = String(s.key ?? s.keyName ?? s.pitchClass ?? '');
            const modeN = String(s.mode ?? s.modeName ?? '');
            if (bpm  && !enriched[idx].bpm)     enriched[idx].bpm = bpm;
            if (keyN && modeN) {
              const cam = sbpmKeyToCamelot(keyN, modeN);
              if (cam && !enriched[idx].camelot) { enriched[idx].key = cam; enriched[idx].camelot = cam; }
            } else if (keyN && s.url) {
              phase2.push({ idx, href: s.url, keyNote: keyN });
            }
            if (enriched[idx].bpm) {
              console.log('[BS-SBPM] ✓ JSON', t.title, '→ bpm:', enriched[idx].bpm, 'camelot:', enriched[idx].camelot || '?');
            }
            continue;
          }
        }

        // ── Regex: parse link text from artist page HTML ────────────────────
        // Each track link has text like "ARTIST TITLE KEY F♯/G♭ DURATION 3:46 BPM 123"
        // href like "/@@slug/track-slug" or "/@slug/track-slug"
        const hrefRe = /href="(\/@[^"]+)"[^>]*>([\s\S]{1,600}?)<\/a>/gi;
        let matched = false;
        for (const lm of html.matchAll(hrefRe)) {
          const href = lm[1];
          const raw  = lm[2];
          if (!normStr(raw).includes(tN.slice(0, 15))) continue; // quick title check

          const bpmM  = raw.match(/BPM\s*[^\d]*(\d{2,3})/i);
          const keyM  = raw.match(/KEY\s+([\w\u266F\u266D#b]+(?:\/[\w\u266F\u266D#b]+)?)/i);
          const bpm   = bpmM ? parseInt(bpmM[1]) : null;
          const keyN  = keyM ? keyM[1] : null;

          if (bpm && !enriched[idx].bpm) enriched[idx].bpm = bpm;
          if (keyN && !enriched[idx].camelot) phase2.push({ idx, href, keyNote: keyN });
          if (bpm) {
            console.log('[BS-SBPM] ✓ HTML', t.title, '→ bpm:', bpm, 'key?:', keyN || '—');
            matched = true;
          }
          if (matched) break;
        }
      }
    } catch (e) { console.warn('[BS-SBPM] phase1 error for', slug, e.message); }
    await new Promise(r => setTimeout(r, 150));
  }

  // ── Phase 2: individual track pages for mode → Camelot ───────────────────
  const CONC = 3;
  for (let i = 0; i < phase2.length; i += CONC) {
    await Promise.all(phase2.slice(i, i + CONC).map(async ({ idx, href, keyNote }) => {
      try {
        if (enriched[idx].camelot) return;
        const html = await fetchHtml(`https://songbpm.com${href}`);
        if (!html) return;
        const modeM = html.match(/\b(minor|major)\s+mode/i);
        if (!modeM) return;
        const cam = sbpmKeyToCamelot(keyNote, modeM[1]);
        if (cam) { enriched[idx].key = cam; enriched[idx].camelot = cam; }
        console.log('[BS-SBPM] ✓ Camelot', enriched[idx].title, '→', cam);
      } catch {}
    }));
    if (i + CONC < phase2.length) await new Promise(r => setTimeout(r, 150));
  }

  const bpmAdded = enriched.filter((t, i) => t.bpm && !tracks[i].bpm).length;
  const camAdded = enriched.filter((t, i) => t.camelot && !tracks[i].camelot).length;
  console.log(`[BS-SBPM] done — BPM added: ${bpmAdded}/${bySlug.size} artist groups | Camelot added: ${camAdded}`);
  return enriched;
}


// Uses executeScript so it works even for pre-existing tabs (content script
// may not have been injected) — Cloudflare sees a real browser fetch with
// Beatport session cookies → no 403.
async function enrichTracksViaBeatportTab(tracks) {
  let tabId;
  try {
    const tabs = await chrome.tabs.query({ url: 'https://www.beatport.com/*' });
    if (!tabs.length) {
      console.log('[BS-BP-TAB] no open Beatport tab — skipping');
      return tracks;
    }
    tabId = tabs[0].id;
  } catch (e) {
    console.warn('[BS-BP-TAB] tabs.query failed:', e.message);
    return tracks;
  }

  const payload = tracks.map(t => ({ spotifyId: t.spotifyId, title: t.title, artist: t.artist }));

  let raw;
  try {
    const [inj] = await chrome.scripting.executeScript({
      target: { tabId },
      world:  'ISOLATED',
      func: async (trackList) => {
        const results = {};
        const normStr = s => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
        const CONC = 3;
        for (let i = 0; i < trackList.length; i += CONC) {
          await Promise.all(trackList.slice(i, i + CONC).map(async track => {
            try {
              const q   = `${track.title} ${track.artist}`.trim().slice(0, 100);
              const url = `https://www.beatport.com/search/tracks?q=${encodeURIComponent(q)}&per_page=5`;
              const res = await fetch(url, { credentials: 'include' });
              if (!res.ok) return;
              const html = await res.text();
              const m = html.match(/<script[^>]+id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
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
              const best   = bpTracks.find(t => {
                const tN = normStr(t.track_name ?? t.name ?? '');
                return tN && titleN && (tN === titleN || tN.includes(titleN) || titleN.includes(tN));
              }) ?? bpTracks[0];
              if (!best) return;
              const bpm     = typeof best.bpm === 'number' && best.bpm > 0 ? best.bpm : null;
              const cn      = best.key?.camelot_number;
              const cl      = best.key?.camelot_letter?.toUpperCase();
              const camelot = cn && cl ? `${cn}${cl}` : null;
              const keyName = best.key_name ?? best.key?.name ?? null;
              if (bpm || camelot) results[track.spotifyId] = { bpm, camelot, keyName };
            } catch {}
          }));
          if (i + CONC < trackList.length) await new Promise(r => setTimeout(r, 150));
        }
        return results;
      },
      args: [payload],
    });
    raw = inj?.result;
  } catch (e) {
    console.warn('[BS-BP-TAB] executeScript failed:', e.message);
    return tracks;
  }

  if (!raw) return tracks;

  let enrichedCount = 0;
  const result = tracks.map(t => {
    const r = raw[t.spotifyId];
    if (!r) return t;
    const bpm     = r.bpm     || t.bpm;
    const camelot = r.camelot || (r.keyName ? toCamelot(r.keyName) : null) || t.camelot;
    if (bpm !== t.bpm || camelot !== t.camelot) enrichedCount++;
    return { ...t, bpm, camelot, key: camelot || t.key };
  });
  console.log('[BS-BP-TAB] enriched', enrichedCount, '/', tracks.length, 'tracks via executeScript');
  return result;
}

// ── Discover similar tracks directly via Beatport (no auth needed) ────────────
// Sources (5 in parallel for wide BPM coverage):
//   A. Genre top chart       — default ranking, covers mainstream BPM range
//   B. Genre new releases    (sort_by=publish_date desc) — fresh tracks
//   C. Genre hype chart      (sort_by=hype desc) — trending / pre-chart
//   D. Seed artist's tracks  — same sound signature, different songs
//   E. Seed label's tracks   — label-mates share a sonic identity
// All five are parsed from __NEXT_DATA__ so BPM + Camelot are pre-filled.
// Returns the same shape as discoverFromRadio().
async function discoverViaBeatportSimilar(seedQuery, maxTracks = 80) {
  const normQ = seedQuery.trim().slice(0, 120);
  console.log('[BS-BP-SIM] searching seed:', normQ);

  // ── Step 1: resolve seed track ───────────────────────────────────────────────
  const sq   = encodeURIComponent(normQ);
  const sRes = await fetch(`https://www.beatport.com/search/tracks?q=${sq}&per_page=5`, { credentials: 'omit' });
  if (!sRes.ok) throw new Error(`Beatport search HTTP ${sRes.status}`);

  const sHtml = await sRes.text();
  const sM    = sHtml.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
  if (!sM) throw new Error('__NEXT_DATA__ missing on Beatport search page');

  const sData    = JSON.parse(sM[1]);
  const sQueries = sData?.props?.pageProps?.dehydratedState?.queries ?? [];

  let seedTracks = [];
  for (const qry of sQueries) {
    const arr = qry?.state?.data?.data;
    if (Array.isArray(arr) && arr.length) { seedTracks = arr; break; }
  }
  if (!seedTracks.length) throw new Error('Beatport search returned no tracks for: ' + normQ);

  const seed      = seedTracks[0];
  const seedBpm   = typeof seed.bpm === 'number' ? seed.bpm : 0;

  // Genre info
  const genreObj  = seed.genre?.[0] ?? {};
  const genreId   = genreObj.genre_id ?? genreObj.id;
  const genreName = genreObj.genre_name ?? genreObj.name ?? '';
  const genreSlug = (genreObj.slug ?? genreName).toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

  // Artist info (first artist)
  const artistObj  = (seed.artists ?? [])[0] ?? {};
  const artistId   = artistObj.artist_id ?? artistObj.id;
  const artistName = artistObj.artist_name ?? artistObj.name ?? '';
  const artistSlug = (artistObj.slug ?? artistName).toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

  // Label info
  const labelObj  = seed.label ?? seed.release?.label ?? {};
  const labelId   = labelObj.label_id ?? labelObj.id;
  const labelName = labelObj.label_name ?? labelObj.name ?? '';
  const labelSlug = (labelObj.slug ?? labelName).toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

  console.log('[BS-BP-SIM] seed resolved → track:', seed.track_name,
    '| bpm:', seedBpm, '| genre:', genreName + '/' + genreId,
    '| artist:', artistName + '/' + artistId,
    '| label:', labelName + '/' + labelId);

  if (!genreId) throw new Error('Seed track has no genre data');

  // ── Step 2: helper — fetch one Beatport page and extract track array ─────────
  async function fetchBpTracks(url, label) {
    try {
      const r = await fetch(url, { credentials: 'omit' });
      if (!r.ok) { console.warn('[BS-BP-SIM]', label, 'HTTP', r.status); return []; }
      const html = await r.text();
      const m    = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
      if (!m) { console.warn('[BS-BP-SIM]', label, '— no __NEXT_DATA__'); return []; }
      const queries = JSON.parse(m[1])?.props?.pageProps?.dehydratedState?.queries ?? [];
      let best = [];
      for (const qry of queries) {
        const arr = qry?.state?.data?.data ?? qry?.state?.data?.results;
        if (!Array.isArray(arr) || arr.length < 2) continue;
        if (!(arr[0]?.track_name ?? arr[0]?.name)) continue;
        if (arr.length > best.length) best = arr;
      }
      console.log('[BS-BP-SIM]', label, '→', best.length, 'raw tracks');
      return best;
    } catch (e) {
      console.warn('[BS-BP-SIM]', label, 'failed:', e.message);
      return [];
    }
  }

  // ── Step 3: fetch five sources in parallel ───────────────────────────────────
  // Three genre-scoped charts give wide BPM coverage (top, new releases, hype),
  // plus the seed artist and label for same-sound-signature tracks.
  const genreBase      = `https://www.beatport.com/genre/${genreSlug}/${genreId}/tracks`;
  const topChartUrl    = `${genreBase}?per_page=150`;
  const newReleasesUrl = `${genreBase}?sort_by=publish_date%20desc&per_page=150`;
  const hypeUrl        = `${genreBase}?sort_by=hype%20desc&per_page=150`;
  const artistUrl      = artistId ? `https://www.beatport.com/artist/${artistSlug}/${artistId}/tracks?per_page=150` : null;
  const labelUrl       = labelId  ? `https://www.beatport.com/label/${labelSlug}/${labelId}/tracks?per_page=150`   : null;

  const [topRaw, newRaw, hypeRaw, artistRaw, labelRaw] = await Promise.all([
    fetchBpTracks(topChartUrl,    'genre-top'),
    fetchBpTracks(newReleasesUrl, 'genre-new'),
    fetchBpTracks(hypeUrl,        'genre-hype'),
    artistUrl ? fetchBpTracks(artistUrl, 'artist') : Promise.resolve([]),
    labelUrl  ? fetchBpTracks(labelUrl,  'label')  : Promise.resolve([]),
  ]);

  // ── Step 4: merge + dedup by normalised title+artist ─────────────────────────
  const seen   = new Set();
  const merged = [];
  for (const t of [...topRaw, ...newRaw, ...hypeRaw, ...artistRaw, ...labelRaw]) {
    const title  = (t.track_name ?? t.name ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
    const artist = (t.artists ?? []).map(a => (a.artist_name ?? a.name ?? '').toLowerCase()).join(',');
    const key    = `${title}|${artist}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(t);
  }

  // ── Step 5: filter to real tracks + BPM range ────────────────────────────────
  let filtered = merged.filter(t => {
    const hasArtist = (t.artists ?? []).some(a => (a.artist_name ?? a.name ?? '').trim());
    const hasBpm    = typeof t.bpm === 'number' && t.bpm > 0;
    return hasArtist && hasBpm;
  });

  if (seedBpm > 0) {
    const narrow = filtered.filter(t => t.bpm >= seedBpm * 0.82 && t.bpm <= seedBpm * 1.18);
    if (narrow.length >= 10) {
      filtered = narrow;
      console.log('[BS-BP-SIM] BPM filter (', Math.round(seedBpm * 0.82), '–',
        Math.round(seedBpm * 1.18), 'bpm) →', filtered.length, 'tracks');
    } else {
      console.log('[BS-BP-SIM] BPM filter too tight (', narrow.length, 'left) — keeping all', filtered.length);
    }
  }

  if (!filtered.length) throw new Error('No suitable tracks from any source for: ' + normQ);
  console.log('[BS-BP-SIM] merged:', merged.length, 'deduped → filtered:', filtered.length);

  // ── Step 6: normalise ────────────────────────────────────────────────────────
  const tracks = filtered.slice(0, maxTracks).map(t => {
    const kn      = t.key?.camelot_number;
    const kl      = t.key?.camelot_letter;
    const camelot = (kn && kl)
      ? `${kn}${String(kl).toUpperCase()}`
      : toCamelot(t.key_name ?? t.key?.name ?? '') ?? '';
    return {
      title:    t.track_name ?? t.name ?? '',
      artist:   (t.artists ?? []).map(a => a.artist_name ?? a.name ?? '').join(', '),
      bpm:      t.bpm,
      key:      camelot,
      camelot,
      genre:    t.genre?.[0]?.genre_name ?? t.genres?.[0]?.name ?? genreName,
      label:    t.label?.label_name ?? t.release?.label?.name ?? '',
      rank:     null,
      gemScore: 50,
      source:   'beatport-similar',
    };
  });

  const camelotFilled = tracks.filter(t => t.camelot).length;
  console.log('[BS-BP-SIM] done — tracks:', tracks.length,
    '| BPM:', tracks.length + '/' + tracks.length,
    '| camelot:', camelotFilled + '/' + tracks.length);

  return {
    tracks,
    seedTitle:  seed.track_name ?? normQ,
    seedArtist: (seed.artists ?? []).map(a => a.artist_name ?? '').join(', '),
    total:      tracks.length,
    hops:       1,
    fallback:   false,
  };
}




// ── Find or open a deezer.com tab, ensure the content script is injected ──────
async function findOrOpenDeezerTab() {
  const tabs = await chrome.tabs.query({ url: 'https://www.deezer.com/*' });

  let tabId;
  if (tabs.length) {
    tabId = tabs[0].id;
  } else {
    const tab = await chrome.tabs.create({ url: 'https://www.deezer.com', active: true });
    tabId = tab.id;
    await new Promise(resolve => {
      const listener = (id, info) => {
        if (id === tabId && info.status === 'complete') {
          chrome.tabs.onUpdated.removeListener(listener);
          resolve();
        }
      };
      chrome.tabs.onUpdated.addListener(listener);
      setTimeout(resolve, 20_000);
    });
  }

  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ['deezer_content.js'] });
  } catch { /* already injected — tolerate */ }

  return tabId;
}

// ── Send an authenticated fetch through the content-script proxy ──────────────
async function deezerFetch(tabId, url, method = 'GET', body = null, headers = null) {
  const msg = { action: 'DEEZER_FETCH', url, method };
  if (body)    msg.body    = body;
  if (headers) msg.headers = headers;

  let result;
  try {
    result = await chrome.tabs.sendMessage(tabId, msg);
  } catch (e) {
    throw new Error(`Could not reach Deezer tab: ${e.message}`);
  }
  if (result?.error) throw new Error(`Deezer fetch error: ${result.error}`);
  return result.data;
}

// ── Get the GW checkForm token (needed for write operations) ──────────────────
async function getDeezerCheckForm(tabId) {
  const data = await deezerFetch(
    tabId,
    'https://www.deezer.com/ajax/gw-light.php?method=deezer.getUserData&api_version=1.0&api_token=null&input=3'
  );
  if (!data?.results?.checkForm) {
    throw new Error(
      'Not logged into Deezer.\nPlease log in at deezer.com in your browser, then try again.'
    );
  }
  return data.results.checkForm;
}

// ── Auth: open/focus the Deezer tab and verify login ─────────────────────────
async function handleDeezerAuth() {
  const tabId = await findOrOpenDeezerTab();
  await chrome.tabs.update(tabId, { active: true });
  await getDeezerCheckForm(tabId); // throws if not logged in
  return { success: true };
}

async function getDeezerStatus() {
  const tabs = await chrome.tabs.query({ url: 'https://www.deezer.com/*' });
  return { authenticated: tabs.length > 0 };
}

async function deezerLogout() {
  return { success: true };
}

// ── Create playlist and add tracks via content-script proxy ───────────────────
async function createDeezerPlaylist({ tracks, playlistName, playlistPrefix }) {
  const tabId     = await findOrOpenDeezerTab();
  const checkForm = await getDeezerCheckForm(tabId);

  const prefix   = (playlistPrefix || '').trim();
  const setName  = (playlistName   || 'Set 1').trim();
  const fullName = prefix ? `${prefix} — ${setName}` : setName;

  const createData = await deezerFetch(
    tabId,
    `https://www.deezer.com/ajax/gw-light.php?method=playlist.create&api_version=1.0&api_token=${encodeURIComponent(checkForm)}&input=3`,
    'POST',
    JSON.stringify({ title: fullName, description: '', songs: [] }),
    { 'Content-Type': 'text/plain;charset=UTF-8' }
  );
  if (!createData?.results) {
    throw new Error(`Deezer playlist create failed: ${JSON.stringify(createData?.error ?? createData)}`);
  }
  const playlistId = createData.results;

  const foundSongs = []; // [[trackId, "0"], ...]
  const notFound   = [];

  for (const t of tracks) {
    const match = await deezerSearchViaProxy(tabId, t);
    if (match) foundSongs.push([String(match.id), '0']);
    else notFound.push(`${t.artist} – ${t.title}`);
  }

  if (foundSongs.length > 0) {
    await deezerFetch(
      tabId,
      `https://www.deezer.com/ajax/gw-light.php?method=playlist.addSongs&api_version=1.0&api_token=${encodeURIComponent(checkForm)}&input=3`,
      'POST',
      JSON.stringify({ playlist_id: playlistId, songs: foundSongs, offset: -1 }),
      { 'Content-Type': 'text/plain;charset=UTF-8' }
    );
  }

  return {
    playlistUrl: `https://www.deezer.com/playlist/${playlistId}`,
    added:       foundSongs.length,
    notFound,
  };
}

// ── Search for a track via the public Deezer search API ───────────────────────
async function deezerSearchViaProxy(tabId, track) {
  const baseTitle = track.title
    .replace(/\s*\(.*?\)\s*$/g, '')
    .replace(/\s+(Original|Radio|Extended)\s+(Mix|Edit)\s*$/i, '')
    .trim() || track.title;

  const primaryArtist = track.artist.split(',')[0].trim();

  const q1 = `track:"${baseTitle}" artist:"${primaryArtist}"`;
  const d1  = await deezerFetch(tabId,
    `https://api.deezer.com/search/track?q=${encodeURIComponent(q1)}&limit=5`
  );
  const m1  = bestDeezerMatch(baseTitle, primaryArtist, d1?.data ?? []);
  if (m1) return m1;

  const q2 = `${baseTitle} ${primaryArtist}`;
  const d2  = await deezerFetch(tabId,
    `https://api.deezer.com/search/track?q=${encodeURIComponent(q2)}&limit=5`
  );
  return bestDeezerMatch(baseTitle, primaryArtist, d2?.data ?? []);
}

function bestDeezerMatch(baseTitle, primaryArtist, items) {
  const normT = norm(baseTitle);
  const normA = norm(primaryArtist);
  let best = null, bestScore = 0;
  for (const item of items) {
    const sTitle  = titleSimilarity(normT, norm(item.title));
    const sArtist = artistSimilarity(normA, norm(item.artist?.name ?? ''));
    const score   = sTitle * 0.7 + sArtist * 0.3;
    if (score > bestScore) { bestScore = score; best = item; }
  }
  return bestScore >= 0.55 ? best : null;
}

// ── Radio discovery: explore Deezer's station for a seed song ─────────────────
async function discoverFromRadio(seed, depth = 1, maxTracks = 80) {
  const tabId = await findOrOpenDeezerTab();
  const s = String(seed);

  const deezerUrlMatch   = s.match(/deezer\.com\/(?:\w+\/)?track\/(\d+)/);
  const spotifyUrlMatch  = s.match(/spotify\.com\/(?:intl-[^/]+\/)?track\/([A-Za-z0-9]+)/);
  const beatportUrlMatch = s.match(/beatport\.com\/track\/([^/?#]+)\/(\d+)/);

  const seedType = deezerUrlMatch ? 'deezer-url'
                 : spotifyUrlMatch ? 'spotify-url'
                 : beatportUrlMatch ? 'beatport-url'
                 : 'text';
  console.log('[BS-SEED] type:', seedType, '| depth:', depth, '| maxTracks:', maxTracks, '| seed:', s.slice(0, 80));

  // ── Spotify URL: use Spotify's recommendation engine (far better coverage) ─
  if (spotifyUrlMatch) {
    const { spotify_access_token } = await chrome.storage.local.get('spotify_access_token');
    if (!spotify_access_token)
      throw new Error('Connect Spotify first (top-right button) to use Spotify URLs.\nOr paste the song name directly instead.');

    const headers = { Authorization: `Bearer ${spotify_access_token}` };
    const limit   = depth >= 2 ? 100 : 50;

    // Fetch seed track info (required to get name/artist for fallback)
    const seedRes  = await fetch(`https://api.spotify.com/v1/tracks/${spotifyUrlMatch[1]}`, { headers });
    const seedInfo = await safeJson(seedRes);
    if (!seedInfo) throw new Error('Could not load track info from Spotify. Try reconnecting Spotify.');
    if (seedInfo.error) throw new Error(`Spotify: ${seedInfo.error.message}`);

    // Try recommendations API — deprecated for new apps since Nov 2024, may return empty/403
    let recTracks = [];
    try {
      const recRes  = await fetch(`https://api.spotify.com/v1/recommendations?seed_tracks=${spotifyUrlMatch[1]}&limit=${limit}`, { headers });
      const recData = await safeJson(recRes);
      if (recData && !recData.error) recTracks = recData.tracks ?? [];
    } catch { /* recommendations restricted — will fall back below */ }

    if (recTracks.length > 0) {
      // Recommendations available — return them as the pool (tagged SP)
      console.log('[BS-SP-REC] Spotify recommendations: got', recTracks.length, 'tracks');
      return {
        tracks: recTracks.slice(0, maxTracks).map(t => ({
          title:             t.name,
          artist:            t.artists.map(a => a.name).join(', '),
          album:             t.album?.name ?? '',
          bpm:               null,
          key:               null,
          camelot:           null,
          rank:              null,
          gemScore:          50,
          source:            'spotify-radio',
          spotifyId:         t.id,
          spotifyUri:        t.uri,
          spotifyPopularity: t.popularity ?? null,
        })),
        seedTitle:  seedInfo.name ?? '',
        seedArtist: seedInfo.artists?.[0]?.name ?? '',
        total:      Math.min(recTracks.length, maxTracks),
        hops:       depth,
      };
    }

    // Recommendations API restricted — try Beatport similar tracks before Deezer
    console.warn('[BS-SP-REC] Recommendations unavailable (0 tracks); trying Beatport similar tracks for:', seedInfo.name);
    const bpSeedQ = `${seedInfo.artists?.[0]?.name ?? ''} ${seedInfo.name}`.trim();
    try {
      const bpResult = await discoverViaBeatportSimilar(bpSeedQ, maxTracks);
      if (bpResult.tracks.length >= 5) {
        console.log('[BS-SP-REC] Beatport similar tracks found:', bpResult.tracks.length, '— skipping Deezer');
        return bpResult;
      }
      console.warn('[BS-SP-REC] Beatport returned only', bpResult.tracks.length, 'tracks — falling back to Deezer');
    } catch (e) {
      console.warn('[BS-SP-REC] Beatport similar tracks failed:', e.message, '— falling back to Deezer');
    }

    console.warn('[BS-SP-REC] falling back to Deezer radio for:', seedInfo.name);
    const q        = `${seedInfo.artists?.[0]?.name ?? ''} ${seedInfo.name}`.trim().slice(0, 120);
    const dzSearch = await deezerFetch(tabId, `https://api.deezer.com/search/track?q=${encodeURIComponent(q)}&limit=5`);
    const dzCands  = dzSearch?.data ?? [];
    if (!dzCands.length)
      throw new Error(`"${seedInfo.name}" not found on Deezer either. Try pasting the song name directly.`);

    // Re-enter Deezer radio logic with these candidates — track radio, then artist radio
    let seedTrack = null, hop1Tracks = [];
    for (const c of dzCands) {
      let tracks = [];
      const tr = await deezerFetch(tabId, `https://api.deezer.com/track/${c.id}/radio?limit=25`).catch(() => null);
      tracks = tr?.data ?? [];
      if (!tracks.length && c.artist?.id) {
        const ar = await deezerFetch(tabId, `https://api.deezer.com/artist/${c.artist.id}/radio?limit=25`).catch(() => null);
        tracks = ar?.data ?? [];
      }
      if (tracks.length > 0) { seedTrack = c; hop1Tracks = tracks; break; }
    }
    if (!seedTrack) {
      return {
        tracks:     normalizeDeezerTracks(dzCands, maxTracks),
        seedTitle:  seedInfo.name,
        seedArtist: seedInfo.artists?.[0]?.name ?? '',
        total:      Math.min(dzCands.length, maxTracks),
        hops: 0, fallback: true,
      };
    }
    // Reuse hop-2 + dedup logic below by hoisting candidates/seedTrack
    // (fall through to the shared Deezer section)
    return await _deezerRadioHops(tabId, seedTrack, hop1Tracks, depth, maxTracks);
  }

  // ── All other seeds: try Beatport first, then fall back to Deezer radio ─────
  // Beatport discovery is preferred — tracks come pre-enriched with BPM + key,
  // and results are more DJ-relevant than Deezer's general radio stations.

  // For Beatport URLs: use the slug+id directly; for all others: use seed text
  const bpSeedForOther = beatportUrlMatch
    ? `${beatportUrlMatch[1].replace(/-/g, ' ')} ${beatportUrlMatch[2]}`
    : s.slice(0, 120);

  try {
    const bpResult = await discoverViaBeatportSimilar(bpSeedForOther, maxTracks);
    if (bpResult.tracks.length >= 5) {
      console.log('[BS-DZ] Beatport similar tracks found:', bpResult.tracks.length, '— skipping Deezer');
      return bpResult;
    }
    console.warn('[BS-DZ] Beatport returned only', bpResult.tracks.length, 'tracks — trying Deezer');
  } catch (e) {
    console.warn('[BS-DZ] Beatport similar tracks failed:', e.message, '— trying Deezer');
  }

  // Step 1: collect up to 5 Deezer candidate tracks
  let candidates = [];

  if (deezerUrlMatch) {
    const t = await deezerFetch(tabId, `https://api.deezer.com/track/${deezerUrlMatch[1]}`);
    if (!t?.id) throw new Error('Could not load track from Deezer URL.');
    candidates = [t];

  } else if (beatportUrlMatch) {
    const slug = beatportUrlMatch[1].replace(/-/g, ' ');
    const res  = await deezerFetch(tabId, `https://api.deezer.com/search/track?q=${encodeURIComponent(slug.slice(0, 120))}&limit=5`);
    candidates = res?.data ?? [];
    if (!candidates.length)
      throw new Error(`"${slug}" not found on Deezer. Try pasting the song name directly.`);

  } else {
    const res = await deezerFetch(tabId, `https://api.deezer.com/search/track?q=${encodeURIComponent(s.slice(0, 120))}&limit=5`);
    candidates = res?.data ?? [];
    if (!candidates.length) throw new Error(`No Deezer track found for "${seed}".`);
  }

  console.log('[BS-DZ] seed candidates:', candidates.length, '— trying each for radio...');
  // Step 2: try each candidate — track radio first, artist radio as fallback
  // (Artist radio has much better coverage for niche/regional tracks)
  let seedTrack  = null;
  let hop1Tracks = [];
  for (const candidate of candidates) {
    let tracks = [];
    const tr = await deezerFetch(tabId, `https://api.deezer.com/track/${candidate.id}/radio?limit=25`).catch(() => null);
    tracks = tr?.data ?? [];
    console.log('[BS-DZ] track-radio for', candidate.title, '→', tracks.length, 'tracks');
    if (!tracks.length && candidate.artist?.id) {
      const ar = await deezerFetch(tabId, `https://api.deezer.com/artist/${candidate.artist.id}/radio?limit=25`).catch(() => null);
      tracks = ar?.data ?? [];
      console.log('[BS-DZ] artist-radio fallback for', candidate.artist?.name, '→', tracks.length, 'tracks');
    }
    if (tracks.length > 0) { seedTrack = candidate; hop1Tracks = tracks; break; }
  }

  if (seedTrack) {
    console.log('[BS-DZ] using seed:', seedTrack.title, '–', seedTrack.artist?.name, '| hop1:', hop1Tracks.length, 'tracks');
  }
  // Last resort: no candidate has a radio — return search results as pool
  if (!seedTrack) {
    console.warn('[BS-DZ] no radio found for any candidate — returning bare search results');
    return {
      tracks:     normalizeDeezerTracks(candidates, maxTracks),
      seedTitle:  candidates[0].title,
      seedArtist: candidates[0].artist?.name ?? '',
      total:      Math.min(candidates.length, maxTracks),
      hops:       0,
      fallback:   true,
    };
  }

  return _deezerRadioHops(tabId, seedTrack, hop1Tracks, depth, maxTracks);
}

// Shared hop-2 + dedup logic used by both Deezer and Spotify→Deezer fallback paths
async function _deezerRadioHops(tabId, seedTrack, hop1Tracks, depth, maxTracks) {
  console.log('[BS-HOP] start — hop1:', hop1Tracks.length, 'tracks | depth:', depth);
  let allCandidates = [...hop1Tracks];
  if (depth >= 2) {
    const BATCH = 5;
    for (let i = 0; i < hop1Tracks.length; i += BATCH) {
      const batch   = hop1Tracks.slice(i, i + BATCH);
      const results = await Promise.all(
        batch.map(t =>
          deezerFetch(tabId, `https://api.deezer.com/track/${t.id}/radio?limit=25`)
            .then(r => r?.data ?? []).catch(() => [])
        )
      );
      for (const rTracks of results) allCandidates.push(...rTracks);
      if (i + BATCH < hop1Tracks.length) await new Promise(r => setTimeout(r, 200));
    }
  }

  // Deduplicate by id, drop seed
  const seen = new Set([seedTrack.id]);
  const unique = [];
  for (const t of allCandidates) {
    if (!seen.has(t.id)) { seen.add(t.id); unique.push(t); }
  }
  console.log('[BS-HOP] after dedup:', unique.length, 'unique tracks (dropped seed + dupes from', allCandidates.length, 'raw)');

  // Broaden: if radio pool is tiny (niche artist with little Deezer catalogue data),
  // resolve the track's genre via its album, then search top-ranked tracks in that genre.
  // Falls back to the artist name if genre is unavailable.
  if (unique.length < 20) {
    console.log('[BS-BROAD] pool too small (' + unique.length + ' < 20) — broadening via genre/artist...');
    let genreQuery = seedTrack.artist?.name ?? seedTrack.title ?? '';
    if (seedTrack.album?.id) {
      const album = await deezerFetch(
        tabId, `https://api.deezer.com/album/${seedTrack.album.id}`
      ).catch(() => null);
      const genreName = album?.genres?.data?.[0]?.name;
      if (genreName) genreQuery = genreName;
    }
    if (genreQuery) {
      const broad = await deezerFetch(
        tabId,
        `https://api.deezer.com/search/track?q=${encodeURIComponent(genreQuery)}&limit=50&order=RANKING`
      ).catch(() => null);
      const before = unique.length;
      for (const t of broad?.data ?? []) {
        if (!seen.has(t.id)) { seen.add(t.id); unique.push(t); }
      }
      console.log('[BS-BROAD] genre query:', JSON.stringify(genreQuery), '→ added', (unique.length - before), 'tracks; pool now:', unique.length);
    }
  }

  // Enrich unique tracks with BPM from Deezer’s GW API (song.getListData).
  // The GW API has BPM for tracks Deezer has analysed — much better than the public API.
  try {
    const checkForm = await getDeezerCheckForm(tabId);
    const allIds    = unique.map(t => String(t.id));
    for (let i = 0; i < allIds.length; i += 100) {
      const gwRes = await deezerFetch(
        tabId,
        `https://www.deezer.com/ajax/gw-light.php?method=song.getListData&api_version=1.0&api_token=${encodeURIComponent(checkForm)}&input=3`,
        'POST',
        JSON.stringify({ SNG_IDS: allIds.slice(i, i + 100) }),
        { 'Content-Type': 'text/plain;charset=UTF-8' }
      ).catch(() => null);
      let _gwBpmLogDone = false;
      let _gwBatchBpm = 0, _gwBatchTone = 0, _gwBatchTotal = 0;
      for (const song of gwRes?.results?.data ?? []) {
        _gwBatchTotal++;
        const t = unique.find(u => String(u.id) === String(song.SNG_ID));
        if (!t) continue;
        if (song.BPM  > 0)                             { t.__bpm  = song.BPM;  _gwBatchBpm++; }
        if (song.TONE != null && song.TONE !== '')      { t.__tone = song.TONE; _gwBatchTone++; }
        // Log the first track that actually HAS a BPM so we can see all available fields
        if (!_gwBpmLogDone && song.BPM > 0) {
          _gwBpmLogDone = true;
          console.log('[BS-GW] first BPM-analysed song — ALL keys:', Object.keys(song).join(', '));
          console.log('[BS-GW] full object:', JSON.stringify(song));
        }
      }
      console.log('[BS-GW] batch', Math.floor(i/100)+1, '— songs in batch:', _gwBatchTotal,
        '| BPM > 0:', _gwBpmLogDone ? _gwBatchBpm : 0,
        '| TONE set:', _gwBatchTone);
    }
  } catch { /* GW unavailable — proceed without BPM */ }

  // Fallback: for tracks still missing BPM, try the Deezer public API.
  // api.deezer.com/track/{id} exposes a 'bpm' field and allows direct cross-origin fetch.
  const gwBpmCount  = unique.filter(t => t.__bpm).length;
  const gwToneCount = unique.filter(t => t.__tone).length;
  console.log('[BS-GW] total after all batches — BPM:', gwBpmCount + '/' + unique.length,
    '| TONE:', gwToneCount + '/' + unique.length);

  const bpmMissing = unique.filter(t => !t.__bpm);
  console.log('[BS-DZ-PUB] fallback needed for', bpmMissing.length, 'tracks (no GW BPM)');
  if (bpmMissing.length) {
    const PUB_CONC = 10;
    let _pubFieldsLogged = false;
    for (let i = 0; i < bpmMissing.length; i += PUB_CONC) {
      await Promise.all(
        bpmMissing.slice(i, i + PUB_CONC).map(async t => {
          try {
            const td = await fetch(`https://api.deezer.com/track/${t.id}`)
              .then(r => r.json()).catch(() => null);
            if (td?.bpm > 0)  t.__bpm  = td.bpm;
            if (!_pubFieldsLogged && td) {
              _pubFieldsLogged = true;
              console.log('[BS-DZ-PUB] first response fields:', Object.keys(td).join(', '),
                '| bpm:', td.bpm);
            }
          } catch { /* ignore */ }
        })
      );
    }
  }

  const pubBpmCount = unique.filter(t => t.__bpm).length;
  console.log('[BS-DZ-PUB] after public API — BPM:', pubBpmCount + '/' + unique.length,
    '(gained', pubBpmCount - gwBpmCount, 'extra)');

  return {
    tracks:     normalizeDeezerTracks(unique, maxTracks),
    seedTitle:  seedTrack.title,
    seedArtist: seedTrack.artist?.name ?? '',
    total:      Math.min(unique.length, maxTracks),
    hops:       depth,
  };
}

// Safe JSON parse — returns null instead of throwing on empty/invalid bodies
async function safeJson(res) {
  try {
    const text = await res.text();
    return text.trim() ? JSON.parse(text) : null;
  } catch { return null; }
}

function normalizeDeezerTracks(tracks, maxTracks) {
  const sliced = tracks.slice(0, maxTracks);
  const withBpm  = sliced.filter(t => t.__bpm).length;
  const withTone = sliced.filter(t => t.__tone).length;
  console.log('[BS-NORM] normalizing', sliced.length, 'tracks — __bpm:', withBpm, '| __tone:', withTone);
  return sliced.map(t => ({    title:         t.title ?? '',
    artist:        t.artist?.name ?? '',
    album:         t.album?.title ?? '',
    bpm:           t.__bpm  || null,
    key:           t.__tone ? deezerToneToKey(t.__tone) : null,
    camelot:       t.__tone ? deezerToneToKey(t.__tone) : null,
    rank:          null,
    gemScore:      50,
    source:        'deezer-radio',
    deezerId:      t.id,
    deezerLink:    t.link ?? `https://www.deezer.com/track/${t.id}`,
    deezerPreview: t.preview ?? null,
  }));
}
