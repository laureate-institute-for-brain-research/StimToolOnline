// Regression tests for POST /savecoop, /save and /saveAudio (CWE-22 path traversal,
// silent overwrite of result files, and CWE-639: an unauthenticated /save truncating any
// result file whose name it could guess, in any directory under DATA_PATH). All data is
// synthetic and every file lives in a fresh temp directory.
//
//   npm test

const test = require('tape')
const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')
const crypto = require('crypto')

process.env.LOG_LEVEL = 'silent'

const express = require('express')
const bodyParser = require('body-parser')
const expressSanitizer = require('express-sanitizer')
const {
  registerDataSaveRoutes, saveSessionMiddleware, safeComponent, resolveStudyDir, knownStudies, COMPONENT_MAX, SAVE_COOKIE
} = require('../datasave')

// scratch/
//   data/STUDY_A/        valid study directory (has a study definition)
//   data/STUDY_A/nested/ exists, but is not directly under the data root
//   data/HIT_CODES/      exists directly under the data root, but is not a study
//   studydefs/           study definitions (stands in for public/study)
//   free/                fallback directory
//   outside/             must never be written by any request
const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'datasave-test-')))
const dataRoot = path.join(scratch, 'data')
const studyDir = path.join(dataRoot, 'STUDY_A')
const nestedDir = path.join(studyDir, 'nested')
const nonStudyDir = path.join(dataRoot, 'HIT_CODES')
const defsDir = path.join(scratch, 'studydefs')
const fallbackDir = path.join(scratch, 'free')
const outsideDir = path.join(scratch, 'outside')
for (const d of [dataRoot, studyDir, nestedDir, nonStudyDir, defsDir, fallbackDir, outsideDir]) fs.mkdirSync(d, { recursive: true })
fs.writeFileSync(path.join(defsDir, 'STUDY_A_T1.json'), '{"order":[]}')
const STUDIES = new Set(['STUDY_A'])

const DATE = '2026-11-17_14h05.33.123' // psychojs MonotonicClock.getDateStr() format
const TRIALS = [{ trial: 1, response: 'SYNTH_LEFT' }, { trial: 2, response: 'SYNTH_RIGHT' }]
const token = () => crypto.randomBytes(16).toString('hex')
const unique = (prefix) => `${prefix}-${crypto.randomBytes(6).toString('hex')}`
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function coopInfo (overrides = {}) {
  return { participant: 'SYN001', session: 'T1', run_id: 'Pilot_R1_NEW.json', date: DATE, study: 'STUDY_A', ...overrides }
}

function buildApp (register) {
  const app = express()
  app.use(bodyParser.urlencoded({ extended: true, parameterLimit: 1000000, limit: '100mb' }))
  app.use(bodyParser.json({ limit: '100mb' }))
  app.use(expressSanitizer())
  register(app)
  return app
}

function listen (app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server))
  })
}

function request (server, method, route, body, headers = {}) {
  const payload = body === undefined ? undefined : JSON.stringify(body)
  const { port } = server.address()
  if (payload !== undefined) {
    headers = { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), ...headers }
  }
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: route, method, headers }, (res) => {
      let text = ''
      res.on('data', (c) => { text += c })
      res.on('end', () => resolve({ status: res.statusCode, text, headers: res.headers }))
    })
    req.on('error', reject)
    req.end(payload)
  })
}
const post = (server, route, body, headers) => request(server, 'POST', route, body, headers)

// A browser's save-session cookie, as a request header
const saveCookie = (value) => ({ Cookie: `other=1; ${SAVE_COOKIE}=${value}` })
// The save-session cookie a response set, or null
function issuedCookie (res) {
  const line = (res.headers['set-cookie'] || []).find((c) => c.startsWith(SAVE_COOKIE + '='))
  return line ? line.slice(SAVE_COOKIE.length + 1).split(';')[0] : null
}

// Every file under dir, as absolute paths
function walk (dir) {
  const out = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walk(p))
    else out.push(p)
  }
  return out.sort()
}

// Path -> content for every file in scratch, so "nothing changed" can be asserted exactly
function snapshot () {
  const snap = {}
  for (const f of walk(scratch)) snap[f] = fs.readFileSync(f, 'base64')
  return snap
}

function clearResults () {
  for (const dir of [studyDir, fallbackDir]) {
    for (const f of fs.readdirSync(dir)) {
      const p = path.join(dir, f)
      if (fs.statSync(p).isFile()) fs.unlinkSync(p)
    }
  }
}

const results = (dir) => fs.readdirSync(dir).filter((f) => fs.statSync(path.join(dir, f)).isFile()).sort()

// Files created by the request batch: anything new, anywhere under scratch
function created (before) {
  return Object.keys(snapshot()).filter((f) => !(f in before))
}

