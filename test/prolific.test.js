// CANON Prolific visits: study definitions, entry page and completion page.
// Runs the page scripts in a stub browser; no server or database. All IDs are synthetic.
//
//   npm test

const test = require('tape')
const fs = require('fs')
const path = require('path')
const vm = require('vm')
const { loadStudy, isLocalPath } = require('../studyfiles')

const PUBLIC = path.join(__dirname, '..', 'public')
const PID = '0123456789abcdef01234567'
const read = (...parts) => fs.readFileSync(path.join(PUBLIC, ...parts), 'utf8')
const query = (step) => new URL(step, 'http://local.invalid').searchParams

/** Run a page script with the given query string; returns what it did. */
function runPage (code, search, { store = {}, reply } = {}) {
  const elements = {}
  const out = { elements, store, posts: [], location: null }
  const element = (id) => (elements[id] = elements[id] || {
    style: {}, textContent: '', addEventListener (type, fn) { this[type] = fn }
  })
  vm.runInNewContext(code, {
    URLSearchParams,
    console: { error () {} },
    setTimeout: (fn) => fn(),
    document: { getElementById: element },
    localStorage: { getItem: (k) => store[k] || null, setItem: (k, v) => { store[k] = v } },
    window: { location: { search, replace: (url) => { out.location = url } } },
    fetch: async (url, options) => {
      out.posts.push({ url, body: JSON.parse(options.body) })
      return { ok: true, json: async () => reply }
    }
  })
  return out
}

test('Prolific study definitions list the visits in order', async (t) => {
  const steps = {}
  for (const session of ['T1', 'T2']) {
    const { order } = await loadStudy('CANON_Prolific', session)
    steps[session] = order.slice(0, -1).map((step, i) => {
      const q = query(step)
      const kind = q.has('task') ? 'task' : 'survey'
      const name = q.get(kind)
      if (!isLocalPath(step) || q.get('index') !== String(i)) t.fail(`${session} step ${i}: ${step}`)
      if (!fs.existsSync(path.join(PUBLIC, 'js', kind + 's', name, 'index.html'))) t.fail(`${session}: no page for ${name}`)
      return kind === 'task' ? `${name}:${q.get('run')}` : name
    })
    t.ok(order[order.length - 1].startsWith('/prolific/complete.html?cc='), `${session} ends on the Prolific completion page`)
  }
  const list = async (study, session) => (await loadStudy(study, session)).order
    .map((step) => query(step).get('survey')).filter(Boolean)
  const last = ['canon_mcq9', 'canon_mrpq']
  t.deepEqual(steps.T1, [
    ...await list('CANON_V1-Surveys', 'T1'),
    'canon_pst:PRAC', 'canon_slider:PRE-PST', 'canon_pst:TRAIN-P1', 'canon_pst:TRAIN-P2',
    'canon_slider:POST-TRAIN', 'canon_pst:TEST', 'canon_slider:POST-TEST',
    'canon_social_task_profile'
  ], 'Day 1: V1 surveys, PST with ratings, Social Task Profile')
  t.deepEqual(steps.T2, [
    ...(await list('CANON_V2-Surveys', 'T2')).filter((s) => !last.includes(s)),
    'canon_set:PRAC', 'canon_slider:PRE-SET', 'canon_set:MAIN', 'canon_slider:POST-SET', ...last
  ], 'Day 2: V2 surveys, SET with ratings, MCQ-9, MRPQ (once each)')
})

test('Prolific entry page', async (t) => {
  const code = read('js', 'prolific_landing.js')
  for (const [day, session] of [['1', 'T1'], ['2', 'T2']]) {
    const search = `?day=${day}&PROLIFIC_PID=${PID}&STUDY_ID=x&SESSION_ID=y`
    const page = runPage(code, search, { reply: { message: 'ok', info: { link: 'synthetic-link' } } })
    t.equal(page.posts.length, 0, 'nothing is created before Begin')
    await page.elements.begin.click()
    t.deepEqual(page.posts, [{ url: '/adduser', body: { subject: PID, study: 'CANON_Prolific', session } }], `day ${day} creates ${session}`)
    t.equal(page.location, '/link?id=synthetic-link', 'goes to the session')

    const again = runPage(code, search, { store: page.store })
    await again.elements.begin.click()
    t.equal(again.posts.length, 0, 'reopening does not create a second session')
    t.equal(again.location, '/link?id=synthetic-link', 'reopening returns to the same session')
  }

  const other = runPage(code, `?day=1&PROLIFIC_PID=${PID}`, { reply: { message: 'exists', info: {} } })
  await other.elements.begin.click()
  t.equal(other.location, null, 'no link: stays on the page')
  t.ok(/another browser/.test(other.elements.message.textContent), 'and says why')

  for (const search of ['', `?PROLIFIC_PID=${PID}`, `?day=3&PROLIFIC_PID=${PID}`, '?day=1', '?day=1&PROLIFIC_PID=%7B%7B%25PROLIFIC_PID%25%7D%7D']) {
    const bad = runPage(code, search)
    t.notOk(bad.elements.ready, `not startable: "${search}"`)
    t.ok(/incomplete/.test(bad.elements.message.textContent), 'shows the incomplete-link message')
  }
})

test('Prolific completion page', (t) => {
  const code = /<script>([\s\S]*?)<\/script>/.exec(read('prolific', 'complete.html'))[1]
  t.equal(runPage(code, '?cc=SYNTH123&id=x').location, 'https://app.prolific.com/submissions/complete?cc=SYNTH123', 'returns to Prolific with the code')
  t.equal(runPage(code, '?cc=REPLACE_WITH_T1_COMPLETION_CODE&id=x').location, null, 'an unset code is never sent')
  t.end()
})
