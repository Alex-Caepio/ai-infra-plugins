import { copyFileSync, cpSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

// Both native hosts serve the same WASM client under a project-scoped URL.
export function stageGraphAssets(web, {codex = false} = {}) {
  const source = import.meta.dirname
  const repo = resolve(source, '..')
  const graphSources = join(repo, 'plugins/graph-map/crates/graph-map-cli/web')
  cpSync(graphSources, web, { recursive: true })
  for (const file of [
    'review-host.mjs', 'review-snapshot.mjs', 'review-analysis.mjs', 'review-context.mjs', 'review-model.mjs', 'review-planner.mjs', 'review-cache.mjs', 'review-task.mjs', 'review-task-tools.mjs', 'review-consensus.mjs', 'review-consensus-host.mjs', 'review-repair.mjs', 'review-feedback.mjs', 'review-versions.mjs', 'review-repair-host.mjs', 'review-validation.mjs', 'review-native.mjs', 'review-native-tools.mjs', 'review-github.mjs', 'review-mode.js', 'review-mode.css',
    'entry.mjs', 'host.mjs', 'explanation.mjs', 'workbench-host.mjs', 'workbench.js', 'graph-export.js',
    'agent-steps.mjs', 'agent-report.mjs', 'graph-eval.mjs', 'agent-trace.js', 'agent-trace.css',
    'agent-store.mjs', 'agent-quality.mjs', 'agent-signals.mjs', 'agent-scenarios.mjs', 'run-scenario.mjs',
    'agent-tree.mjs', 'agent-tree.js', 'agent-tree.css', 'agent-evaluations.js', 'agent-correlation.mjs', 'telemetry-test.cjs',
    'code-index.mjs', 'code-view.js', 'code-view.css', 'code-links.js', 'code-inspector.js', 'code-inspector.css',
    'inline-code.js', 'inline-network.js', 'inline-code.css',
    'request-flow-index.mjs', 'request-flow.js', 'request-flow.css',
    'runtime-traces.mjs', 'otlp-traces.mjs', 'runtime-trace-view.js',
    'telemetry-plan.mjs', 'telemetry-launch.mjs', 'telemetry-node.cjs', 'telemetry-php.php',
    'telemetry-php-router.php', 'telemetry-python.py', 'telemetry-browser.js', 'telemetry-nuxt.mjs',
    'live-graph.js', 'task-history.js', 'task-replay.js', 'replay-motion.js', 'replay-camera.js', 'replay-minimap.js',
    'replay.html', 'replay-pane.js', 'live-replay.js', 'trajectory.mjs', 'trajectory-replay.js', 'embed.js', 'embed.css',
  ]) {
    copyFileSync(join(source, 'graph-ui', file), join(web, file))
  }
  const html = readFileSync(join(web, 'index.html'), 'utf8')
    .replace('<html ', codex ? '<html data-chat-access="read-only" data-clean-review="last-commit" ' : '<html ')
    .replace(/(src|href)="\//g, '$1="./')
    .replace('</head>', '  <link rel="stylesheet" href="./embed.css">\n</head>')
    .replace('src="./boot.js"', 'src="./embed.js"')
  writeFileSync(join(web, 'index.html'), html)
  const boot = readFileSync(join(web, 'boot.js'), 'utf8').replaceAll('"/assets/', '"./assets/')
  writeFileSync(join(web, 'boot.js'), boot)
  if (codex) {
    for (const file of ['agent-evaluations.js','replay.html','replay-pane.js','review-mode.js','runtime-trace-view.js','task-history.js','workbench.js']) {
      const path = join(web,file)
      writeFileSync(path,readFileSync(path,'utf8').replaceAll(/\bHarness\b/g,'Codex'))
    }
  }
}
