window.addEventListener('message', async event => {
  if (event.source !== window || event.origin !== location.origin || event.data?.source !== 'wujie-page') return;
  const { requestId, type, options } = event.data;
  if (!['PING', 'FETCH_BATCH'].includes(type) || typeof requestId !== 'string') return;
  try {
    const result = type === 'PING' ? { connected: true } : await chrome.runtime.sendMessage({ type, options });
    window.postMessage({ source: 'wujie-bridge', requestId, ...result }, location.origin);
  } catch (error) {
    window.postMessage({ source: 'wujie-bridge', requestId, error: error.message }, location.origin);
  }
});
