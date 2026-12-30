// The CANON Prolific projects: one per PST/SET schedule, probability map and participant sex
// (4 x 3 x 2 = 24), each with a Day 1 (session T1) and a Day 2 (session T2).
//
// prolific_projects.csv has one row per project and day, with the URL to paste into Prolific and
// that day's completion code. It is outside public/ so that the codes cannot be browsed.
// GET /prolific/complete, the last step of every project's study definition, looks the code up.
const fs = require('fs')
const path = require('path')
const pino = require('pino')
const logger = pino({ level: process.env.LOG_LEVEL || 'info' })

const PROJECTS_FILE = path.join(__dirname, 'prolific_projects.csv')
const STUDY_PREFIX = 'CANON_Prolific_'
const PROB_MAPS = { PM1: 'CURRENT', PM2: 'ALT1', PM3: 'ALT2' }
const CODE_PATTERN = /^[A-Za-z0-9]{1,64}$/

const PROJECTS = []
for (const schedule of ['A1', 'A2', 'B1', 'B2']) {
  for (const pm of Object.keys(PROB_MAPS)) {
    for (const sex of ['MALE', 'FEMALE']) {
      const project = `${schedule}_${pm}_${sex}`
      PROJECTS.push({ project, schedule, pm, sex, letter: schedule[0], outlist: schedule[1], probmap: PROB_MAPS[pm], study: STUDY_PREFIX + project })
    }
  }
}

// Rows of the projects file as objects keyed by header. No field holds a comma; quotes and the
// BOM that Excel may add are dropped.
function parseProjects (text) {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/).filter((line) => line.trim() !== '')
  const cells = (line) => line.split(',').map((cell) => cell.trim().replace(/^"(.*)"$/, '$1').trim())
  const header = cells(lines.shift() || '')
  return lines.map((line) => {
    const values = cells(line)
    return Object.fromEntries(header.map((name, i) => [name, values[i] || '']))
  })
}

// Completion code for a study and session, or null if there is none (or it is not a valid code)
async function completionCode (study, session, file = PROJECTS_FILE) {
  const rows = parseProjects(await fs.promises.readFile(file, 'utf8'))
  const row = rows.find((r) => STUDY_PREFIX + r.project === study && 'T' + r.day === session)
  return row && CODE_PATTERN.test(row.completion_code) ? row.completion_code : null
}

// options (tests): models, file
function registerProlificRoutes (app, options = {}) {
  const models = options.models || require('./models')
  // The file is read on every request, so a code added to it works without a restart
  app.get('/prolific/complete', async (req, res) => {
    let code = null
    try {
      const id = req.query.id
      const row = typeof id === 'string' && id !== '' ? await models.dashboard.findOne({ where: { link: id } }) : null
      if (row) {
        code = await completionCode(row.study, row.session, options.file)
        if (!code) logger.error(`no Prolific completion code for ${row.study} ${row.session} in prolific_projects.csv`)
      }
    } catch (err) {
      logger.error(err, 'could not look up the Prolific completion code')
    }
    // without a code the page asks the participant to contact the study team
    res.redirect('/prolific/complete.html' + (code ? '?cc=' + code : ''))
  })
}

module.exports = { PROJECTS, PROJECTS_FILE, CODE_PATTERN, parseProjects, completionCode, registerProlificRoutes }
