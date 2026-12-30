// CANON Prolific visits: study definitions, entry page and completion page.
// Runs the page scripts in a stub browser; no server or database. All IDs are synthetic.
//
//   npm test

const test = require('tape')
const fs = require('fs')
const path = require('path')
const vm = require('vm')
const os = require('os')
const { loadStudy, isLocalPath } = require('../studyfiles')
const { PROJECTS, PROJECTS_FILE, CODE_PATTERN, parseProjects, registerProlificRoutes } = require('../prolificprojects')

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
    const { order } = await loadStudy('CANON_Prolific_A1_PM1_MALE', session)
    steps[session] = order.slice(0, -1).map((step, i) => {
      const q = query(step)
      const kind = q.has('task') ? 'task' : 'survey'
      const name = q.get(kind)
      if (!isLocalPath(step) || q.get('index') !== String(i)) t.fail(`${session} step ${i}: ${step}`)
      if (!fs.existsSync(path.join(PUBLIC, 'js', kind + 's', name, 'index.html'))) t.fail(`${session}: no page for ${name}`)
      return kind === 'task' ? `${name}:${q.get('run')}` : name
    })
    t.equal(order[order.length - 1], '/prolific/complete?', `${session} ends on the Prolific completion page`)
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

test('the 24 projects run the same visits, each with its own condition', async (t) => {
  t.equal(new Set(PROJECTS.map((p) => p.project)).size, 24, '24 projects')
  const unconditioned = (step) => step.replace(/&letter=.*$/, '')
  const problems = []
  for (const session of ['T1', 'T2']) {
    const base = (await loadStudy('CANON_Prolific_A1_PM1_MALE', session)).order.slice(0, -1).map(unconditioned)
    for (const p of PROJECTS) {
      const study = await loadStudy(p.study, session)
      if (!study) { problems.push(`${p.study} ${session}: missing`); continue }
      const steps = study.order.slice(0, -1)
      if (JSON.stringify(steps.map(unconditioned)) !== JSON.stringify(base)) problems.push(`${p.study} ${session}: steps differ`)
      if (study.order[steps.length] !== '/prolific/complete?') problems.push(`${p.study} ${session}: last step`)
      // the lab session of the same condition is the reference for the URL values
      const lab = query((await loadStudy(`CANON_${p.schedule}_HAPPY_${p.pm}`, 'T1')).order[0])
      for (const step of steps.filter((s) => query(s).has('task'))) {
        for (const key of ['letter', 'outlist', 'probmap']) {
          if (query(step).get(key) !== lab.get(key)) problems.push(`${p.study} ${session}: ${key} in ${step}`)
        }
      }
    }
  }
  t.deepEqual(problems, [], 'study definitions')
})

test('prolific_projects.csv', async (t) => {
  const rows = parseProjects(fs.readFileSync(PROJECTS_FILE, 'utf8'))
  t.deepEqual(rows.map((r) => r.project + '/' + r.day), PROJECTS.flatMap((p) => [p.project + '/1', p.project + '/2']), 'one row per project and day')
  const code = read('js', 'prolific_landing.js')
  const wrong = []
  for (const r of rows) {
    const page = runPage(code, new URL(r.prolific_url.replace('{{%PROLIFIC_PID%}}', PID)).search, { reply: { info: { link: 'x' } } })
    if (page.elements.begin.click) await page.elements.begin.click()
    const body = page.posts.length ? page.posts[0].body : {}
    if (body.study !== 'CANON_Prolific_' + r.project || body.session !== 'T' + r.day || body.subject !== PID) wrong.push(r.prolific_url)
  }
  t.deepEqual(wrong, [], 'every URL opens its own project and day')
  const codes = rows.map((r) => r.completion_code).filter(Boolean)
  t.deepEqual(codes.filter((c) => !CODE_PATTERN.test(c)), [], 'codes entered so far are letters and digits only')
  t.equal(new Set(codes).size, codes.length, 'no code is entered twice')
})

