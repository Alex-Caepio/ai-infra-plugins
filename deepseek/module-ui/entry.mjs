import { join } from 'node:path'
import { mountModuleViews } from './host.mjs'

export function apply(ctx, { root, ids }) {
  ctx.inject(['webServer'], scope => mountModuleViews(scope, { root, ids, binDir: join(import.meta.dirname, '../bin') }))
}
