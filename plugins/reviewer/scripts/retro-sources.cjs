'use strict'
// Readers for the two session sources /reviewer:retro uses besides the records folder. Both are read-only.
//   sessionDir    Claude Code's session transcripts for a project: ~/.claude/projects/<git root, non-alphanumerics -> '-'>
//   readSessions  per session in a time window: typed slash commands, AskUserQuestion calls, the git branch
//   readInsights  what /insights left in ~/.claude/usage-data: whether it covers the window, and its per-session facets
// Transcripts are streamed line by line (they can be large) and a malformed line is skipped. The facets files are an
// internal format of Claude Code: a file without the expected keys is counted as unreadable, never guessed at.
const fs = require('fs')
const os = require('os')
const path = require('path')
const readline = require('readline')

const inWindow = (ts, from, to) => typeof ts === 'string' && ts >= from && ts <= to
const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null } }

function sessionDir(gitRoot, home = os.homedir()) {
  const dir = path.join(home, '.claude', 'projects', gitRoot.replace(/[^A-Za-z0-9]/g, '-'))
  return fs.existsSync(dir) ? dir : null
}

const COMMAND = /<command-name>(\/[^<\s]+)<\/command-name>/

// A typed command is counted once per user row (by uuid): the same text is repeated in other row types
// (api-request-shape, attachment, system) and in sidechain rows, which are not the user typing.
async function readSession(file, from, to) {
  const commands = {}, seen = new Set(), asks = new Set()
  let branch = null, hit = false
  const rl = readline.createInterface({ input: fs.createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity })
  for await (const line of rl) {
    if (!line) continue
    let r
    try { r = JSON.parse(line) } catch { continue }
    if (!r || typeof r !== 'object' || !inWindow(r.timestamp, from, to)) continue
    hit = true
    if (typeof r.gitBranch === 'string' && r.gitBranch) branch = r.gitBranch
    const content = r.message && r.message.content
    if (r.type === 'user' && !r.isSidechain && typeof content === 'string' && r.uuid && !seen.has(r.uuid)) {
      const m = content.match(COMMAND)
      if (m) { seen.add(r.uuid); commands[m[1]] = (commands[m[1]] || 0) + 1 }
    }
    if (r.type === 'assistant' && Array.isArray(content)) {
      for (const b of content) if (b && b.type === 'tool_use' && b.name === 'AskUserQuestion') asks.add(b.id || `${r.uuid}:${asks.size}`)
    }
  }
  return hit ? { session_id: path.basename(file, '.jsonl'), branch, commands, asked: asks.size } : null
}

async function readSessions(dir, from, to) {
  if (!dir) return []
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')).sort()
  const out = []
  for (const f of files) {
    const file = path.join(dir, f)
    if (fs.statSync(file).mtime.toISOString() < from) continue   // not written since the window opened
    const s = await readSession(file, from, to)
    if (s) out.push(s)
  }
  return out
}

const FACET_KEYS = ['friction_counts', 'brief_summary']
// project_sessions is the number of session files in the window (sessionIds), not of session-meta rows: session-meta only
// grows when /insights runs, so counting it would read 0 of 0 and never say the data is old.
function readInsights(gitRoot, sessionIds, from, to, home = os.homedir()) {
  const base = path.join(home, '.claude', 'usage-data')
  const res = { state: 'missing', newest: null, project_sessions: sessionIds.length, covered: 0, unreadable: 0, sessions: [] }
  if (!fs.existsSync(base)) return res
  const metaDir = path.join(base, 'session-meta'), facetDir = path.join(base, 'facets')
  const isProject = (p) => typeof p === 'string' && (p === gitRoot || p.startsWith(gitRoot + path.sep))
  if (fs.existsSync(metaDir)) {
    for (const f of fs.readdirSync(metaDir).filter((x) => x.endsWith('.json'))) {
      const m = readJson(path.join(metaDir, f))
      if (m && isProject(m.project_path) && typeof m.start_time === 'string' && (!res.newest || m.start_time > res.newest)) res.newest = m.start_time
    }
  }
  for (const id of sessionIds) {
    const file = path.join(facetDir, `${id}.json`)
    if (!fs.existsSync(file)) continue
    res.covered++
    const f = readJson(file)
    if (!f || typeof f !== 'object' || Array.isArray(f) || !FACET_KEYS.every((k) => k in f)) { res.unreadable++; continue }
    res.sessions.push({ session_id: id, friction_counts: f.friction_counts, friction_detail: f.friction_detail ?? null, brief_summary: f.brief_summary })
  }
  const thin = res.project_sessions > 0 && res.covered / res.project_sessions < 0.5
  res.state = thin || !res.newest || res.newest < from ? 'stale' : 'ok'
  return res
}

module.exports = { sessionDir, readSessions, readInsights }
