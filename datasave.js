// Saving task results: POST /save, /savecoop and /saveAudio.
//
// The request decides *what* a file is called, never *where* it goes:
//   - every name field (task, participant, session, run_id, date, block) is reduced to a
//     single path component from [A-Za-z0-9_.-]: no separators, no "..", no leading dot,
//     bounded length;
//   - `study` must be a known study AND an existing directory directly under DATA_PATH,
//     otherwise the file goes to the fallback directory (data/free). A study is known when
//     a study definition public/study/<study>_<session>.json exists, or when it is listed in
//     $SAVE_STUDIES (comma-separated). Other top-level directories of DATA_PATH (logs, hit
//     codes, state...) are never written by these routes;
//   - the resolved path is checked to sit directly inside the chosen directory before
//     any write.
//
// Overwrite rules: no route ever replaces a file it cannot prove it created.
//   - Every new result is created exclusively. A name that is already taken gets a random
//     suffix, so an existing file is never truncated or replaced.
//   - /save and /savecoop clients re-send the whole run after every trial. Each run proves
//     ownership with a secret token: the server remembers which file a token created and
//     updates only that file. A request with a different token, or with none, cannot touch it.
//       /savecoop: `save_token` in the body (random, one per run).
//       /save:     `save_token` in the body if the page sends one, otherwise the HttpOnly
//                  `stimtool_save` cookie the server issues to the browser (see
//                  saveSessionMiddleware). So pages that send no token still update their
//                  own file, and only their own.
//     Tokens are kept per route, so a /save token can never update a /savecoop file.
//   - /saveAudio files are created once and never updated.

const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const jsonexport = require('jsonexport')
const pino = require('pino')
const logger = pino({ level: process.env.LOG_LEVEL || 'info' })
const { STUDY_DIR, isValidName } = require('./studyfiles')

const COMPONENT_MAX = 40 // 5 fields * 40 + separators + suffix stays well under 255 bytes
const STUDY_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/
const TOKEN_RE = /^[A-Za-z0-9_-]{16,128}$/
const CREATE_ATTEMPTS = 5
const RUN_TTL_MS = 24 * 60 * 60 * 1000
const MAX_TRACKED_RUNS = 50000
const SAVE_COOKIE = 'stimtool_save'
// Missing or empty fields used to come out of req.sanitize() as undefined and end up as
// the literal text "undefined" in the file name. Keep that so existing names do not change.
const MISSING = 'undefined'

// Reduces a request value to one safe file-name component.
function safeComponent (value, maxLen = COMPONENT_MAX) {
  if (typeof value === 'number' && Number.isFinite(value)) value = String(value)
  if (typeof value !== 'string' || value === '') return MISSING
  const s = value
    .replace(/[^A-Za-z0-9_.-]/g, '_') // separators, NUL, whitespace, unicode, HTML...
    .replace(/\.{2,}/g, '_') // no ".." anywhere
    .replace(/^\.+/, '') // no leading dot
    .slice(0, maxLen)
  return s || MISSING
}

// Names of the known studies: every <study> for which a regular file <study>_<session>.json
// exists in definitionsDir (study names may contain '_', so every split of the file name into
// two valid names counts), plus `extra` (an explicit allowlist).
function knownStudies (definitionsDir = STUDY_DIR, extra = []) {
  const studies = new Set()
  for (const s of extra) if (typeof s === 'string' && STUDY_RE.test(s)) studies.add(s)
  let entries = []
  try {
    entries = fs.readdirSync(definitionsDir, { withFileTypes: true })
  } catch (err) {
    return studies
  }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue
    const base = entry.name.slice(0, -'.json'.length)
    for (let i = base.indexOf('_'); i !== -1; i = base.indexOf('_', i + 1)) {
      const study = base.slice(0, i)
      if (isValidName(study) && isValidName(base.slice(i + 1))) studies.add(study)
    }
  }
  return studies
}

// "A,B , C" -> ['A', 'B', 'C']
function splitList (value) {
  return typeof value === 'string' ? value.split(',').map((s) => s.trim()).filter(Boolean) : []
}

// Returns the absolute study directory, or null unless `study` is in `studies` (a Set of
// known study names) and names an existing directory directly under dataRoot.
function resolveStudyDir (dataRoot, study, studies) {
  if (!dataRoot || typeof study !== 'string' || !STUDY_RE.test(study) || study.includes('..')) return null
  if (!(studies instanceof Set) || !studies.has(study)) return null
  const root = path.resolve(dataRoot)
  const dir = path.resolve(root, study)
  if (path.dirname(dir) !== root || path.basename(dir) !== study) return null
  try {
    return fs.statSync(dir).isDirectory() ? dir : null
  } catch (err) {
    return null
  }
}

function isDirectory (dir) {
  try {
    return fs.statSync(dir).isDirectory()
  } catch (err) {
    return false
  }
}

