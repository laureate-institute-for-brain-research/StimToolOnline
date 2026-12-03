// Request body parsing for the whole app (CWE-407 / CWE-400).
//
// Every POST body is parsed before any route, static file or login check runs, so the limits here
// are what an anonymous client can make this single Node process do. Each route group gets the
// smallest limits its real clients need:
//
//   any path             form 100 KB, 100 fields, depth 1; JSON 100 KB
//                        (/adduser, /getInfo, /share, /mturklink, /logStuff, /SaveHitCSV,
//                        /SaveDevInfo, the CANON routes: a few flat fields or a small JSON object)
//   legacy save routes   2 MB, see legacyresults.saveBodyParsers
//   /saveAudio           form 100 MB, 100 fields, depth 2 (one base64 WAV value + expInfo[...])
//   /save, /savecoop     form 50 MB, 100,000 fields, depth 8; JSON 50 MB. jQuery posts the whole
//                        trials_data array as trials_data[row][column]=value, resent on every save:
//                        7 fields per row for PsychoJS tasks, ~10-20 for jsPsych, nested to depth 4.
//
// The extended (qs) form parser is not safe at the field counts /save and /savecoop need, even in
// qs 6.13 with depth bounded: qs's compact() calls refs.indexOf() for every nested object, a
// repeated key is re-copied with [].concat() on every repeat, and every a[N] index walks a
// sparse array of length N, so its time grows with the square of the field count. Those two
// routes therefore use parseExtendedForm below: the same result as qs/body-parser, in linear time.
// Everywhere else the field count is small enough that body-parser's own parser is cheap.

const bodyParser = require('body-parser')
const legacy = require('./legacyresults')

const FORM_TYPE = 'application/x-www-form-urlencoded'

const GLOBAL_FORM = { limit: '100kb', parameterLimit: 100, depth: 1 }
const GLOBAL_JSON = { limit: '100kb' }
const AUDIO_PATHS = ['/saveAudio']
const AUDIO_FORM = { limit: '100mb', parameterLimit: 100, depth: 2 }
const RESULT_PATHS = ['/save', '/savecoop']
const RESULT_FORM = { limit: '50mb', parameterLimit: 100000, depth: 8 }
const RESULT_JSON = { limit: '50mb' }

const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key)

function httpError (status, message, type) {
  const err = new Error(message)
  err.status = status
  err.statusCode = status
  err.expose = true
  err.type = type
  return err
}

// ---- linear extended form parser -------------------------------------------------------------
// A port of what body-parser 1.20.3 does for `extended: true` (qs 6.13 parse with allowPrototypes,
// arrayLimit = max(100, field count), strictDepth), with data structures that keep every step
// proportional to the input. While parsing, arrays are SparseArrays (index -> value maps) so a
// large index costs nothing; at the end they become plain dense arrays, as qs's compact() makes them.

class SparseArray {
  constructor () {
    this.items = new Map()
    this.length = 0 // one past the highest index, as for a JS array
    this.ordered = true // indices were added in increasing order
  }

  static of (...values) {
    const arr = new SparseArray()
    for (const v of values) arr.push(v)
    return arr
  }

  has (i) { return this.items.has(i) }
  get (i) { return this.items.get(i) }

  set (i, value) {
    if (!this.items.has(i) && i < this.length) this.ordered = false
    this.items.set(i, value)
    if (i >= this.length) this.length = i + 1
  }

  push (value) { this.set(this.length, value) }

  // Indices in increasing order (sorted only if they were added out of order)
  indices () {
    const keys = Array.from(this.items.keys())
    if (!this.ordered) keys.sort((a, b) => a - b)
    return keys
  }
}

const isNode = (v) => v !== null && typeof v === 'object'

// body-parser's parameterCount: the number of '&', or undefined once it reaches the limit
function parameterCount (body, limit) {
  let count = 0
  let index = 0
  while ((index = body.indexOf('&', index)) !== -1) {
    count++
    index++
    if (count === limit) return undefined
  }
  return count
}

