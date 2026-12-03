// Regression tests for CWE-407 (single-request event-loop DoS in form parsing):
//   - the lockfile pinned body-parser 1.20.2 / qs 6.11.0, whose extended form parser accepts any
//     nesting depth (CVE-2024-45590) and then makes a pass that is quadratic in the nesting;
//   - stimtool.js mounted that parser on every path with a 100 MB body and 1,000,000 fields.
// Now: body-parser >= 1.20.3 everywhere; small limits on every path; large limits only on the
// result and audio save routes; /save and /savecoop parse forms with bodyparsers.parseExtendedForm,
// which gives qs's result in linear time.
//
// All data is synthetic.
//
//   npm test

const test = require('tape')
const fs = require('fs')
const path = require('path')
const http = require('http')

process.env.LOG_LEVEL = 'silent'

const express = require('express')
const bodyparsers = require('../bodyparsers')
const legacy = require('../legacyresults')
const { handleRouteError } = require('../pages')
const { parseExtendedForm, GLOBAL_FORM, AUDIO_FORM, RESULT_FORM } = bodyparsers

const ROOT = path.join(__dirname, '..')
const MB = 1024 * 1024
const KB = 1024

// qs as body-parser itself loads it
const bodyParserDir = path.dirname(require.resolve('body-parser/package.json'))
const qs = require(require.resolve('qs', { paths: [bodyParserDir] }))

function versionAtLeast (version, min) {
  const a = version.split('.').map(Number)
  const b = min.split('.').map(Number)
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i]
  }
  return true
}

// ---- dependency versions ---------------------------------------------------------------------

