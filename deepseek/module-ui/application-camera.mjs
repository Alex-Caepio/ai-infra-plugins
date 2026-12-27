// Serialized into the client bundle alongside the application renderer.
export function createApplicationCamera() {
  let frame, view
  function stop() {
    if (frame !== undefined) cancelAnimationFrame(frame)
    frame = view = undefined
  }

  function focus(canvas, targets, {instant = false, speed = 1, scope, minFit = .9} = {}) {
    const previous = view
    stop()
    const drawing = targets[0]?.ownerSVGElement
    if (!drawing?.isConnected || !canvas.clientWidth || !canvas.clientHeight) return
    const {width, height} = drawing.viewBox.baseVal
    const style = getComputedStyle(canvas)
    const w = canvas.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
    const h = canvas.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom)
    const matrix = drawing.getScreenCTM()
    if (w <= 0 || h <= 0 || !matrix?.a) return

    // Measure in graph units even when the SVG is letterboxed or scrolled.
    // A long return edge must never shrink the active card to a speck.
    const fit = Math.min(1.25, w / width, h / height)
    let scale = fit, x = 0, y = 0
    if (fit < minFit) {
      let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity
      for (const target of targets) {
        const box = target.getBoundingClientRect()
        const l = Math.min(left, (box.left - matrix.e) / matrix.a)
        const t = Math.min(top, (box.top - matrix.f) / matrix.d)
        const r = Math.max(right, (box.right - matrix.e) / matrix.a)
        const b = Math.max(bottom, (box.bottom - matrix.f) / matrix.d)
        const detail = Math.min(1.15, (w - 16) / (r - l), (h - 16) / (b - t))
        if (target !== targets[0] && detail < .85) continue
        left = l; top = t; right = r; bottom = b
        scale = Math.max(fit, detail)
      }
      const offset = (center, size, available) =>
        Math.max(0, Math.min(center * scale - available / 2, size * scale - available))
      x = offset((left + right) / 2, width, w)
      y = offset((top + bottom) / 2, height, h)
    }

    // draw() replaces the SVG on every step. Resume from the last painted
    // frame, keeping native scrolling, hit testing and manual zoom intact.
    const from = previous || {scale:matrix.a, x:canvas.scrollLeft, y:canvas.scrollTop}
    drawing.style.minWidth = drawing.style.minHeight = ''
    function paint(t) {
      const mix = (a, b) => a + (b - a) * t
      view = {scope, scale:mix(from.scale, scale), x:mix(from.x, x), y:mix(from.y, y)}
      drawing.style.width = width * view.scale + 'px'
      drawing.style.height = height * view.scale + 'px'
      drawing.classList.toggle('overview', view.scale < .7)
      canvas.scrollLeft = view.x
      canvas.scrollTop = view.y
    }
    if (instant || (previous && previous.scope !== scope) || matchMedia('(prefers-reduced-motion: reduce)').matches ||
        (Math.abs(from.scale - scale) * Math.max(width, height) < 1 && Math.hypot(from.x - x, from.y - y) < 1)) {
      paint(1)
      return
    }
    paint(0)
    const start = performance.now()
    const duration = Math.max(90, Math.min(400, 300 / speed))
    function tick(now) {
      if (!drawing.isConnected) return stop()
      const t = Math.max(0, Math.min(1, (now - start) / duration))
      paint(1 - (1 - t) ** 3)
      frame = t < 1 ? requestAnimationFrame(tick) : undefined
    }
    frame = requestAnimationFrame(tick)
  }
  return {focus, stop}
}
