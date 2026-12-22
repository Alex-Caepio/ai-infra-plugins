// Bundled development-only browser adapter. This source is embedded into a
// temporary Nuxt layer with the connection details of the selected capture.
export function installGraphMapBrowser(config) {
  if (typeof window === 'undefined' || window.__graphMapBrowserTracing) return
  window.__graphMapBrowserTracing = true
  const nativeFetch = window.fetch.bind(window)
  const origins = new Set(config.origins)
  origins.add(window.location.origin)
  const propagateOrigins = new Set(config.propagateOrigins || [])
  propagateOrigins.add(window.location.origin)
  function id(size) {
    return [...crypto.getRandomValues(new Uint8Array(size))].map(byte => byte.toString(16).padStart(2, '0')).join('')
  }
  function attribute([key, value]) {
    return { key, value: typeof value === 'number' ? { intValue: String(value) } : { stringValue: String(value) } }
  }
  window.fetch = function (input, init) {
    let url
    try { url = new URL(input instanceof Request ? input.url : input, window.location.href) }
    catch { return nativeFetch(input, init) }
    if (!origins.has(url.origin) || url.href === config.endpoint) return nativeFetch(input, init)
    const method = String(init?.method || (input instanceof Request ? input.method : 'GET')).toUpperCase()
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
    // Let an existing OpenTelemetry SDK own its already-instrumented request.
    if (headers.has('traceparent')) return nativeFetch(input, init)
    const traceId = id(16), spanId = id(8)
    if (propagateOrigins.has(url.origin)) headers.set('traceparent', '00-' + traceId + '-' + spanId + '-01')
    const start = BigInt(Date.now()) * 1000000n, clock = performance.now()
    function finish(status, failed) {
      const end = start + BigInt(Math.round((performance.now() - clock) * 1000000))
      const attrs = { 'graphmap.component': 'frontend', 'http.request.method': method }
      if (status) attrs['http.response.status_code'] = status
      const exportData = { resourceSpans: [{
        resource: { attributes: [attribute(['service.name', config.service]), attribute(['telemetry.sdk.language', 'javascript'])] },
        scopeSpans: [{ scope: { name: 'graph-map.local-browser' }, spans: [{
          traceId, spanId, name: method + ' ' + url.pathname.slice(0, 180), kind: 3,
          startTimeUnixNano: String(start), endTimeUnixNano: String(end),
          status: { code: failed ? 2 : 1 }, attributes: Object.entries(attrs).map(attribute),
        }] }],
      }] }
      void nativeFetch(config.endpoint, { method: 'POST', headers: { 'content-type': 'application/json', 'x-graph-map-token': config.token },
        body: JSON.stringify(exportData), keepalive: true }).catch(() => {})
    }
    return nativeFetch(input, { ...init, headers }).then(response => {
      finish(response.status, response.status >= 500)
      return response
    }, error => { finish(0, true); throw error })
  }
}