// qs utils.decode (utf-8)
function decode (str) {
  const s = str.replace(/\+/g, ' ')
  try {
    return decodeURIComponent(s)
  } catch (e) {
    return s
  }
}

// qs parseValues: split into decoded keys and values. A repeated key collects its values in order
// (qs's [].concat per repeat, here a push). The null-prototype object gives the same key order.
function parseValues (body, parameterLimit) {
  const values = Object.create(null)
  const parts = body.replace(/%5B/gi, '[').replace(/%5D/gi, ']').split('&', parameterLimit)
  for (const part of parts) {
    const bracketEqualsPos = part.indexOf(']=')
    const pos = bracketEqualsPos === -1 ? part.indexOf('=') : bracketEqualsPos + 1
    const key = decode(pos === -1 ? part : part.slice(0, pos))
    const val = pos === -1 ? '' : decode(part.slice(pos + 1))
    if (!hasOwn(values, key)) values[key] = val
    else if (values[key] instanceof SparseArray) values[key].push(val)
    else values[key] = SparseArray.of(values[key], val)
  }
  return values
}

// qs parseKeys: 'a[b][0]' -> ['a', '[b]', '[0]']; more than `depth` bracket groups -> 400
function splitKey (key, depth) {
  if (!key) return null
  const brackets = /(\[[^[\]]*])/
  const child = /(\[[^[\]]*])/g
  let segment = depth > 0 && brackets.exec(key)
  const parent = segment ? key.slice(0, segment.index) : key
  const chain = []
  if (parent) chain.push(parent)
  let i = 0
  while (depth > 0 && (segment = child.exec(key)) !== null && i < depth) {
    i += 1
    chain.push(segment[1])
  }
  if (segment) throw httpError(400, 'The input exceeded the depth', 'querystring.parse.rangeError')
  return chain
}

// qs parseObject: the single-path object one field describes, built from the leaf up
function parseObject (chain, leaf, arrayLimit) {
  for (let i = chain.length - 1; i >= 0; --i) {
    const root = chain[i]
    let obj
    if (root === '[]') {
      obj = leaf instanceof SparseArray ? leaf : SparseArray.of(leaf)
    } else {
      const cleanRoot = root.charAt(0) === '[' && root.charAt(root.length - 1) === ']' ? root.slice(1, -1) : root
      const index = parseInt(cleanRoot, 10)
      if (!isNaN(index) && root !== cleanRoot && String(index) === cleanRoot && index >= 0 && index <= arrayLimit) {
        obj = new SparseArray()
        obj.set(index, leaf)
      } else {
        obj = {}
        if (cleanRoot !== '__proto__') obj[cleanRoot] = leaf
      }
    }
    leaf = obj
  }
  return leaf
}

// qs arrayToObject
function arrayToObject (arr) {
  const obj = {}
  for (const i of arr.indices()) obj[i] = arr.get(i)
  return obj
}

// qs [target].concat(source)
function concat (target, source) {
  const arr = SparseArray.of(target)
  if (source instanceof SparseArray) {
    for (const i of source.indices()) arr.set(i + 1, source.get(i))
    arr.length = 1 + source.length
  } else {
    arr.push(source)
  }
  return arr
}

// qs utils.merge. `source` is always the fresh path built for one field, so each call does
// work proportional to that path; an array becomes an object at most once.
function merge (target, source) {
  if (!source) return target

  if (typeof source !== 'object') {
    if (target instanceof SparseArray) target.push(source)
    else if (isNode(target)) {
      if (source !== '__proto__') target[source] = true
    } else return SparseArray.of(target, source)
    return target
  }

  if (!isNode(target)) return concat(target, source)

  if (target instanceof SparseArray && source instanceof SparseArray) {
    for (const i of source.indices()) {
      const item = source.get(i)
      if (target.has(i)) {
        const targetItem = target.get(i)
        if (isNode(targetItem) && isNode(item)) target.set(i, merge(targetItem, item))
        else target.push(item)
      } else {
        target.set(i, item)
      }
    }
    return target
  }

  const mergeTarget = target instanceof SparseArray ? arrayToObject(target) : target
  const keys = source instanceof SparseArray ? source.indices() : Object.keys(source)
  for (const key of keys) {
    const value = source instanceof SparseArray ? source.get(key) : source[key]
    if (key === '__proto__') continue
    if (hasOwn(mergeTarget, key)) mergeTarget[key] = merge(mergeTarget[key], value)
    else mergeTarget[key] = value
  }
  return mergeTarget
}