test('lockfile: every body-parser is >= 1.20.3 and every qs >= 6.13.0', (t) => {
  const lock = JSON.parse(fs.readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8'))
  const entries = Object.entries(lock.packages)
  const bodyParsers = entries.filter(([p]) => /(^|\/)node_modules\/body-parser$/.test(p))
  const qss = entries.filter(([p]) => /(^|\/)node_modules\/qs$/.test(p))
  t.ok(bodyParsers.length >= 1, 'body-parser is in the lockfile')
  for (const [p, meta] of bodyParsers) t.ok(versionAtLeast(meta.version, '1.20.3'), `${p}@${meta.version}`)
  for (const [p, meta] of qss) t.ok(versionAtLeast(meta.version, '6.13.0'), `${p}@${meta.version}`)
  const express = lock.packages['node_modules/express']
  t.ok(versionAtLeast(express.dependencies['body-parser'], '1.20.3'), `express wants body-parser ${express.dependencies['body-parser']}`)
  t.end()
})

test('installed: the direct body-parser and the one express loads are >= 1.20.3', (t) => {
  const direct = require('body-parser/package.json').version
  const expressDir = path.dirname(require.resolve('express/package.json'))
  const viaExpress = require(require.resolve('body-parser/package.json', { paths: [expressDir] })).version
  const qsVersion = require(require.resolve('qs/package.json', { paths: [bodyParserDir] })).version
  t.ok(versionAtLeast(direct, '1.20.3'), `body-parser ${direct}`)
  t.ok(versionAtLeast(viaExpress, '1.20.3'), `express's body-parser ${viaExpress}`)
  t.ok(versionAtLeast(qsVersion, '6.13.0'), `body-parser's qs ${qsVersion}`)
  t.end()
})

test('stimtool.js uses registerBodyParsers and mounts no parser of its own', (t) => {
  const src = fs.readFileSync(path.join(ROOT, 'stimtool.js'), 'utf8')
  t.ok(/registerBodyParsers\(app\)/.test(src), 'calls registerBodyParsers(app)')
  t.notOk(/bodyParser\.|body-parser|express\.(urlencoded|json)/.test(src), 'no body parser mounted directly')
  t.notOk(/100mb|parameterLimit/i.test(src), 'no global size or field limits')
  t.end()
})

// ---- parseExtendedForm gives body-parser's result --------------------------------------------

// body-parser 1.20.3's extendedparser, called directly (same options it passes to qs)
function viaBodyParser (body, { parameterLimit, depth }) {
  if (!body.length) return { value: {} }
  let count = 0
  let index = 0
  while ((index = body.indexOf('&', index)) !== -1) {
    count++
    index++
    if (count === parameterLimit) return { status: 413 }
  }
  try {
    return { value: qs.parse(body, { allowPrototypes: true, arrayLimit: Math.max(100, count), depth, strictDepth: true, parameterLimit }) }
  } catch (err) {
    if (err instanceof RangeError) return { status: 400 }
    throw err
  }
}

function viaLinear (body, opts) {
  try {
    return { value: parseExtendedForm(body, opts) }
  } catch (err) {
    if (err.status) return { status: err.status }
    throw err
  }
}

// Same status, or the same value with the same key order
function sameResult (a, b) {
  if (a.status || b.status) return a.status === b.status
  return JSON.stringify(a.value) === JSON.stringify(b.value)
}

// Deterministic PRNG, so a failing case can be reproduced from its seed
function mulberry32 (seed) {
  return function () {
    seed |= 0
    seed = seed + 0x6D2B79F5 | 0
    let x = Math.imul(seed ^ seed >>> 15, 1 | seed)
    x = x + Math.imul(x ^ x >>> 7, 61 | x) ^ x
    return ((x ^ x >>> 14) >>> 0) / 4294967296
  }
}

const PARENTS = ['a', 'b', 'trials_data', 'expInfo', '0', '7', '', '__proto__', 'constructor', 'hasOwnProperty',
  'toString', '[', ']', 'a+b', '%C3%A9', '%', '%zz', '%5B', '%5b', '%5D', 'a.b', '%3D']
const SEGMENTS = ['[]', '[0]', '[1]', '[2]', '[10]', '[100]', '[101]', '[150]', '[00]', '[-1]', '[+1]', '[a]', '[b]',
  '[__proto__]', '[constructor]', '[length]', '[]]', '[[', ']', '[', '%5B0%5D', '%5Bx%5D', '%5b1%5d', '[x', 'y]', '[%5B]', '[a.b]']
const VALUES = ['', 'x', 'y', '0', '1', 'a+b', '%41', '%E2%9C%93', '%zz', '%', 'a=b', ']=', '[]', '__proto__', 'true',
  'hasOwnProperty', 'constructor']

function randomBody (rand) {
  const pick = (list) => list[Math.floor(rand() * list.length)]
  const parts = []
  const n = 1 + Math.floor(rand() * 12)
  for (let i = 0; i < n; i++) {
    if (parts.length && rand() < 0.25) { // repeat an earlier key, possibly with another value
      const earlier = pick(parts)
      parts.push(earlier.split('=')[0] + '=' + pick(VALUES))
      continue
    }
    let key = pick(PARENTS)
    const segs = Math.floor(rand() * 6)
    for (let s = 0; s < segs; s++) key += pick(SEGMENTS)
    const r = rand()
    parts.push(r < 0.1 ? key : r < 0.15 ? '' : r < 0.2 ? key + '=' + pick(VALUES) + '=' + pick(VALUES) : key + '=' + pick(VALUES))
  }
  return parts.join('&')
}

test('parseExtendedForm matches body-parser on 5,000 random bodies', (t) => {
  let mismatches = 0
  for (let seed = 1; seed <= 5000; seed++) {
    const rand = mulberry32(seed)
    const body = randomBody(rand)
    const opts = { parameterLimit: [3, 5, 1000][Math.floor(rand() * 3)], depth: [0, 1, 2, 3, 5, 8][Math.floor(rand() * 6)] }
    const expected = viaBodyParser(body, opts)
    const actual = viaLinear(body, opts)
    if (!sameResult(expected, actual)) {
      mismatches++
      if (mismatches <= 5) {
        t.fail(`seed ${seed}: ${JSON.stringify(body)} ${JSON.stringify(opts)}\n  body-parser: ${JSON.stringify(expected)}\n  linear:      ${JSON.stringify(actual)}`)
      }
    }
  }
  t.equal(mismatches, 0, 'no mismatches')
  t.end()
})

// jQuery 3's $.param (traditional: false) and the '+' for spaces $.ajax adds: how every task
// and survey page posts to /save and /savecoop
function jqueryParam (data) {
  const out = []
  const add = (key, value) => out.push(encodeURIComponent(key) + '=' + encodeURIComponent(value == null ? '' : value))
  const build = (prefix, obj) => {
    if (Array.isArray(obj)) {
      obj.forEach((v, i) => {
        if (/\[\]$/.test(prefix)) add(prefix, v)
        else build(prefix + '[' + (typeof v === 'object' && v != null ? i : '') + ']', v)
      })
    } else if (obj !== null && typeof obj === 'object') {
      for (const name in obj) build(prefix + '[' + name + ']', obj[name])
    } else {
      add(prefix, obj)
    }
  }
  for (const prefix in data) build(prefix, data[prefix])
  return out.join('&').replace(/%20/g, '+')
}

const EXP_INFO = { participant: 'SYN001', session: '1', study: 'SYNTH_STUDY', task: 'synthetic_task', date: '2026_12_03_10h00.00.000', run_id: 'synthetic_run.json' }

// PsychoJS tasks (StimToolLib mark_event): seven columns per row
function psychojsRows (n) {
  return Array.from({ length: n }, (_, i) => ({
    trial: i, trial_type: i % 3, event_type: 1 + (i % 9), absolute_time: (i * 0.1234).toFixed(4), response_time: 'NA', response: i % 2 ? 'left' : 'NA', result: 'synthetic text, with comma'
  }))
}

// jsPsych tasks and surveys: nested responses, arrays, nulls, booleans, HTML
function jspsychRows (n) {
  return Array.from({ length: n }, (_, i) => ({
    rt: i % 4 ? 300 + i : null,
    stimulus: '<p class="synthetic">Item ' + i + ' &amp; more</p>',
    response: { Q0: 'answer ' + i, Q1: ['opt a', 'opt b'], Q2: { row1: 'Agree', row2: 'Disagree' } },
    trial_type: 'survey-likert',
    trial_index: i,
    time_elapsed: 1000 * i,
    internal_node_id: '0.0-' + i + '.0',
    view_history: [{ page_index: 0, viewing_time: 12 }, { page_index: 1, viewing_time: 34 }],
    correct: i % 2 === 0
  }))
}

test('parseExtendedForm matches body-parser on jQuery-posted task and survey data', (t) => {
  const cases = {
    'PsychoJS, 2,000 rows': { trials_data: psychojsRows(2000), expInfo: EXP_INFO, save_token: '00112233445566778899aabbccddeeff' },
    'jsPsych, 300 rows': { trials_data: jspsychRows(300), expInfo: EXP_INFO },
    'survey, 1 row': { trials_data: [{ question: 'Q1', answer: 'Sometimes', rt: 1234 }], expInfo: EXP_INFO },
    '/saveAudio': { base64data: 'data:audio/wav;base64,' + Buffer.alloc(3000, 7).toString('base64'), expInfo: EXP_INFO }
  }
  for (const [name, data] of Object.entries(cases)) {
    const body = jqueryParam(data)
    const opts = name === '/saveAudio' ? AUDIO_FORM : RESULT_FORM
    const expected = viaBodyParser(body, opts)
    const actual = viaLinear(body, opts)
    t.ok(expected.value, `${name}: body-parser parses it`)
    t.ok(sameResult(expected, actual), `${name}: same result`)
  }
  const rows = parseExtendedForm(jqueryParam({ trials_data: psychojsRows(5) }), RESULT_FORM).trials_data
  t.ok(Array.isArray(rows) && rows.length === 5, 'trials_data is an array of the rows')
  t.equal(rows[3].result, 'synthetic text, with comma', 'values are decoded')
  t.end()
})

// ---- linear time at the /save limits ---------------------------------------------------------
// Each body is within RESULT_FORM and is built to hit one of qs's quadratic paths. qs needs over
// a minute for most of them; parseExtendedForm needs about a second at most.

const MAX_FIELDS = RESULT_FORM.parameterLimit - 1

function timeParse (body) {
  const start = process.hrtime.bigint()
  const result = viaLinear(body, RESULT_FORM)
  return { result, ms: Number(process.hrtime.bigint() - start) / 1e6 }
}

const repeat = (n, fn) => Array.from({ length: n }, (_, i) => fn(i)).join('&')

const ADVERSARIAL = {
  'one new object per field': () => repeat(MAX_FIELDS, (i) => `a[${i}][b]=1`),
  'one key repeated in every field': () => repeat(MAX_FIELDS, () => 'a[]=1'),
  'a large sparse index in every field': () => repeat(MAX_FIELDS, (i) => `x${i}[${MAX_FIELDS - 1}]=1`),
  'every field nested to the full depth': () => repeat(MAX_FIELDS, (i) => `p${i}` + '[a]'.repeat(RESULT_FORM.depth) + '=1'),
  'indices out of order': () => repeat(MAX_FIELDS, (i) => `a[${MAX_FIELDS - 1 - i}]=1`),
  'the largest body allowed (long values)': () => repeat(50, (i) => `v${i}=` + 'x'.repeat(Math.floor(48 * MB / 50)))
}

for (const [name, build] of Object.entries(ADVERSARIAL)) {
  test(`parseExtendedForm at the /save limits: ${name}`, (t) => {
    const body = build()
    t.ok(Buffer.byteLength(body) <= 50 * MB, `body is within the 50 MB limit (${(body.length / MB).toFixed(1)} MB)`)
    const { result, ms } = timeParse(body)
    t.ok(result.value, 'parsed')
    t.ok(ms < 5000, `parsed in ${ms.toFixed(0)} ms (limit 5000)`)
    t.end()
  })
}

test('parseExtendedForm: keys deeper than the limit are refused at once, however long', (t) => {
  // The reported payload: one key with a very long chain of bracket segments
  const body = 'a' + '[a]'.repeat(4 * MB) + '=1'
  const { result, ms } = timeParse(body)
  t.equal(result.status, 400, '400')
  t.ok(ms < 2000, `refused in ${ms.toFixed(0)} ms`)
  t.end()
})

// ---- the limits each route gets, over HTTP ---------------------------------------------------

function buildApp () {
  const app = express()
  bodyparsers.registerBodyParsers(app)
  const echo = (req, res) => res.json(req.body)
  app.post(['/save', '/savecoop', '/saveAudio'], echo)
  app.post(legacy.SAVE_PATHS, echo)
  app.post('/echo', echo)
  app.get('/ping', (req, res) => res.send('pong'))
  app.use(handleRouteError)
  return app
}

function listen (app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server))
  })
}