const TRAVERSALS = [
  '../outside',
  '../../outside',
  '..\\..\\outside',
  '../'.repeat(30) + path.join(outsideDir, 'x').replace(/^[A-Za-z]:/, ''),
  outsideDir,
  'x/../../../outside',
  '..',
  '.',
  '%2e%2e%2foutside',
  'a\u0000/../../outside'
]

let server

test('setup', async (t) => {
  server = await listen(buildApp((app) => registerDataSaveRoutes(app, { dataRoot, fallbackDir, studyDefinitionsDir: defsDir })))
  t.end()
})

test('safeComponent reduces any input to one bounded, separator-free component', (t) => {
  t.equal(safeComponent('SYN001'), 'SYN001')
  t.equal(safeComponent(DATE), DATE, 'psychojs date format is preserved')
  t.equal(safeComponent('Pilot_R1-NEW'), 'Pilot_R1-NEW')
  t.equal(safeComponent('2026/11/17'), '2026_11_17', 'slash replaced as before')
  t.equal(safeComponent('.hidden'), 'hidden')
  t.equal(safeComponent(undefined), 'undefined', 'missing field keeps the legacy "undefined" name part')
  t.equal(safeComponent(''), 'undefined')
  t.equal(safeComponent(['a']), 'undefined')
  t.equal(safeComponent({ a: 1 }), 'undefined')
  t.equal(safeComponent(3), '3')
  t.equal(safeComponent('Z'.repeat(500)).length, COMPONENT_MAX)

  const nasty = [...TRAVERSALS, '../../../etc/passwd', '..', '...', '....//', '/', '\\', 'C:\\Windows',
    '<script>x</script>', 'a b', '\u2028', 'é/..', '.' + '/'.repeat(10)]
  for (const v of nasty) {
    const s = safeComponent(v)
    t.ok(/^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(s), `${JSON.stringify(v)} -> ${s} uses the allowlist, no leading dot`)
    t.notOk(s.includes('..'), `${JSON.stringify(v)} -> no ".."`)
    t.ok(s.length <= COMPONENT_MAX)
  }
  t.end()
})

test('study must be a known study with a directory directly under the data root', (t) => {
  t.equal(resolveStudyDir(dataRoot, 'STUDY_A', STUDIES), studyDir)
  for (const bad of [...TRAVERSALS, 'STUDY_A/nested', 'STUDY_A\\nested', 'NO_SUCH_STUDY', studyDir,
    '', undefined, ['STUDY_A'], { s: 'STUDY_A' }, 'STUDY_A/', './STUDY_A', 'STUDY_A/..']) {
    t.equal(resolveStudyDir(dataRoot, bad, new Set([...STUDIES, bad])), null, `study ${JSON.stringify(bad)} rejected`)
  }
  t.equal(resolveStudyDir(undefined, 'STUDY_A', STUDIES), null, 'no DATA_PATH, no study directory')
  t.equal(resolveStudyDir(dataRoot, 'HIT_CODES', STUDIES), null, 'existing top-level directory that is not a study')
  t.equal(resolveStudyDir(dataRoot, 'STUDY_A'), null, 'no list of known studies, no study directory')
  t.equal(resolveStudyDir(dataRoot, 'STUDY_A', ['STUDY_A']), null, 'known studies must be a Set')
  t.end()
})

test('known studies come from study definitions plus an explicit allowlist', (t) => {
  const defs = path.join(scratch, 'defs-known')
  fs.mkdirSync(path.join(defs, 'DIR_STUDY_T1.json'), { recursive: true }) // a directory, not a definition
  for (const f of ['CANON_A1_HAPPY_PM1_T2.json', 'AMPA_TLFB_Week-1.json', 'WB_Pilot_T1.json', 'notes.txt', 'NoSession.json', 'bad name_T1.json']) {
    fs.writeFileSync(path.join(defs, f), '{}')
  }
  const known = knownStudies(defs, ['EXTRA_STUDY', '../bad', '', 3])
  for (const s of ['CANON', 'CANON_A1', 'CANON_A1_HAPPY', 'CANON_A1_HAPPY_PM1', 'AMPA', 'AMPA_TLFB', 'WB', 'WB_Pilot', 'EXTRA_STUDY']) {
    t.ok(known.has(s), `${s} is known`)
  }
  for (const s of ['CANON_A1_HAPPY_PM1_T2', 'T2', 'DIR_STUDY', 'NoSession', 'notes', 'bad name', 'bad', '../bad', 'HIT_CODES']) {
    t.notOk(known.has(s), `${s} is not known`)
  }
  t.deepEqual([...knownStudies(path.join(scratch, 'no-such-defs'), ['X'])], ['X'], 'missing definitions directory: allowlist only')
  // The real definitions: the CANON surveys post study 'CANON', dashboard rows post <study>
  const real = knownStudies()
  t.ok(real.has('CANON') && real.has('CANON_A1_HAPPY_PM1') && real.has('WB_Pilot'), 'real public/study definitions are read')
  t.end()
})

