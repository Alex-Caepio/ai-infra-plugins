import { recordDependencyEvents, refreshDependencyHistory } from './live-graph.js'

// The embedded WASM client uses absolute /api paths on its standalone server.
// Resolve those against this view's authenticated DSH prefix instead, without
// changing any requests belonging to the parent conversation.
const prefix = new URL('./', location.href)
function scopedUrl(input) {
  const url = new URL(input, location.href)
  if (url.origin === location.origin && url.pathname.startsWith('/api/')) {
    return new URL(url.pathname.slice(1) + url.search, prefix).href
  }
  return input
}

const NativeRequest = window.Request
let explanationRequest
document.getElementById('graph-explanation')?.addEventListener('close', () => {
  explanationRequest?.abort()
  explanationRequest = undefined
})
window.Request = class GraphRequest extends NativeRequest {
  constructor(input, options) {
    const url = typeof input === 'string' || input instanceof URL ? scopedUrl(input) : input
    if (typeof url === 'string' && options?.method === 'POST' && new URL(url, location.href).pathname.endsWith('/graph/explain')) {
      explanationRequest?.abort()
      explanationRequest = new AbortController()
      const signal = options.signal
        ? AbortSignal.any([options.signal, explanationRequest.signal]) : explanationRequest.signal
      super(url, { ...options, signal })
    } else {
      super(url, options)
    }
  }
}
const NativeEventSource = window.EventSource
window.EventSource = class GraphEventSource extends NativeEventSource {
  constructor(input, options) {
    super(scopedUrl(input), options)
    const forward = event => {
      try { recordDependencyEvents(JSON.parse(event.data)) } catch { /* malformed event */ }
    }
    this.addEventListener('graph_status', forward)
    this.addEventListener('open', refreshDependencyHistory)
    this.addEventListener('resync', refreshDependencyHistory)
    this.addEventListener('graph_status', event => {
      try { if (JSON.parse(event.data).reason === 'completed') refreshDependencyHistory() } catch { /* malformed event */ }
    })
  }
}

await import('./boot.js')
const { mountWorkbench } = await import('./workbench.js')
mountWorkbench()
