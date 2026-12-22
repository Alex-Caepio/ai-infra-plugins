import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const exec = promisify(execFile)

async function repository(root, signal) {
  const { stdout } = await exec('git', ['remote', 'get-url', 'origin'], { cwd: root, signal, timeout: 5000 })
  const url = stdout.trim()
  const match = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/.exec(url)
  if (!match || match[1] === '.' || match[1] === '..' || match[2] === '.' || match[2] === '..') throw new Error('The local origin is not a GitHub repository.')
  return match[1] + '/' + match[2]
}
const gh = async (root, args, signal) => {
  const { stdout } = await exec('gh', args, { cwd: root, signal, timeout: 20000, maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0' } })
  return JSON.parse(stdout)
}
export async function loadPull(root, number, signal) {
  if (!Number.isSafeInteger(number) || number < 1) throw new Error('Invalid pull request number.')
  const repo = await repository(root, signal)
  const pr = await gh(root, ['api', '--method', 'GET', 'repos/' + repo + '/pulls/' + number], signal)
  if (pr?.number !== number || !/^[a-f0-9]{40,64}$/.test(pr.base?.sha) || !/^[a-f0-9]{40,64}$/.test(pr.head?.sha)) throw new Error('Pull request unavailable.')
  // Local objects are sufficient for reviewing source. Fetching is left to
  // the normal Git workflow, and the view never checks out a PR.
  const { stdout: mergeBase } = await exec('git', ['merge-base', pr.base.sha, pr.head.sha], { cwd:root, signal, timeout:5000 })
  const common = mergeBase.trim()
  if (!/^[a-f0-9]{40,64}$/.test(common)) throw new Error('Pull request commits are not available locally.')
  const endpoint = 'repos/' + repo + '/pulls/' + number + '/comments'
  const comments = await gh(root, ['api', '--method', 'GET', endpoint, '-f', 'per_page=100'], signal)
  return { repo, number, title: String(pr.title ?? '').slice(0, 300), url: 'https://github.com/' + repo + '/pull/' + number,
    base: pr.base.sha, mergeBase: common, head: pr.head.sha, state: pr.state, comments: comments.slice(0, 100).map(row => ({
      id: row.id, path: row.path, line: row.line, side: row.side === 'LEFT' ? 'before' : 'after',
      commit: row.commit_id, body: String(row.body ?? '').slice(0, 4000), author: String(row.user?.login ?? ''), url: row.html_url,
    })) }
}
export async function publishPull(root, pr, selection, signal) {
  const current = await loadPull(root, pr.number, signal)
  if (current.repo !== pr.repo || current.head !== pr.head || current.base !== pr.base || current.state !== 'open')
    throw new Error('The pull request changed. Open the latest revision before publishing.')
  const directory = await mkdtemp(join(tmpdir(), 'graph-review-publish-'))
  try {
    const input = join(directory, 'review.json')
    await writeFile(input, JSON.stringify({
      event: selection.event, body: selection.body, commit_id: current.head,
      comments: selection.comments.map(comment => ({ path:comment.path, line:comment.line,
        side:comment.side === 'before' ? 'LEFT' : 'RIGHT', body:comment.body })),
    }), { mode:0o600 })
    const created = await gh(root, ['api', '--method', 'POST', 'repos/' + pr.repo + '/pulls/' + pr.number + '/reviews', '--input', input], signal)
    return { id: created.id, url: created.html_url, state: created.state }
  } finally { await rm(directory, { recursive:true, force:true }) }
}