test('/savecoop writes the expected file name in the study directory', async (t) => {
  clearResults()
  const r = await post(server, '/savecoop', { trials_data: TRIALS, expInfo: coopInfo(), save_token: token() })
  t.equal(r.status, 200)
  t.deepEqual(results(studyDir), [`undefined_SYN001_T1_Pilot_R1_NEW_${DATE}.csv`], 'same name the old handler produced')
  t.ok(fs.readFileSync(path.join(studyDir, results(studyDir)[0]), 'utf8').includes('SYNTH_RIGHT'))
  t.deepEqual(results(fallbackDir), [])
  t.end()
})

test('/savecoop: path traversal in any field never leaves the study or fallback directory', async (t) => {
  clearResults()
  // Existing files an attacker would target (names follow the *_<date>.csv pattern)
  fs.writeFileSync(path.join(outsideDir, `undefined_SYN001_T1_R1_${DATE}.csv`), 'original\n')
  fs.writeFileSync(path.join(dataRoot, `undefined_SYN001_T1_R1_${DATE}.csv`), 'original\n')
  const tmpTarget = unique('pwned')
  const before = snapshot()

  const fields = ['study', 'task', 'participant', 'session', 'run_id', 'date']
  for (const field of fields) {
    for (const value of [...TRAVERSALS, `../../outside/${tmpTarget}`, `/tmp/${tmpTarget}`]) {
      const r = await post(server, '/savecoop', {
        trials_data: [{ trial: 1, response: 'ATTACK' }],
        expInfo: coopInfo({ run_id: 'R1', [field]: value }),
        save_token: token()
      })
      t.equal(r.status, 200, `${field}=${JSON.stringify(value)} handled`)
    }
  }
  // study pointing at a nested directory or a missing one goes to the fallback
  for (const study of ['STUDY_A/nested', 'NO_SUCH_STUDY']) {
    await post(server, '/savecoop', { trials_data: TRIALS, expInfo: coopInfo({ study }), save_token: token() })
  }

  const after = snapshot()
  for (const f of Object.keys(before)) t.equal(after[f], before[f], `existing ${path.relative(scratch, f)} untouched`)
  const newFiles = created(before)
  t.ok(newFiles.length > 0, 'requests were saved somewhere')
  for (const f of newFiles) {
    t.ok(path.dirname(f) === studyDir || path.dirname(f) === fallbackDir, `${path.relative(scratch, f)} is inside STUDY_A/ or free/`)
  }
  t.deepEqual(results(nestedDir), [], 'nothing written to a nested directory')
  t.deepEqual(fs.readdirSync(outsideDir), [`undefined_SYN001_T1_R1_${DATE}.csv`], 'outside/ unchanged')
  t.notOk(fs.existsSync(path.join(os.tmpdir(), tmpTarget)), 'nothing created in the system temp directory')
  t.end()
})

test('/savecoop: identical expInfo twice never replaces the first file', async (t) => {
  clearResults()
  const first = await post(server, '/savecoop', { trials_data: [{ trial: 1, response: 'FIRST' }], expInfo: coopInfo() })
  t.equal(first.status, 200)
  const firstName = `undefined_SYN001_T1_Pilot_R1_NEW_${DATE}.csv`
  t.deepEqual(results(studyDir), [firstName])
  const original = fs.readFileSync(path.join(studyDir, firstName), 'utf8')

  // No token, another token, and a token-less JSON fd-style value: none may replace it
  await post(server, '/savecoop', { trials_data: [{ trial: 1, response: 'SECOND' }], expInfo: coopInfo() })
  await post(server, '/savecoop', { trials_data: [{ trial: 1, response: 'THIRD' }], expInfo: coopInfo(), save_token: token() })
  await post(server, '/savecoop', { trials_data: [{ trial: 1, response: 'FOURTH' }], expInfo: coopInfo(), save_token: ['x'.repeat(32)] })

  t.equal(fs.readFileSync(path.join(studyDir, firstName), 'utf8'), original, 'first file intact')
  const files = results(studyDir)
  t.equal(files.length, 4, 'each later request got its own file')
  const contents = files.map((f) => fs.readFileSync(path.join(studyDir, f), 'utf8'))
  for (const word of ['FIRST', 'SECOND', 'THIRD', 'FOURTH']) {
    t.equal(contents.filter((c) => c.includes(word)).length, 1, `${word} saved exactly once`)
  }
  for (const f of files.filter((f) => f !== firstName)) {
    t.ok(/^undefined_SYN001_T1_Pilot_R1_NEW_2026-11-17_14h05\.33\.123_[0-9a-f]{8}\.csv$/.test(f), `${f} has a server suffix`)
  }
  t.end()
})