// Never rejects. `body` is a string sent as is; headers may override Content-Length.
function send (server, route, body, contentType, headers = {}) {
  const { port } = server.address()
  const payload = Buffer.from(body, 'utf8')
  const allHeaders = { 'Content-Type': contentType, 'Content-Length': payload.length, ...headers }
  return new Promise((resolve) => {
    const start = Date.now()
    const req = http.request({ host: '127.0.0.1', port, path: route, method: 'POST', headers: allHeaders }, (res) => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', (c) => { text += c })
      res.on('end', () => resolve({ status: res.statusCode, text, ms: Date.now() - start }))
      res.on('error', () => resolve({ status: 'aborted', text, ms: Date.now() - start }))
    })
    req.setTimeout(20000, () => { req.destroy(); resolve({ status: 'timeout', text: '', ms: Date.now() - start }) })
    req.on('error', (err) => resolve({ status: 'error:' + err.code, text: '', ms: Date.now() - start }))
    req.end(payload)
  })
}
const FORM = 'application/x-www-form-urlencoded'
const JSON_TYPE = 'application/json'
const postForm = (server, route, body, headers) => send(server, route, body, FORM, headers)
const postJson = (server, route, value) => send(server, route, JSON.stringify(value), JSON_TYPE)

test('any path: a form or JSON body over 100 KB is refused with 413', async (t) => {
  const server = await listen(buildApp())
  try {
    const big = 'content=' + 'x'.repeat(100 * KB)
    for (const route of ['/no-such-path', '/echo', '/adduser', '/static/file.js']) {
      t.equal((await postForm(server, route, big)).status, 413, `form ${route}`)
    }
    t.equal((await postJson(server, '/echo', { content: 'x'.repeat(100 * KB) })).status, 413, 'JSON /echo')
    // An oversized deep-key body gets 413, not the 400 parsing it would give: refused unparsed
    const deepAndBig = 'a' + '[a]'.repeat(400 * KB) + '=1'
    t.equal((await postForm(server, '/no-such-path', deepAndBig)).status, 413, 'a 1.2 MB deep-key form: 413, not parsed')
    t.equal((await postForm(server, '/echo', 'content=' + 'x'.repeat(90 * KB))).status, 200, 'a 90 KB form is accepted')
  } finally {
    server.close()
  }
  t.end()
})