// Joins dir and name, and throws unless the result is a direct child of dir.
function targetInside (dir, name) {
  const file = path.resolve(dir, name)
  if (path.dirname(file) !== dir || path.basename(file) !== name) {
    throw new Error(`refusing to write outside ${dir}`)
  }
  return file
}

function randomSuffix () {
  return crypto.randomBytes(4).toString('hex')
}

function saveToken (value) {
  return typeof value === 'string' && TOKEN_RE.test(value) ? value : null
}

// The browser's save-session token from the `stimtool_save` cookie, or null
function cookieToken (req) {
  const header = req.headers && req.headers.cookie
  if (typeof header !== 'string') return null
  for (const part of header.split(';')) {
    const i = part.indexOf('=')
    if (i !== -1 && part.slice(0, i).trim() === SAVE_COOKIE) return saveToken(part.slice(i + 1).trim())
  }
  return null
}

// Returns the browser's save-session token, issuing a new random one (as an HttpOnly,
// SameSite=Lax cookie) when the request has none. A client may send any cookie value it
// likes, but that only ever names files created with that same value.
function saveSessionToken (req, res) {
  const existing = cookieToken(req)
  if (existing) return existing
  const token = crypto.randomBytes(24).toString('hex')
  res.cookie(SAVE_COOKIE, token, { httpOnly: true, sameSite: 'lax', secure: Boolean(req.secure), path: '/' })
  return token
}

// Mounted before the page routes: gives a browser its save-session cookie when it loads a
// page, so the first /save of a run already carries it (otherwise two saves sent before the
// first answer arrives would each start their own file).
function saveSessionMiddleware () {
  return (req, res, next) => {
    if (req.method === 'GET' && /\btext\/html\b/.test(req.headers.accept || '')) saveSessionToken(req, res)
    next()
  }
}

function toCsv (data) {
  return new Promise((resolve, reject) => {
    jsonexport(data, (err, csv) => (err ? reject(err) : resolve(csv)))
  })
}

function createResultWriter () {
  // `${scope}\0${dir}\0${name}\0${sha256(token)}` -> { file, queue, expires }
  const runs = new Map()
  // file path -> the run that created the file now at that path. Every file these routes
  // create goes through createExclusive, which updates this. So if a run's file is removed
  // and the name is created again (by another run, or by a request without a token), the
  // old run no longer owns the name. (File identity such as dev:ino cannot be used: Linux
  // reuses a freed inode number at once, and network mounts may not keep it stable.)
  const owners = new Map()

  function release (run) {
    if (run.file !== null && owners.get(run.file) === run) owners.delete(run.file)
  }

  function prune (now) {
    for (const [key, run] of runs) {
      if (run.expires < now) {
        release(run)
        runs.delete(key)
      }
    }
  }

  // Creates a new file. Never opens an existing one. The new file belongs to `run` (or to
  // no run at all when run is null).
  async function createExclusive (dir, base, ext, content, run = null) {
    for (let i = 0; i < CREATE_ATTEMPTS; i++) {
      const name = i === 0 ? base + ext : `${base}_${randomSuffix()}${ext}`
      const file = targetInside(dir, name)
      let fh
      try {
        fh = await fs.promises.open(file, 'wx')
      } catch (err) {
        if (err.code !== 'EEXIST') throw err
        continue
      }
      // Claimed as soon as it exists, before any other write can be scheduled
      if (run) owners.set(file, run)
      else owners.delete(file)
      try {
        await fh.writeFile(content)
        return file
      } finally {
        await fh.close()
      }
    }
    throw new Error(`no free file name for ${base}${ext} in ${dir}`)
  }

  // Replaces the content of the run's file, but only while the run still owns that name.
  // Never creates a file. Returns false if the file is gone or the name belongs to another run.
  async function rewriteOwned (dir, run, content) {
    if (owners.get(run.file) !== run) return false
    let fh
    try {
      fh = await fs.promises.open(targetInside(dir, path.basename(run.file)), 'r+')
    } catch (err) {
      if (err.code === 'ENOENT') return false
      throw err
    }
    try {
      if (owners.get(run.file) !== run) return false // claimed by another run meanwhile
      await fh.truncate(0)
      await fh.writeFile(content)
      return true
    } finally {
      await fh.close()
    }
  }

  // First write for (scope, dir, name, token) creates a new file; later writes with the same
  // token update that file only. Writes for one run are applied in arrival order.
  // `scope` keeps the routes apart: a token used on /save never reaches a /savecoop file.
  function owned (dir, base, ext, content, token, scope = '') {
    if (!token) return createExclusive(dir, base, ext, content)
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex')
    const key = [scope, dir, base + ext, tokenHash].join('\0')
    const now = Date.now()
    let run = runs.get(key)
    if (!run || run.expires < now) {
      if (run) {
        release(run)
        runs.delete(key)
      }
      if (runs.size >= MAX_TRACKED_RUNS) prune(now)
      if (runs.size >= MAX_TRACKED_RUNS) return createExclusive(dir, base, ext, content)
      run = { file: null, queue: Promise.resolve() }
      runs.set(key, run)
    }
    run.expires = now + RUN_TTL_MS
    const result = run.queue.then(async () => {
      // First save, or the run's file was removed or its name now belongs to another run:
      // start a new file
      if (run.file === null || !(await rewriteOwned(dir, run, content))) {
        release(run)
        run.file = await createExclusive(dir, base, ext, content, run)
      }
      return run.file
    })
    run.queue = result.catch(() => {})
    return result
  }

  return { createExclusive, owned }
}