test('/savecoop: a file that already exists is never replaced, even with a fresh token', async (t) => {
  clearResults()
  const name = `undefined_SYN001_T1_Pilot_R1_NEW_${DATE}.csv`
  fs.writeFileSync(path.join(studyDir, name), 'earlier run\n')
  await post(server, '/savecoop', { trials_data: TRIALS, expInfo: coopInfo(), save_token: token() })
  t.equal(fs.readFileSync(path.join(studyDir, name), 'utf8'), 'earlier run\n')
  t.equal(results(studyDir).length, 2)
  t.end()
})

test('/savecoop: one run (same token) keeps updating its own single file', async (t) => {
  clearResults()
  const runToken = token()
  const rows = []
  for (let i = 1; i <= 5; i++) {
    rows.push({ trial: i, response: `SYNTH_${i}` })
    const r = await post(server, '/savecoop', { trials_data: rows, expInfo: coopInfo(), save_token: runToken })
    t.equal(r.status, 200)
  }
  t.deepEqual(results(studyDir), [`undefined_SYN001_T1_Pilot_R1_NEW_${DATE}.csv`], 'progressive saves use one file')
  const content = fs.readFileSync(path.join(studyDir, results(studyDir)[0]), 'utf8')
  t.ok(content.includes('SYNTH_1') && content.includes('SYNTH_5'), 'file holds the latest cumulative data')

  // An attacker who copies the expInfo but not the token cannot replace it
  await post(server, '/savecoop', { trials_data: [{ trial: 1, response: 'ATTACK' }], expInfo: coopInfo(), save_token: token() })
  t.equal(fs.readFileSync(path.join(studyDir, `undefined_SYN001_T1_Pilot_R1_NEW_${DATE}.csv`), 'utf8'), content)

  // Concurrent saves from one run still end up in one file
  clearResults()
  const concurrentToken = token()
  await Promise.all([1, 2, 3, 4, 5].map((i) => post(server, '/savecoop', {
    trials_data: rows.slice(0, i),
    expInfo: coopInfo({ session: 'T2' }),
    save_token: concurrentToken
  })))
  t.deepEqual(results(studyDir), [`undefined_SYN001_T2_Pilot_R1_NEW_${DATE}.csv`], 'concurrent saves use one file')
  t.end()
})

const SAVE_INFO = { task: 'synthetic_task', participant: 'SYN002', session: 'T1', date: '2026_11_17_14_05', study: 'STUDY_A' }
const SAVE_NAME = 'synthetic_task_SYN002_T1_2026_11_17_14_05.csv'
const SUFFIXED_SAVE_NAME = /^synthetic_task_SYN002_T1_2026_11_17_14_05_[0-9a-f]{8}\.csv$/

test('/save: same confinement; nothing outside the study or fallback directory is touched', async (t) => {
  clearResults()
  let r = await post(server, '/save', { trials_data: TRIALS, expInfo: SAVE_INFO })
  t.equal(r.status, 200)
  t.deepEqual(results(studyDir), [SAVE_NAME], 'same name the old handler produced')

  fs.writeFileSync(path.join(outsideDir, 'victim_SYN002_T1_x.csv'), 'original\n')
  const before = snapshot()
  for (const field of ['study', 'task', 'participant', 'session', 'date']) {
    for (const value of TRAVERSALS) {
      r = await post(server, '/save', { trials_data: TRIALS, expInfo: { ...SAVE_INFO, [field]: value } })
      t.equal(r.status, 200, `${field}=${JSON.stringify(value)} handled`)
    }
  }
  const after = snapshot()
  for (const f of Object.keys(before)) t.equal(after[f], before[f], `${path.relative(scratch, f)} untouched`)
  for (const f of created(before)) {
    t.ok(path.dirname(f) === studyDir || path.dirname(f) === fallbackDir, `${path.relative(scratch, f)} is inside STUDY_A/ or free/`)
  }
  t.end()
})