test('any path: the reported deep-key payload is refused at once and the server keeps answering', async (t) => {
  const server = await listen(buildApp())
  try {
    const deep = 'a' + '[a]'.repeat(30000) + '=1' // ~90 KB, under the size limit
    const res = await postForm(server, '/no-such-path', deep)
    t.equal(res.status, 400, '400 for nesting deeper than the limit')
    t.ok(res.ms < 2000, `answered in ${res.ms} ms`)
    const ping = await new Promise((resolve) => http.get({ host: '127.0.0.1', port: server.address().port, path: '/ping' }, (r) => {
      let text = ''
      r.on('data', (c) => { text += c })
      r.on('end', () => resolve(text))
    }))
    t.equal(ping, 'pong', 'server still answers')
  } finally {
    server.close()
  }
  t.end()
})

test('any path: more than 100 fields or nesting past depth 1 is refused; small flat forms parse', async (t) => {
  const server = await listen(buildApp())
  try {
    t.equal((await postForm(server, '/echo', repeat(GLOBAL_FORM.parameterLimit + 1, (i) => `f${i}=1`))).status, 413, '101 fields: 413')
    t.equal((await postForm(server, '/echo', 'a[b][c]=1')).status, 400, 'depth 2: 400')
    const ok = await postForm(server, '/echo', 'subject=SYN001&study=SYNTH_STUDY&session=1&nested[x]=1')
    t.equal(ok.status, 200)
    t.deepEqual(JSON.parse(ok.text), { subject: 'SYN001', study: 'SYNTH_STUDY', session: '1', nested: { x: '1' } })
  } finally {
    server.close()
  }
  t.end()
})

