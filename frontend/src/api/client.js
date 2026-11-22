const apiBase = (import.meta.env.VITE_API_BASE_URL || '').replace(/\/$/, '');

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export async function apiRequest(path, accessToken, options = {}, retries = 2) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const response = await fetch(`${apiBase}/api/v1${path}`, {
        ...options,
        headers: {
          ...(options.body ? { 'Content-Type': 'application/json' } : {}),
          Authorization: `Bearer ${accessToken}`,
          ...options.headers
        }
      });
      if (response.status === 429 && attempt < retries) {
        const retryAfter = Number(response.headers.get('Retry-After')) || 1;
        await sleep(Math.min(retryAfter * 1000, 2000));
        continue;
      }
      if (!response.ok) {
        if ([502, 503, 504].includes(response.status) && attempt < retries) {
          await sleep(500 * (attempt + 1));
          continue;
        }
        const body = await response.json().catch(() => ({}));
        const error = new Error(body.error || `API request failed (${response.status}).`);
        error.status = response.status;
        throw error;
      }
      return response.status === 204 ? null : response.json();
    } catch (err) {
      if (attempt < retries && (err.name === 'TypeError' || err.message?.includes('fetch failed'))) {
        await sleep(500 * (attempt + 1));
        continue;
      }
      throw err;
    }
  }
}

export async function apiStream(path, accessToken, { signal } = {}) {
  const response = await fetch(`${apiBase}/api/v1${path}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
    signal
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    const error = new Error(body.error || `API request failed (${response.status}).`);
    error.status = response.status;
    throw error;
  }
  if (!response.body) throw new Error('The server did not provide a live update stream.');
  return response.body;
}