test('/save: a request that cannot prove it created a file never truncates or replaces it', async (t) => {
  clearResults()
  // The victim's run: progressive saves from one browser (its save-session cookie)
  const victimCookie = token()
  await post(server, '/save', { trials_data: [{ trial: 1, response: 'VICTIM_1' }], expInfo: SAVE_INFO }, saveCookie(victimCookie))
  await post(server, '/save', { trials_data: TRIALS.concat([{ trial: 3, response: 'VICTIM_3' }]), expInfo: SAVE_INFO }, saveCookie(victimCookie))
  t.deepEqual(results(studyDir), [SAVE_NAME], 'victim run kept one file')
  const victimFile = path.join(studyDir, SAVE_NAME)
  const original = fs.readFileSync(victimFile)
  t.ok(original.toString().includes('VICTIM_3'), 'victim file holds the latest data')
  // A result file written by some earlier server or by staff, never seen by this process
  const earlierName = 'synthetic_task_SYN009_T1_2026_11_17_09_00.csv'
  fs.writeFileSync(path.join(studyDir, earlierName), 'earlier,run\n1,SYNTH\n')
  const before = snapshot()

  // Same name fields, every kind of missing or wrong proof, empty and forged data
  const attacks = [
    [{ trials_data: [], expInfo: SAVE_INFO }, {}],
    [{ trials_data: {}, expInfo: SAVE_INFO }, {}],
    [{ trials_data: [{ trial: 1, response: 'FORGED' }], expInfo: SAVE_INFO }, {}],
    [{ trials_data: [{ trial: 1, response: 'FORGED' }], expInfo: SAVE_INFO }, saveCookie(token())],
    [{ trials_data: [{ trial: 1, response: 'FORGED' }], expInfo: SAVE_INFO, save_token: token() }, {}],
    [{ trials_data: [{ trial: 1, response: 'FORGED' }], expInfo: SAVE_INFO, save_token: token() }, saveCookie(token())],
    [{ trials_data: [{ trial: 1, response: 'FORGED' }], expInfo: SAVE_INFO }, saveCookie('short')],
    [{ trials_data: [{ trial: 1, response: 'FORGED' }], expInfo: SAVE_INFO, save_token: ['x'.repeat(32)] }, {}],
    [{ trials_data: [{ trial: 1, response: 'FORGED' }], expInfo: { ...SAVE_INFO, participant: 'SYN009', date: '2026_11_17_09_00' } }, {}],
    [{ trials_data: [{ trial: 1, response: 'FORGED' }], expInfo: { ...SAVE_INFO, participant: 'SYN009', date: '2026_11_17_09_00' } }, saveCookie(victimCookie)]
  ]
  for (const [body, headers] of attacks) {
    const r = await post(server, '/save', body, headers)
    t.equal(r.status, 200, 'attack request answered like a normal save')
  }
  const after = snapshot()
  for (const f of Object.keys(before)) t.equal(after[f], before[f], `${path.relative(scratch, f)} byte-identical`)
  t.ok(fs.readFileSync(victimFile).equals(original), 'victim file byte-identical')
  const newFiles = created(before)
  t.equal(newFiles.length, attacks.length, 'every attack request got a new, distinct file instead')
  for (const f of newFiles) {
    t.equal(path.dirname(f), studyDir)
    t.ok(/_[0-9a-f]{8}\.csv$/.test(f), `${path.basename(f)} has a server suffix`)
  }
  t.end()
})