test('GET /prolific/complete', async (t) => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'prolific-test-')), 'projects.csv')
  fs.writeFileSync(file, '\uFEFFproject,day,completion_code\r\nA1_PM1_MALE,1,SYNTHA\r\nA1_PM1_MALE,2,"SYNTHB"\r\nA1_PM1_FEMALE,1,\r\nB2_PM3_MALE,1,1.2E+10\r\n')
  const links = {
    a: { study: 'CANON_Prolific_A1_PM1_MALE', session: 'T1' },
    b: { study: 'CANON_Prolific_A1_PM1_MALE', session: 'T2' },
    blank: { study: 'CANON_Prolific_A1_PM1_FEMALE', session: 'T1' },
    mangled: { study: 'CANON_Prolific_B2_PM3_MALE', session: 'T1' }
  }
  let handler
  registerProlificRoutes({ get: (route, fn) => { handler = fn } }, { file, models: { dashboard: { findOne: async ({ where }) => links[where.link] || null } } })
  const go = async (id) => { let to; await handler({ query: { id } }, { redirect: (url) => { to = url } }); return to }
  t.equal(await go('a'), '/prolific/complete.html?cc=SYNTHA', 'Day 1 code')
  t.equal(await go('b'), '/prolific/complete.html?cc=SYNTHB', 'Day 2 code')
  for (const id of ['blank', 'mangled', 'unknown', undefined, ['a', 'b']]) {
    t.equal(await go(id), '/prolific/complete.html', `no code sent: ${JSON.stringify(id)}`)
  }
  fs.rmSync(path.dirname(file), { recursive: true })
})

test('Prolific entry page', async (t) => {
  const code = read('js', 'prolific_landing.js')
  for (const [day, session] of [['1', 'T1'], ['2', 'T2']]) {
    const search = `?project=B2_PM3_FEMALE&day=${day}&PROLIFIC_PID=${PID}&STUDY_ID=x&SESSION_ID=y`
    const page = runPage(code, search, { reply: { message: 'ok', info: { link: 'synthetic-link' } } })
    t.equal(page.posts.length, 0, 'nothing is created before Begin')
    await page.elements.begin.click()
    t.deepEqual(page.posts, [{ url: '/adduser', body: { subject: PID, study: 'CANON_Prolific_B2_PM3_FEMALE', session } }], `day ${day} creates ${session}`)
    t.equal(page.location, '/link?id=synthetic-link', 'goes to the session')

    const again = runPage(code, search, { store: page.store })
    await again.elements.begin.click()
    t.equal(again.posts.length, 0, 'reopening does not create a second session')
    t.equal(again.location, '/link?id=synthetic-link', 'reopening returns to the same session')
  }

  const other = runPage(code, `?project=A1_PM1_MALE&day=1&PROLIFIC_PID=${PID}`, { reply: { message: 'exists', info: {} } })
  await other.elements.begin.click()
  t.equal(other.location, null, 'no link: stays on the page')
  t.ok(/another browser/.test(other.elements.message.textContent), 'and says why')

  for (const search of ['', `?project=A1_PM1_MALE&PROLIFIC_PID=${PID}`, `?project=A1_PM1_MALE&day=3&PROLIFIC_PID=${PID}`, `?day=1&PROLIFIC_PID=${PID}`, `?project=A3_PM1_MALE&day=1&PROLIFIC_PID=${PID}`, `?project=&day=1&PROLIFIC_PID=${PID}`, '?project=A1_PM1_MALE&day=1', '?project=A1_PM1_MALE&day=1&PROLIFIC_PID=%7B%7B%25PROLIFIC_PID%25%7D%7D']) {
    const bad = runPage(code, search)
    t.notOk(bad.elements.ready, `not startable: "${search}"`)
    t.ok(/incomplete/.test(bad.elements.message.textContent), 'shows the incomplete-link message')
  }
})

test('Prolific completion page', (t) => {
  const code = /<script>([\s\S]*?)<\/script>/.exec(read('prolific', 'complete.html'))[1]
  t.equal(runPage(code, '?cc=SYNTH123&id=x').location, 'https://app.prolific.com/submissions/complete?cc=SYNTH123', 'returns to Prolific with the code')
  t.equal(runPage(code, '?cc=NOT_A_CODE&id=x').location, null, 'an unset code is never sent')
  t.end()
})
