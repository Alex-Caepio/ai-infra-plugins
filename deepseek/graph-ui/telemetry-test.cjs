'use strict'

// Explicit Node test preload. The test only receives an opaque parent context,
// never the collector token. Publish to the local instrumented service by HTTP.
// Per-dispatch hooks also re-check the destination on fetch redirects.
const { subscribe } = require('node:diagnostics_channel')
const parent = process.env.DSH_GRAPH_MAP_TRACEPARENT
const origins = new Set()
try {
  for (const raw of JSON.parse(process.env.DSH_GRAPH_MAP_ORIGINS || '[]')) {
    if (typeof raw === 'string' && /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/.test(raw)) origins.add(raw)
  }
} catch { /* Invalid configuration disables propagation. */ }

if (origins.size && /^00-[a-f0-9]{32}-[a-f0-9]{16}-01$/.test(parent)) {
  subscribe('http.client.request.created', ({ request }) => {
    try {
      if (request.headersSent || request.socketPath || !request.path?.startsWith('/') || request.hasHeader('traceparent')) return
      const origin = request.protocol + '//' + request.getHeader('host')
      if (origins.has(origin) && new URL(origin).hostname === request.host) request.setHeader('traceparent', parent)
    } catch { /* Never interrupt the application on unsupported clients. */ }
  })
  subscribe('undici:request:create', ({ request }) => {
    try {
      if (!origins.has(String(request.origin))) return
      const headers = request.headers
      if (Array.isArray(headers)) {
        if (headers.some((item, index) => !(index % 2) && String(item).toLowerCase() === 'traceparent')) return
      } else if (typeof headers !== 'string' || /(?:^|\r?\n)traceparent:/i.test(headers)) return
      request.addHeader('traceparent', parent)
    } catch { /* Never interrupt the application on unsupported clients. */ }
  })
}