test('/save: one run keeps updating its own single file (cookie or page token)', async (t) => {
  clearResults()
  // A browser without the cookie gets one on its first save, and the next save uses it
  const rows = []
  rows.push({ trial: 1, response: 'SYNTH_1' })
  const first = await post(server, '/save', { trials_data: rows, expInfo: SAVE_INFO })
  const issued = issuedCookie(first)
  t.ok(issued && /^[0-9a-f]{48}$/.test(issued), 'first save issues a save-session cookie')
  const setCookie = first.headers['set-cookie'].find((c) => c.startsWith(SAVE_COOKIE + '='))
  t.ok(/;\s*HttpOnly/i.test(setCookie) && /;\s*SameSite=Lax/i.test(setCookie) && /;\s*Path=\//i.test(setCookie), 'cookie is HttpOnly, SameSite=Lax, Path=/')
  for (let i = 2; i <= 4; i++) {
    rows.push({ trial: i, response: `SYNTH_${i}` })
    const r = await post(server, '/save', { trials_data: rows, expInfo: SAVE_INFO }, saveCookie(issued))
    t.equal(r.status, 200)
    t.equal(issuedCookie(r), null, 'no new cookie when the request has one')
  }
  t.deepEqual(results(studyDir), [SAVE_NAME], 'progressive saves use one file')
  t.ok(fs.readFileSync(path.join(studyDir, SAVE_NAME), 'utf8').includes('SYNTH_4'), 'file holds the latest cumulative data')

  // A page token works the same way, and takes precedence over the cookie
  clearResults()
  const pageToken = token()
  for (let i = 1; i <= 3; i++) {
    await post(server, '/save', { trials_data: rows.slice(0, i), expInfo: SAVE_INFO, save_token: pageToken }, saveCookie(token()))
  }
  t.deepEqual(results(studyDir), [SAVE_NAME], 'page-token saves use one file')
  t.ok(fs.readFileSync(path.join(studyDir, SAVE_NAME), 'utf8').includes('SYNTH_3'))

  // Concurrent saves from one browser still end up in one file
  clearResults()
  const cookie = token()
  await Promise.all([1, 2, 3, 4].map((i) => post(server, '/save', { trials_data: rows.slice(0, i), expInfo: SAVE_INFO }, saveCookie(cookie))))
  t.deepEqual(results(studyDir), [SAVE_NAME], 'concurrent saves use one file')
  t.end()
})

test('/save: a request crafted to equal a /savecoop file name never touches that file', async (t) => {
  clearResults()
  const coopToken = token()
  await post(server, '/savecoop', { trials_data: TRIALS, expInfo: coopInfo(), save_token: coopToken })
  const coopName = `undefined_SYN001_T1_Pilot_R1_NEW_${DATE}.csv`
  t.deepEqual(results(studyDir), [coopName])
  const before = snapshot()

  // task_participant_session_date == undefined_SYN001_T1_Pilot_R1_NEW_<DATE>
  const crafted = { task: 'undefined', participant: 'SYN001', session: 'T1_Pilot_R1_NEW', date: DATE, study: 'STUDY_A' }
  t.equal([crafted.task, crafted.participant, crafted.session, crafted.date].join('_') + '.csv', coopName, 'crafted name matches')
  await post(server, '/save', { trials_data: [{ trial: 1, response: 'FORGED' }], expInfo: crafted })
  await post(server, '/save', { trials_data: [{ trial: 1, response: 'FORGED' }], expInfo: crafted }, saveCookie(token()))
  // Even the coop run's own token, replayed on /save, is a different (per-route) owner.
  // Sent as body token and then as cookie, it is one /save owner: the second request
  // updates the file the first one created, never the coop file.
  await post(server, '/save', { trials_data: [{ trial: 1, response: 'FORGED' }], expInfo: crafted, save_token: coopToken })
  await post(server, '/save', { trials_data: [{ trial: 1, response: 'FORGED' }], expInfo: crafted }, saveCookie(coopToken))

  const after = snapshot()
  for (const f of Object.keys(before)) t.equal(after[f], before[f], `${path.relative(scratch, f)} byte-identical`)
  const crafts = created(before)
  t.equal(crafts.length, 3, 'three distinct owners, three new files')
  for (const f of crafts) t.ok(/_[0-9a-f]{8}\.csv$/.test(f), `${path.basename(f)} is a new suffixed file`)

  // And the reverse: a /save run's file is not reachable through /savecoop
  clearResults()
  const runToken = token()
  await post(server, '/save', { trials_data: TRIALS, expInfo: crafted, save_token: runToken })
  const saved = snapshot()
  await post(server, '/savecoop', { trials_data: [{ trial: 1, response: 'FORGED' }], expInfo: coopInfo(), save_token: runToken })
  const now = snapshot()
  for (const f of Object.keys(saved)) t.equal(now[f], saved[f], `${path.relative(scratch, f)} byte-identical after /savecoop`)
  t.end()
})

test('a run whose file was removed and recreated by another run never touches the new file', async (t) => {
  clearResults()
  const first = token()
  await post(server, '/save', { trials_data: [{ trial: 1, response: 'FIRST_RUN' }], expInfo: SAVE_INFO }, saveCookie(first))
  fs.unlinkSync(path.join(studyDir, SAVE_NAME)) // e.g. staff removed it
  await post(server, '/save', { trials_data: [{ trial: 1, response: 'SECOND_RUN' }], expInfo: SAVE_INFO }, saveCookie(token()))
  const secondRun = fs.readFileSync(path.join(studyDir, SAVE_NAME))
  t.ok(secondRun.toString().includes('SECOND_RUN'), 'second run owns the name now')

  await post(server, '/save', { trials_data: [{ trial: 2, response: 'FIRST_RUN_AGAIN' }], expInfo: SAVE_INFO }, saveCookie(first))
  t.ok(fs.readFileSync(path.join(studyDir, SAVE_NAME)).equals(secondRun), 'second run file byte-identical')
  const files = results(studyDir)
  t.equal(files.length, 2)
  const other = files.find((f) => f !== SAVE_NAME)
  t.ok(SUFFIXED_SAVE_NAME.test(other), 'first run continued in a new file')
  t.ok(fs.readFileSync(path.join(studyDir, other), 'utf8').includes('FIRST_RUN_AGAIN'))
  t.end()
})

test('only known studies are written: other top-level directories of DATA_PATH are never used', async (t) => {
  clearResults()
  fs.writeFileSync(path.join(nonStudyDir, `synthetic_task_SYN002_T1_${DATE}.csv`), 'codes\n')
  const before = snapshot()
  for (const study of ['HIT_CODES', 'NO_SUCH_STUDY']) {
    const info = { ...SAVE_INFO, date: DATE, study }
    await post(server, '/save', { trials_data: TRIALS, expInfo: info })
    await post(server, '/savecoop', { trials_data: TRIALS, expInfo: coopInfo({ study }), save_token: token() })
    const audio = 'data:audio/wav;base64,' + Buffer.from('RIFF-synthetic-audio').toString('base64')
    await post(server, '/saveAudio', { base64data: audio, expInfo: { ...info, block: '1' } })
  }
  const after = snapshot()
  for (const f of Object.keys(before)) t.equal(after[f], before[f], `${path.relative(scratch, f)} untouched`)
  t.deepEqual(fs.readdirSync(nonStudyDir), [`synthetic_task_SYN002_T1_${DATE}.csv`], 'nothing created in the non-study directory')
  const newFiles = created(before)
  t.equal(newFiles.length, 6, 'every request was saved')
  for (const f of newFiles) t.equal(path.dirname(f), fallbackDir, `${path.basename(f)} went to the fallback directory`)

  // An explicit allowlist entry makes a study without a definition usable
  const s = await listen(buildApp((app) => registerDataSaveRoutes(app, {
    dataRoot, fallbackDir, studyDefinitionsDir: defsDir, extraStudies: ['HIT_CODES']
  })))
  const r = await post(s, '/save', { trials_data: TRIALS, expInfo: { ...SAVE_INFO, study: 'HIT_CODES' } })
  s.close()
  t.equal(r.status, 200)
  t.ok(fs.existsSync(path.join(nonStudyDir, SAVE_NAME)), 'allowlisted study directory is written')
  fs.unlinkSync(path.join(nonStudyDir, SAVE_NAME))
  t.end()
})

test('saveSessionMiddleware issues the save-session cookie on page loads only', async (t) => {
  const app = express()
  app.use(saveSessionMiddleware())
  app.get('*', (req, res) => res.send('ok'))
  const s = await listen(app)
  const page = await request(s, 'GET', '/js/surveys/synthetic/index.html', undefined, { Accept: 'text/html,application/xhtml+xml,*/*;q=0.8' })
  const asset = await request(s, 'GET', '/js/StimToolLib.js', undefined, { Accept: '*/*' })
  const again = await request(s, 'GET', '/', undefined, { Accept: 'text/html', ...saveCookie(token()) })
  const bad = await request(s, 'GET', '/', undefined, { Accept: 'text/html', ...saveCookie('not-a-token') })
  s.close()
  t.ok(/^[0-9a-f]{48}$/.test(issuedCookie(page) || ''), 'page load gets a cookie')
  t.equal(issuedCookie(asset), null, 'asset request does not')
  t.equal(issuedCookie(again), null, 'an existing cookie is kept')
  t.ok(/^[0-9a-f]{48}$/.test(issuedCookie(bad) || ''), 'a malformed cookie is replaced')
  t.end()
})

test('/saveAudio: confined and never overwrites', async (t) => {
  clearResults()
  const audio = 'data:audio/wav;base64,' + Buffer.from('RIFF-synthetic-audio').toString('base64')
  const info = { task: 'synthetic_task', participant: 'SYN003', block: '1', session: 'T1', date: '2026_11_17', study: 'STUDY_A' }
  let r = await post(server, '/saveAudio', { base64data: audio, expInfo: info })
  t.equal(r.status, 200)
  const name = 'synthetic_task_SYN003_B1_T1_2026_11_17.wav'
  t.deepEqual(results(studyDir), [name])
  t.equal(fs.readFileSync(path.join(studyDir, name), 'utf8'), 'RIFF-synthetic-audio')

  r = await post(server, '/saveAudio', { base64data: 'data:audio/wav;base64,' + Buffer.from('OTHER').toString('base64'), expInfo: info })
  t.equal(fs.readFileSync(path.join(studyDir, name), 'utf8'), 'RIFF-synthetic-audio', 'first file intact')
  t.equal(results(studyDir).length, 2)

  const before = snapshot()
  for (const field of ['study', 'task', 'participant', 'block', 'session', 'date']) {
    for (const value of TRAVERSALS) {
      await post(server, '/saveAudio', { base64data: audio, expInfo: { ...info, [field]: value } })
    }
  }
  const after = snapshot()
  for (const f of Object.keys(before)) t.equal(after[f], before[f], `${path.relative(scratch, f)} untouched`)
  for (const f of created(before)) {
    t.ok(path.dirname(f) === studyDir || path.dirname(f) === fallbackDir, `${path.relative(scratch, f)} is inside STUDY_A/ or free/`)
  }
  t.end()
})

test('malformed bodies are rejected and nothing is written', async (t) => {
  clearResults()
  const before = snapshot()
  for (const route of ['/save', '/savecoop']) {
    t.equal((await post(server, route, {})).status, 400)
    t.equal((await post(server, route, { trials_data: TRIALS })).status, 400)
    t.equal((await post(server, route, { trials_data: TRIALS, expInfo: ['x'] })).status, 400)
    t.equal((await post(server, route, { trials_data: TRIALS, expInfo: 'x' })).status, 400)
    t.equal((await post(server, route, { trials_data: 'x', expInfo: coopInfo() })).status, 400)
  }
  t.equal((await post(server, '/saveAudio', { expInfo: coopInfo() })).status, 400)
  t.equal((await post(server, '/saveAudio', { base64data: ['x'], expInfo: coopInfo() })).status, 400)
  t.deepEqual(snapshot(), before)
  t.end()
})

test('no usable directory: request fails, nothing is written elsewhere', async (t) => {
  const s = await listen(buildApp((app) => registerDataSaveRoutes(app, {
    dataRoot: path.join(scratch, 'missing-root'),
    fallbackDir: path.join(scratch, 'missing-free')
  })))
  const before = snapshot()
  const r = await post(s, '/savecoop', { trials_data: TRIALS, expInfo: coopInfo(), save_token: token() })
  s.close()
  t.equal(r.status, 500)
  t.deepEqual(snapshot(), before)
  t.end()
})

test('stimtoolapi.js wires /savecoop to the safe handler', async (t) => {
  // Uses DATA_PATH and SAVE_STUDIES from the environment, as in production. Only a valid study
  // is used here, so the fallback (data/free under the working directory) is never touched.
  // STUDY_A has no definition in public/study, so it is allowlisted through SAVE_STUDIES.
  clearResults()
  const saved = { DATA_PATH: process.env.DATA_PATH, KEYS_PATH: process.env.KEYS_PATH, SAVE_STUDIES: process.env.SAVE_STUDIES }
  process.env.DATA_PATH = dataRoot
  process.env.KEYS_PATH = path.join(scratch, 'no-keys.json')
  process.env.SAVE_STUDIES = 'OTHER_STUDY, STUDY_A'
  const s = await listen(buildApp((app) => require('../stimtoolapi.js')(app)))
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }

  // With the old handler this wrote scratch/outside/w_SYN001_... (DATA_PATH/STUDY_A/../../outside/w)
  const victim = path.join(outsideDir, 'w_SYN001_T1_R1_x.csv')
  fs.writeFileSync(victim, 'original\n')
  const before = snapshot()
  for (const [task, token1] of [['../../outside/w', token()], ['../../outside/w', token()]]) {
    await post(s, '/savecoop', { trials_data: TRIALS, expInfo: coopInfo({ task, run_id: 'R1', date: 'x' }), save_token: token1 })
  }
  await sleep(300) // the old handler answered before writing
  s.close()

  t.equal(fs.readFileSync(victim, 'utf8'), 'original\n', 'existing file outside the data root untouched')
  t.deepEqual(fs.readdirSync(outsideDir).sort(), [`undefined_SYN001_T1_R1_${DATE}.csv`, 'victim_SYN002_T1_x.csv', 'w_SYN001_T1_R1_x.csv'].sort(),
    'no new file in outside/')
  const newFiles = created(before)
  t.equal(newFiles.length, 2, 'both requests saved, neither replaced the other')
  for (const f of newFiles) t.equal(path.dirname(f), studyDir)
  t.end()
})

