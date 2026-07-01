// Show the redirect URI that must be whitelisted in the Spotify app
const redirectUri = chrome.identity.getRedirectURL();
document.getElementById('redirect-uri-display').textContent = redirectUri;

(async () => {
  const stored = await chrome.storage.local.get('spotify_client_id');
  if (stored.spotify_client_id) document.getElementById('client-id').value = stored.spotify_client_id;

  document.getElementById('btn-save').addEventListener('click', async () => {
    const spotifyId = document.getElementById('client-id').value.trim();

    if (!spotifyId) {
      alert('Please enter your Spotify Client ID.');
      return;
    }

    await chrome.storage.local.set({ spotify_client_id: spotifyId });

    const msg = document.getElementById('save-msg');
    msg.className = 'msg ok';
    setTimeout(() => { msg.className = 'msg'; }, 2500);
  });
})();
