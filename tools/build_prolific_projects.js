// Writes the study definitions of the 24 CANON Prolific projects
// (public/study/CANON_Prolific_<project>_<T1|T2>.json) and prolific_projects.csv.
// Survey lists come from CANON_V1-Surveys_T1.json and CANON_V2-Surveys_T2.json.
// Completion codes already entered in prolific_projects.csv are kept.
//
//   node tools/build_prolific_projects.js
const fs = require('fs')
const path = require('path')
const { PROJECTS, PROJECTS_FILE, parseProjects } = require('../prolificprojects')

const SITE = 'https://tasks.laureateinstitute.org'
const STUDY_DIR = path.join(__dirname, '..', 'public', 'study')
const LAST = ['survey=canon_mcq9', 'survey=canon_mrpq'] // Day 2: shown after SET, not with the V2 list

const surveys = (name) => JSON.parse(fs.readFileSync(path.join(STUDY_DIR, name), 'utf8')).order
  .filter((step) => step.includes('survey=')).map((step) => step.slice(step.indexOf('survey=')))
const v1 = surveys('CANON_V1-Surveys_T1.json')
const v2 = surveys('CANON_V2-Surveys_T2.json').filter((step) => !LAST.includes(step))

function writeStudy (p, session, steps, visit) {
  const data = {
    name: `${p.study} ${session}`,
    order: [...steps.map((step, i) => `/?index=${i}&${step}`), '/prolific/complete?'],
    fullscreen: true,
    text_html: `<p>CANON Prolific project ${p.project}. Schedule letter <b>${p.letter}</b>, PST outcome list <b>${p.outlist}</b>, PST probability map <b>${p.pm}</b> (${p.probmap}).</p><p>${visit}</p>`
  }
  fs.writeFileSync(path.join(STUDY_DIR, `${p.study}_${session}.json`), JSON.stringify(data, null, 4) + '\n')
}

const codes = {}
if (fs.existsSync(PROJECTS_FILE)) {
  for (const row of parseProjects(fs.readFileSync(PROJECTS_FILE, 'utf8'))) codes[row.project + '/' + row.day] = row.completion_code
}

const lines = ['project,schedule,probability_map,sex,day,completion_code,prolific_url']
for (const p of PROJECTS) {
  const run = (task, name) => `task=${task}&run=${name}&letter=${p.letter}&outlist=${p.outlist}&probmap=${p.probmap}`
  writeStudy(p, 'T1', [
    ...v1,
    run('canon_pst', 'PRAC'), run('canon_slider', 'PRE-PST'),
    run('canon_pst', 'TRAIN-P1'), run('canon_pst', 'TRAIN-P2'), run('canon_slider', 'POST-TRAIN'),
    run('canon_pst', 'TEST'), run('canon_slider', 'POST-TEST'),
    'survey=canon_social_task_profile'
  ], 'Day 1: V1-Surveys, PST with ratings, Social Task Profile (REDCap event main_arm_1).')
  writeStudy(p, 'T2', [
    ...v2,
    run('canon_set', 'PRAC'), run('canon_slider', 'PRE-SET'), run('canon_set', 'MAIN'), run('canon_slider', 'POST-SET'),
    ...LAST
  ], 'Day 2: V2-Surveys, SET with ratings, MCQ-9, MRPQ.')
  for (const day of ['1', '2']) {
    const url = `${SITE}/prolific/?project=${p.project}&day=${day}&PROLIFIC_PID={{%PROLIFIC_PID%}}`
    lines.push([p.project, p.schedule, p.pm, p.sex, day, codes[p.project + '/' + day] || '', url].join(','))
  }
}
fs.writeFileSync(PROJECTS_FILE, lines.join('\r\n') + '\r\n')
console.log(`${PROJECTS.length} projects, ${lines.length - 1} links`)