test('stimtoolapi.js wires /save to the owner-checked handler', async (t) => {
  clearResults()
  const saved = { DATA_PATH: process.env.DATA_PATH, KEYS_PATH: process.env.KEYS_PATH, SAVE_STUDIES: process.env.SAVE_STUDIES }
  process.env.DATA_PATH = dataRoot
  process.env.KEYS_PATH = path.join(scratch, 'no-keys.json')
  process.env.SAVE_STUDIES = 'STUDY_A'
  const s = await listen(buildApp((app) => require('../stimtoolapi.js')(app)))
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  await post(s, '/save', { trials_data: [{ trial: 1, response: 'VICTIM' }], expInfo: SAVE_INFO }, saveCookie(token()))
  const victim = fs.readFileSync(path.join(studyDir, SAVE_NAME))
  await post(s, '/save', { trials_data: [], expInfo: SAVE_INFO })
  await post(s, '/save', { trials_data: [{ trial: 1, response: 'FORGED' }], expInfo: SAVE_INFO }, saveCookie(token()))
  s.close()
  t.ok(fs.readFileSync(path.join(studyDir, SAVE_NAME)).equals(victim), 'victim file byte-identical')
  t.equal(results(studyDir).length, 3, 'the other requests got new files')
  t.end()
})

test('teardown', (t) => {
  server.close()
  fs.rmSync(scratch, { recursive: true, force: true })
  t.end()
})