test('/save and /savecoop: jQuery task data parses as before; limits are 50 MB, 100,000 fields, depth 8', async (t) => {
  const server = await listen(buildApp())
  try {
    const data = { trials_data: jspsychRows(50), expInfo: EXP_INFO, save_token: '00112233445566778899aabbccddeeff' }
    const body = jqueryParam(data)
    for (const route of ['/save', '/savecoop', '/SAVE']) {
      const res = await postForm(server, route, body)
      t.equal(res.status, 200, `${route}: 200`)
      t.deepEqual(JSON.parse(res.text), qs.parse(body, { allowPrototypes: true, arrayLimit: 1000, depth: 8, strictDepth: true, parameterLimit: 100000 }), `${route}: body-parser's result`)
    }
    const big = 'content=' + 'x'.repeat(10 * MB)
    t.equal((await postForm(server, '/save', big)).status, 200, 'a 10 MB form is accepted')
    t.equal((await postJson(server, '/save', { trials_data: psychojsRows(20000), expInfo: EXP_INFO })).status, 200, 'a large JSON save is accepted')
    t.equal((await postForm(server, '/save', 'a' + '[a]'.repeat(17 * MB) + '=1')).status, 413, '51 MB deep-key form: 413, not parsed')
    t.equal((await postForm(server, '/save', repeat(RESULT_FORM.parameterLimit + 1, (i) => `f${i}=1`))).status, 413, 'over 100,000 fields: 413')
    t.equal((await postForm(server, '/save', 'a' + '[a]'.repeat(9) + '=1')).status, 400, 'depth 9: 400')
    t.equal((await postForm(server, '/save', 'a=1', { 'Content-Type': FORM + '; charset=iso-8859-1' })).status, 415, 'non-utf-8 charset: 415')
    const empty = await postForm(server, '/save', '')
    t.equal(empty.status, 200, 'empty body')
    t.deepEqual(JSON.parse(empty.text), {}, 'empty body parses to {}')
  } finally {
    server.close()
  }
  t.end()
})

