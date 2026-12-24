export function peerClient(url, token = 'dev-token') {
  if (!url) throw new Error('Specify --url or AGENTPAGES_URL');
  const endpoint = new URL('/api/peers', url);
  return async (request, signal) => {
    const response = await fetch(endpoint, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(request), signal,
    });
    if (response.ok) return response.json();
    const data = await response.json().catch(() => ({}));
    throw Object.assign(new Error(data.error ?? `HTTP ${response.status}`), { status: response.status });
  };
}
