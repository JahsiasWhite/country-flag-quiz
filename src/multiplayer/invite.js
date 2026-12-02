// Invite links look like https://site/?lobby=CODE.

export function readCodeFromUrl() {
  try {
    const code = new URLSearchParams(window.location.search).get('lobby');
    return (code || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
  } catch {
    return '';
  }
}

export function stripCodeFromUrl() {
  try {
    const url = new URL(window.location.href);
    if (!url.searchParams.has('lobby')) return;
    url.searchParams.delete('lobby');
    window.history.replaceState({}, '', url);
  } catch {
    /* ignore */
  }
}
