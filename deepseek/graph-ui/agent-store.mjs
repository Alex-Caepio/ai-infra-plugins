import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { mkdir, open } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const schema = `
  PRAGMA busy_timeout=200;
  PRAGMA journal_mode=WAL;
  PRAGMA foreign_keys=ON;
  CREATE TABLE IF NOT EXISTS events (
    cursor INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL,
    session TEXT NOT NULL, turn INTEGER, kind TEXT NOT NULL, body TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS mutation_time ON events(kind,at);
  CREATE INDEX IF NOT EXISTS task_events ON events(session,turn,cursor);
  CREATE TABLE IF NOT EXISTS captures (
    session TEXT, turn INTEGER, start INTEGER, body TEXT NOT NULL, PRIMARY KEY(session,turn,start)
  );
  CREATE TABLE IF NOT EXISTS snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT, session TEXT, turn INTEGER, start INTEGER,
    suite TEXT, digest TEXT, saved INTEGER, body TEXT NOT NULL, UNIQUE(session,turn,start,suite,digest)
  );
  CREATE TABLE IF NOT EXISTS latest (
    session TEXT, turn INTEGER, start INTEGER, suite TEXT, snapshot INTEGER UNIQUE REFERENCES snapshots(id) ON DELETE CASCADE,
    PRIMARY KEY(session,turn,start,suite)
  );
  CREATE TABLE IF NOT EXISTS results (
    snapshot INTEGER REFERENCES snapshots(id) ON DELETE CASCADE,
    fingerprint TEXT, suite TEXT, status TEXT, duration INTEGER, PRIMARY KEY(snapshot,fingerprint)
  );
  CREATE INDEX IF NOT EXISTS comparable ON results(fingerprint,suite,snapshot);
  CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value INTEGER);
`
function insert(db, entry) {
  db.prepare('INSERT INTO events(at,session,turn,kind,body) VALUES(?,?,?,?,?)')
    .run(entry.at, entry.sessionId, entry.turnSeq ?? null, entry.kind ?? 'mutation', JSON.stringify(entry))
}

function transaction(db, work) {
  db.exec('BEGIN IMMEDIATE')
  try { const result = work(); db.exec('COMMIT'); return result }
  catch (error) { db.exec('ROLLBACK'); throw error }
}