// qs compact: every array becomes a dense JS array of its values in index order
function finish (node) {
  if (node instanceof SparseArray) return node.indices().map((i) => finish(node.get(i)))
  if (isNode(node)) {
    for (const key of Object.keys(node)) node[key] = finish(node[key])
  }
  return node
}

// Parses an application/x-www-form-urlencoded body exactly as
// bodyParser.urlencoded({ extended: true, parameterLimit, depth }) does, in time linear in its
// length (plus sorting the indices of any array whose indices arrive out of order).
// Throws a 413 error for too many fields and a 400 error for keys nested deeper than `depth`.
function parseExtendedForm (body, { parameterLimit, depth }) {
  if (!body.length) return {}
  const paramCount = parameterCount(body, parameterLimit)
  if (paramCount === undefined) throw httpError(413, 'too many parameters', 'parameters.too.many')
  const arrayLimit = Math.max(100, paramCount)
  const values = parseValues(body, parameterLimit)
  let obj = {}
  for (const key of Object.keys(values)) {
    const chain = splitKey(key, depth)
    if (chain) obj = merge(obj, parseObject(chain, values[key], arrayLimit))
  }
  return finish(obj)
}

// charset parameter of the Content-Type header, lower-cased ('' when absent)
function charsetOf (req) {
  const m = /;\s*charset\s*=\s*"?([^";\s]*)/i.exec(req.headers['content-type'] || '')
  return m ? m[1].toLowerCase() : ''
}

// Middleware: like bodyParser.urlencoded({ extended: true, ...options }), parsed with
// parseExtendedForm. The body is read by body-parser (same size limit, 413 before buffering an
// oversized body, inflation, verify), then parsed here.
function linearUrlencoded ({ limit, parameterLimit, depth }) {
  const readText = bodyParser.text({ type: FORM_TYPE, limit })
  return function linearUrlencodedParser (req, res, next) {
    if (req._body) return next()
    req.body = req.body || {}
    if (!req.is(FORM_TYPE)) return next()
    const charset = charsetOf(req)
    if (charset && charset !== 'utf-8') {
      return next(httpError(415, 'unsupported charset "' + charset.toUpperCase() + '"', 'charset.unsupported'))
    }
    readText(req, res, (err) => {
      if (err) return next(err)
      if (typeof req.body !== 'string') return next()
      try {
        req.body = parseExtendedForm(req.body, { parameterLimit, depth })
      } catch (e) {
        return next(e)
      }
      next()
    })
  }
}

// Registers every body parser, most specific routes first: body-parser (and linearUrlencoded)
// skip a request whose body is already parsed, so a route's own limits are the only ones applied.
function registerBodyParsers (app) {
  app.use(legacy.SAVE_PATHS, legacy.saveBodyParsers())
  app.use(RESULT_PATHS, linearUrlencoded(RESULT_FORM), bodyParser.json(RESULT_JSON))
  app.use(AUDIO_PATHS, bodyParser.urlencoded({ extended: true, ...AUDIO_FORM }))
  app.use(bodyParser.urlencoded({ extended: true, ...GLOBAL_FORM }))
  app.use(bodyParser.json(GLOBAL_JSON))
}

module.exports = {
  registerBodyParsers,
  linearUrlencoded,
  parseExtendedForm,
  GLOBAL_FORM,
  GLOBAL_JSON,
  AUDIO_PATHS,
  AUDIO_FORM,
  RESULT_PATHS,
  RESULT_FORM,
  RESULT_JSON
}
