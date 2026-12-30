/**
 * Entry page for CANON participants arriving from Prolific (public/prolific/index.html).
 *   /prolific/?project=A1_PM1_MALE&day=1&PROLIFIC_PID={{%PROLIFIC_PID%}}
 * project: schedule, probability map and sex (the 24 projects are listed in prolific_projects.csv);
 *   the study is CANON_Prolific_<project>.
 * day: 1 = session T1, 2 = session T2.
 * The Prolific ID is the subject ID on both days. Begin creates the session (/adduser) and goes to
 * /link, which walks public/study/<study>_<session>.json.
 * /adduser returns a link only when it creates the row, so this browser remembers it (same storage
 * key as canon_landing.js); reopening the Prolific link here returns to the same session.
 */
(function () {
  var PROJECT = /^[AB][12]_PM[123]_(MALE|FEMALE)$/
  var SESSIONS = { 1: 'T1', 2: 'T2' }
  var params = new URLSearchParams(window.location.search)
  var day = params.get('day')
  var project = params.get('project') || ''
  var pid = (params.get('PROLIFIC_PID') || '').trim()
  var beginButton = document.getElementById('begin')

  function showMessage (text) {
    document.getElementById('message').textContent = text
  }

  // Prolific IDs are 24 hex characters; this also catches a {{%PROLIFIC_PID%}} that was not filled in
  if (!Object.prototype.hasOwnProperty.call(SESSIONS, day) || !PROJECT.test(project) || !/^[0-9a-f]{24}$/i.test(pid)) {
    showMessage('This link is incomplete. Please open the study again from Prolific. If you still see this message, contact us through Prolific.')
    return
  }

  var values = { subject: pid, study: 'CANON_Prolific_' + project, session: SESSIONS[day] }
  var storeName = 'stimtool_link:' + JSON.stringify([values.subject, values.study, values.session])

  function savedLink () {
    try { return localStorage.getItem(storeName) } catch (err) { return null }
  }

  function start (link) {
    window.location.replace('/link?id=' + encodeURIComponent(link))
  }

  document.getElementById('title').textContent = 'Day ' + day
  document.getElementById('pid').textContent = pid
  document.getElementById('ready').style.display = 'block'

  beginButton.addEventListener('click', function () {
    beginButton.disabled = true
    showMessage('')
    var saved = savedLink()
    if (saved) return start(saved)
    return fetch('/adduser', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(values)
    }).then(function (response) {
      if (!response.ok) throw new Error('adduser: ' + response.status)
      return response.json()
    }).then(function (result) {
      var link = result.info && result.info.link
      if (!link) {
        return showMessage('This session was already started in another browser. Please continue there, or contact us through Prolific.')
      }
      try { localStorage.setItem(storeName, link) } catch (err) { /* storage blocked */ }
      start(link)
    }).catch(function (err) {
      console.error(err)
      beginButton.disabled = false
      showMessage('The session could not be started. Please check your internet connection and click Begin again.')
    })
  })
})()