// Migrate once in a transaction. Preserve the v1 file as a read-only backup.
// Stream the original journal without holding a write transaction across awaits.
async function migrate(db, legacy) {
  if (db.prepare("SELECT 1 FROM settings WHERE key='legacy'").get()) return
  const file = await open(legacy, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch(error => { if (error.code !== 'ENOENT') throw error })
  if (file) {
    try {
      if (!(await file.stat()).isFile()) throw new Error('Invalid event journal')
      db.exec('CREATE TEMP TABLE pending (body TEXT)')
      const stage = db.prepare('INSERT INTO pending VALUES(?)')
      for await (const line of file.readLines()) {
        let entry
        try { entry = JSON.parse(line) } catch { continue }
        if (!Number.isSafeInteger(entry?.at) || typeof entry.sessionId !== 'string' ||
            !['outcome', 'review'].includes(entry.kind) && entry.evidence !== 'observed-mutation') continue
        stage.run(line)
      }
    } finally { await file.close() }
  }
  transaction(db, () => {
    if (!db.prepare("INSERT OR IGNORE INTO settings VALUES('legacy',1)").run().changes) return
    if (file) db.exec(`INSERT INTO events(at,session,turn,kind,body)
      SELECT json_extract(body,'$.at'),json_extract(body,'$.sessionId'),json_extract(body,'$.turnSeq'),
        coalesce(json_extract(body,'$.kind'),'mutation'),body FROM pending ORDER BY rowid`)
  })
  if (file) db.exec('DROP TABLE pending')
}

const taskKey = task => [task.session_id, task.turn_seq, Date.parse(task.started_at)]
const body = row => row && JSON.parse(row.body)
const projectPattern = /^[a-f0-9]{16}$/

export function createAgentStore(directory) {
  const handles = new Map()
  async function connect(id) {
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const path = join(directory, id + '.sqlite')
    const file = await open(path, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600)
    try { if (!(await file.stat()).isFile()) throw new Error('Invalid Graph Map database') }
    finally { await file.close() }
    const db = new DatabaseSync(path)
    try { db.exec(schema); await migrate(db, join(directory, id + '.jsonl')); return db }
    catch (error) { db.close(); throw error }
  }
  function database(id) {
    if (!projectPattern.test(id)) throw new Error('Invalid Graph Map project')
    if (!handles.has(id)) handles.set(id, connect(id).catch(error => { handles.delete(id); throw error }))
    return handles.get(id)
  }
  return {
    async append(id, entry) { insert(await database(id), entry) },
    async read(id, task, until, signal, { includeOutcomes = false, after = 0 } = {}) {
      signal.throwIfAborted()
      if (!projectPattern.test(id)) return []
      const db = await database(id)
      const [session, turn, start] = taskKey(task)
      const end = Date.parse(task.ended_at) || until
      signal.throwIfAborted()
      // Concurrent mutations from other sessions disambiguate edit authorship.
      // All other facts are strictly private to this turn.
      const rows = db.prepare(`SELECT cursor,body FROM events WHERE kind='mutation' AND at BETWEEN ? AND ? AND cursor>?
        UNION ALL SELECT cursor,body FROM events WHERE session=? AND turn=? AND cursor>? AND kind!='mutation'
        AND (kind='review' OR at BETWEEN ? AND ?) ORDER BY cursor`)
        .iterate(start, end, after, session ?? '', includeOutcomes ? turn : null, after, start, end)
      const result = []
      for (const row of rows) {
        const entry = body(row)
        if (entry.kind === 'review' && entry.startedAt !== start) continue
        result.push({ ...entry, cursor: row.cursor })
      }
      return result
    },
    async capture(id, task, value) {
      const db = await database(id)
      db.prepare('INSERT OR IGNORE INTO captures VALUES(?,?,?,?)').run(...taskKey(task), JSON.stringify(value))
    },
    async captured(id, task) {
      return body((await database(id)).prepare('SELECT body FROM captures WHERE session=? AND turn=? AND start=?').get(...taskKey(task)))
    },
    async snapshot(id, task, value) {
      const db = await database(id)
      const doc = JSON.stringify(value)
      const digest = createHash('sha256').update(doc).digest('hex')
      const key = [...taskKey(task), value.suite, digest]
      return transaction(db, () => {
        if (taskKey(task)[2] < db.prepare("SELECT value FROM settings WHERE key='pruned'").get()?.value) return null
        const { changes, lastInsertRowid } = db.prepare(`INSERT OR IGNORE INTO snapshots(session,turn,start,suite,digest,saved,body)
          VALUES(?,?,?,?,?,?,?)`).run(...key, Date.now(), doc)
        if (changes) for (const result of value.scenarios) {
          if (result.comparable === false || result.status === 'pending') continue
          db.prepare('INSERT INTO results VALUES(?,?,?,?,?)').run(lastInsertRowid, result.fingerprint, result.suite,
            result.status, result.durationMs ?? null)
        }
        const { saved, id: snapshot } = db.prepare('SELECT saved,id FROM snapshots WHERE session=? AND turn=? AND start=? AND suite=? AND digest=?').get(...key)
        db.prepare(`INSERT INTO latest VALUES(?,?,?,?,?) ON CONFLICT(session,turn,start,suite)
          DO UPDATE SET snapshot=excluded.snapshot WHERE latest.snapshot!=excluded.snapshot`).run(...taskKey(task), value.suite, snapshot)
        return { digest, saved }
      })
    },
    async history(id, task, digest) {
      const db = await database(id)
      const key = taskKey(task)
      if (digest) return body(db.prepare('SELECT body FROM snapshots WHERE session=? AND turn=? AND start=? AND digest=?').get(...key, digest))
      return db.prepare('SELECT digest,saved,suite FROM snapshots WHERE session=? AND turn=? AND start=? ORDER BY id DESC').all(...key).map(row => ({ ...row }))
    },
    async latest(id, task) {
      return body((await database(id)).prepare(`SELECT body FROM snapshots s JOIN latest l ON l.snapshot=s.id
        WHERE l.session=? AND l.turn=? AND l.start=? ORDER BY s.id DESC LIMIT 1`).get(...taskKey(task)))
    },
    async comparable(id, scenarios) {
      if (!scenarios.length) return []
      const db = await database(id)
      // One sample per task, even after re-evaluation or delayed telemetry.
      const query = db.prepare(`SELECT r.status,r.duration AS durationMs FROM results r JOIN latest l ON l.snapshot=r.snapshot
        WHERE r.fingerprint=? AND r.suite=?`)
      return scenarios.filter(item => item.comparable !== false).flatMap(({ id, version, revision, fingerprint, suite }) =>
        query.all(fingerprint, suite).map(row => ({ id, version, revision, fingerprint, suite, ...row })))
    },
    async prune(id, before) {
      if (!Number.isSafeInteger(before) || before <= 0 || before >= Date.now()) throw new Error('Invalid retention cutoff')
      const db = await database(id)
      return transaction(db, () => {
        db.prepare("INSERT INTO settings VALUES('pruned',?) ON CONFLICT(key) DO UPDATE SET value=max(value,excluded.value)").run(before)
        return {
          events: db.prepare('DELETE FROM events WHERE at<?').run(before).changes,
          captures: db.prepare('DELETE FROM captures WHERE start<?').run(before).changes,
          snapshots: db.prepare('DELETE FROM snapshots WHERE start<?').run(before).changes,
        }
      })
    },
    async dispose() {
      const pending = [...handles.values()]
      handles.clear()
      for (const handle of pending) (await handle.catch(() => null))?.close()
    },
  }
}