// options (all optional; defaults are the production settings):
//   dataRoot             DATA_PATH
//   fallbackDir          data/free
//   studyDefinitionsDir  public/study
//   extraStudies         $SAVE_STUDIES: studies without a definition that may still be saved to
function registerDataSaveRoutes (app, options = {}) {
  const dataRoot = options.dataRoot || process.env.DATA_PATH || null
  const fallbackDir = path.resolve(options.fallbackDir || path.join('data', 'free'))
  const studyDefinitionsDir = options.studyDefinitionsDir || STUDY_DIR
  const extraStudies = options.extraStudies || splitList(process.env.SAVE_STUDIES)
  const writer = createResultWriter()

  // Tries the study directory, then the fallback directory.
  // mode 'owned' (with token and scope) or 'exclusive'
  async function save ({ study, base, ext, content, mode, token, scope }) {
    const dirs = []
    const studyDir = resolveStudyDir(dataRoot, study, knownStudies(studyDefinitionsDir, extraStudies))
    if (studyDir) dirs.push(studyDir)
    if (isDirectory(fallbackDir)) dirs.push(fallbackDir)
    if (dirs.length === 0) throw new Error('no study or fallback directory available')

    let lastErr
    for (const dir of dirs) {
      try {
        if (mode === 'owned') return await writer.owned(dir, base, ext, content, token, scope)
        return await writer.createExclusive(dir, base, ext, content)
      } catch (err) {
        lastErr = err
        logger.error(err, `could not save ${base}${ext} in ${dir}`)
      }
    }
    throw lastErr
  }

  function expInfoOf (req) {
    const info = req.body && req.body.expInfo
    return info && typeof info === 'object' && !Array.isArray(info) ? info : null
  }

  function isTrialsData (data) {
    return data !== null && typeof data === 'object'
  }

  app.post('/save', async (req, res) => {
    const info = expInfoOf(req)
    if (!info || !isTrialsData(req.body.trials_data)) return res.status(400).send('invalid data')
    try {
      const csv = await toCsv(req.body.trials_data)
      const base = [info.task, info.participant, info.session, info.date].map((v) => safeComponent(v)).join('_')
      // Proof that this run created the file: the page's own token, else the browser's
      // save-session cookie (issued here if the request has none, so it can only create)
      const token = saveToken(req.body.save_token) || saveSessionToken(req, res)
      const file = await save({ study: info.study, base, ext: '.csv', content: csv, mode: 'owned', token, scope: 'save' })
      logger.info(`${file} saved`)
      res.status(200).send('data saved')
    } catch (err) {
      logger.error(err, '/save failed')
      res.status(500).send('could not save')
    }
  })

  app.post('/savecoop', async (req, res) => {
    const info = expInfoOf(req)
    if (!info || !isTrialsData(req.body.trials_data)) return res.status(400).send('invalid data')
    try {
      const csv = await toCsv(req.body.trials_data)
      const runId = typeof info.run_id === 'string' ? info.run_id.split('.')[0] : info.run_id
      const base = [info.task, info.participant, info.session, runId, info.date].map((v) => safeComponent(v)).join('_')
      const file = await save({
        study: info.study,
        base,
        ext: '.csv',
        content: csv,
        mode: 'owned',
        token: saveToken(req.body.save_token),
        scope: 'coop'
      })
      logger.info(`${file} saved`)
      res.status(200).send('data saved')
    } catch (err) {
      logger.error(err, '/savecoop failed')
      res.status(500).send('could not save')
    }
  })

  app.post('/saveAudio', async (req, res) => {
    const info = expInfoOf(req)
    const base64 = req.body && req.body.base64data
    if (!info || typeof base64 !== 'string') return res.status(400).send('invalid data')
    try {
      const audio = Buffer.from(base64.replace(/^data:audio\/\w+;base64,/, ''), 'base64')
      const c = (v) => safeComponent(v)
      const base = `${c(info.task)}_${c(info.participant)}_B${c(info.block)}_${c(info.session)}_${c(info.date)}`
      const file = await save({ study: info.study, base, ext: '.wav', content: audio, mode: 'exclusive' })
      logger.info(`${file} saved`)
      res.send('audio saved')
    } catch (err) {
      logger.error(err, '/saveAudio failed')
      res.status(500).send('could not save')
    }
  })
}

module.exports = {
  registerDataSaveRoutes,
  saveSessionMiddleware,
  createResultWriter,
  safeComponent,
  resolveStudyDir,
  knownStudies,
  COMPONENT_MAX,
  SAVE_COOKIE
}
