import { fileURLToPath } from 'node:url'
import { testRunner } from './agent-report.mjs'
import { validCall, validSessionId } from './trajectory.mjs'

const preload = fileURLToPath(new URL('./telemetry-test.cjs', import.meta.url))

// shellEnv.collect runs after approval, once the local shell has resolved the
// command. Never change its arguments, global process.env or the sandbox policy.
export function createAgentCorrelation(ctx, { runtimeTraces, taskFor }) {
  let unregister, disposed = false
  const contributor = {
    name: 'graph-map-test',
    variables: {
      DSH_GRAPH_MAP_TRACEPARENT: { description: 'W3C traceparent for this test during Graph Map Live capture.' },
      DSH_GRAPH_MAP_ORIGINS: { description: 'Local project HTTP origins for Graph Map test tracing, in JSON.' },
      DSH_GRAPH_MAP_NODE: { description: 'Graph Map test preloader. Run node --test --require "$DSH_GRAPH_MAP_NODE" to trace local HTTP.' },
    },
    resolve(exec) {
      const command = exec.arguments?.command
      if (disposed || exec.host || exec.name !== 'bash' || typeof command !== 'string') return {}
      // An explicit preload is a no-op if the owner stops capture or the test
      // command is too complex for reliable classification.
      const env = command.includes('"$DSH_GRAPH_MAP_NODE"') ? { DSH_GRAPH_MAP_NODE: preload } : {}
      const runner = testRunner(command)
      if (!runner || exec.arguments.run_in_background) return env
      const sessionId = exec.agent?.id, callId = exec.callId
      if (!validSessionId(sessionId) || !validCall(callId)) return env
      try {
        const task = taskFor(sessionId)
        if (!task?.projectId || !Number.isSafeInteger(task.turnSeq) || !Number.isSafeInteger(task.startedAt)) return env
        const carrier = runtimeTraces.beginTest(task.projectId, {
          sessionId, turnSeq: task.turnSeq, startedAt: task.startedAt, callId, runner,
        }, exec.arguments?.workdir)
        if (carrier) {
          env.DSH_GRAPH_MAP_TRACEPARENT = carrier.traceparent
          env.DSH_GRAPH_MAP_ORIGINS = JSON.stringify(carrier.origins)
        }
      } catch { /* Optional tracing must not prevent a tool from running. */ }
      return env
    },
  }
  ctx.inject?.(['shellEnv'], scope => {
    if (!disposed) unregister = scope.shellEnv.register(contributor)
  })
  return {
    // Called with only the sanitized tools/result facts after checking the real
    // working directory. Background promotion and remote executions never qualify.
    finish({ projectId, sessionId, turnSeq, startedAt, callId, at, outcome }) {
      if (disposed || !outcome?.testRunner) return
      try {
        runtimeTraces.finishTest(projectId, {
          sessionId, turnSeq, startedAt, callId, runner: outcome.testRunner,
        }, at, outcome.status)
      } catch { ctx.logger?.warn('Graph Map could not attach the test trace.') }
    },
    dispose() { disposed = true; unregister?.() },
  }
}
