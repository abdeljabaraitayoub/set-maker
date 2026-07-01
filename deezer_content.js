/**
 * deezer_content.js — injected into www.deezer.com pages.
 *
 * Acts as an authenticated fetch proxy for the background service worker.
 * Because this script runs in the Deezer page context it automatically
 * carries the user's Deezer session cookies — no app registration or ARL
 * token required.
 *
 * Supported messages:
 *   { action: 'PING' }                        → { ok: true }
 *   { action: 'DEEZER_FETCH', url, method?,
 *             body?, headers? }               → { data } | { error }
 */
'use strict';

// Guard against double-injection if the content script is injected twice
if (!window.__beatstatsDeezerProxy) {
  window.__beatstatsDeezerProxy = true;

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg.action === 'PING') {
      sendResponse({ ok: true });
      return true;
    }

    if (msg.action === 'DEEZER_FETCH') {
      const opts = {
        method:      msg.method || 'GET',
        credentials: 'include',  // ← sends Deezer session cookies automatically
      };
      if (msg.headers) opts.headers = msg.headers;
      if (msg.body)    opts.body    = msg.body;

      fetch(msg.url, opts)
        .then(r => r.json())
        .then(data => sendResponse({ data }))
        .catch(e  => sendResponse({ error: e.message }));

      return true; // keep channel open for async response
    }
  });
}