test('/save: the reported deep-key payload at 10 MB is refused at once', async (t) => {
  const server = await listen(buildApp())
  try {
    const res = await postForm(server, '/save', 'a' + '[a]'.repeat(3.3 * MB) + '=1')
    t.equal(res.status, 400, '400')
    t.ok(res.ms < 5000, `answered in ${res.ms} ms`)
  } finally {
    server.close()
  }
  t.end()
})

test('/saveAudio: a large base64 value is accepted; only 100 fields, depth 2', async (t) => {
  const server = await listen(buildApp())
  try {
    const audio = 'data:audio/wav;base64,' + Buffer.alloc(6 * MB, 3).toString('base64')
    const res = await postForm(server, '/saveAudio', jqueryParam({ base64data: audio, expInfo: EXP_INFO }))
    t.equal(res.status, 200, '8 MB recording: 200')
    t.equal(JSON.parse(res.text).base64data, audio, 'value intact')
    t.equal((await postForm(server, '/saveAudio', repeat(101, (i) => `f${i}=1`))).status, 413, '101 fields: 413')
    t.equal((await postForm(server, '/saveAudio', 'a[b][c][d]=1')).status, 400, 'depth 3: 400')
    t.equal((await postJson(server, '/saveAudio', { content: 'x'.repeat(100 * KB) })).status, 413, 'JSON over 100 KB: 413')
  } finally {
    server.close()
  }
  t.end()
})

test('legacy save routes: 2 MB, 1,000 fields, depth 2', async (t) => {
  const server = await listen(buildApp())
  try {
    t.equal((await postForm(server, '/saveSurvey/', 'Q1=Often&TRQ1=1200')).status, 200, 'flat survey form')
    t.equal((await postForm(server, '/saveSurvey/', repeat(1001, (i) => `Q${i}=1`))).status, 413, '1,001 fields: 413')
    t.equal((await postForm(server, '/saveSurvey/', 'a[b][c][d]=1')).status, 400, 'depth 3: 400')
    t.equal((await postJson(server, '/saveChickenTask/', { content: 'x'.repeat(1.5 * MB) })).status, 200, '1.5 MB JSON')
    t.equal((await postJson(server, '/saveChickenTask/', { content: 'x'.repeat(2 * MB) })).status, 413, 'over 2 MB JSON: 413')
  } finally {
    server.close()
  }
  t.end()
})
