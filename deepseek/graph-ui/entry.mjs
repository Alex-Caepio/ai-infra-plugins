import { join } from 'node:path'
import { mountGraphView } from './host.mjs'

export function apply(ctx) {
  const assets = import.meta.dirname
  const binary = join(assets, '../bin/graph-map')
  ctx.inject(['webServer', 'sessionQuery'], scope => mountGraphView(scope, { binary, assets }))
}
