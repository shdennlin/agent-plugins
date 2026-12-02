#!/usr/bin/env node
// Paired rule probe: does an extra reminder of ONE rule change how often a first-draft tasks.md breaks it? The same change is
// written N times per arm (A: today's instructions; B: plus the reminder), each in one turn with no tools, then every draft is
// checked against the rule by a separate model, blinded and shuffled (templates/rule-probe-checker.md). A make-command count by
// script is the noise control (a rule the reminder does not mention). Report counts with n; never a verdict.
//
//   node plugins/reviewer/tests/rule-probe/run.mjs --change-dir <abs> --instructions <spectra instructions tasks --json>
//        --rule "<rule text>" [--reminder <file>] [--per-arm 2] [--author-model claude-opus-5-5] [--checker-model claude-sonnet-5-5]
//        [--budget <tokens per draft, default 120000>] [--out <dir>] [--seed <s>]
//
// Cost gate: the first draft's tokens are measured; above --budget the run stops (exit 3) before spending more.
// Resume: a draft-<arm><n>.md already in --out is reused (0 tokens), so a stopped run is not paid twice. Use full model ids:
// the alias `opus` failed here with "No messages returned from query" on a 60 KB prompt that the full id ran.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const HERE = path.dirname(fileURLToPath(import.meta.url))
const { authorPrompt, blind, checkerPrompt, makeControl, score } = require('./probe.cjs')
const { ruleId } = require('../../scripts/read-rules.cjs')

const o = { changeDir: '', instructions: '', rule: '', reminder: path.join(HERE, 'reminder.md'), perArm: 2, authorModel: 'claude-opus-5-5', checkerModel: 'claude-sonnet-5-5', budget: 120000, out: '', seed: 'rule-probe' }
const argv = process.argv.slice(2)
for (let i = 0; i < argv.length; i++) {
  const a = argv[i], next = () => argv[++i]
  if (a === '--change-dir') o.changeDir = path.resolve(next())
  else if (a === '--instructions') o.instructions = path.resolve(next())
  else if (a === '--rule') o.rule = next()
  else if (a === '--reminder') o.reminder = path.resolve(next())
  else if (a === '--per-arm') o.perArm = Number(next())
  else if (a === '--author-model') o.authorModel = next()
  else if (a === '--checker-model') o.checkerModel = next()
  else if (a === '--budget') o.budget = Number(next())
  else if (a === '--out') o.out = path.resolve(next())
  else if (a === '--seed') o.seed = next()
  else { console.error(`rule-probe: unknown argument: ${a}`); process.exit(1) }
}
if (!o.changeDir || !o.instructions || !o.rule) { console.error('rule-probe: --change-dir, --instructions and --rule are required'); process.exit(1) }
if (!o.out) o.out = path.join(os.tmpdir(), `reviewer-rule-probe-${new Date().toISOString().replace(/[:.]/g, '-')}`)
fs.mkdirSync(o.out, { recursive: true })

const files = {}
const walk = (dir) => { for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
  const p = path.join(dir, e.name)
  if (e.isDirectory()) walk(p)
  else if (e.name.endsWith('.md') && e.name !== 'tasks.md') files[path.relative(o.changeDir, p)] = fs.readFileSync(p, 'utf8')
} }
walk(o.changeDir)
const raw = JSON.parse(fs.readFileSync(o.instructions, 'utf8'))
const instr = Object.fromEntries(['instruction', 'template', 'rules', 'context', 'locale'].filter((k) => k in raw).map((k) => [k, raw[k]]))
const reminder = fs.readFileSync(o.reminder, 'utf8').replace(/<!--[\s\S]*?-->\n?/g, '').trim()
const id = ruleId('tasks', o.rule)
const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'rule-probe-cwd-'))   // an untrusted empty folder: no project instructions for either arm

const usage = (j) => Object.values(j.modelUsage || {}).reduce((n, m) => n + (m.inputTokens || 0) + (m.outputTokens || 0) + (m.cacheReadInputTokens || 0) + (m.cacheCreationInputTokens || 0), 0)
// the prompt goes as an argument after `--` (a 60 KB prompt on stdin came back "No messages returned from query"); one retry
function claude(prompt, model, tries = 2) {
  const r = spawnSync('claude', ['-p', '--model', model, '--output-format', 'json', '--disallowedTools', 'Bash,Read,Write,Edit,Glob,Grep,Agent,WebFetch,WebSearch', '--', prompt], { cwd, encoding: 'utf8', maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'pipe'] })
  if (r.status !== 0 && tries > 1) { console.log(`claude exited ${r.status} (${String(r.stderr || r.stdout).trim().slice(0, 120)}); retrying once`); return claude(prompt, model, tries - 1) }
  if (r.status !== 0) throw new Error(`claude exited ${r.status}: ${String(r.stderr || r.stdout).slice(0, 300)}`)
  const j = JSON.parse(r.stdout)
  return { text: String(j.result || ''), tokens: usage(j), usd: j.total_cost_usd || 0 }
}

const log = { drafts: [], checks: [], tokens: 0, usd: 0 }
const save = () => fs.writeFileSync(path.join(o.out, 'probe.json'), JSON.stringify({ options: { ...o, rule_id: id }, ...log }, null, 1))
const drafts = []
for (let n = 1; n <= o.perArm; n++) for (const arm of ['A', 'B']) {
  const kept = path.join(o.out, `draft-${arm}${n}.md`)
  const d = fs.existsSync(kept) ? { text: fs.readFileSync(kept, 'utf8'), tokens: 0, usd: 0, reused: true } : claude(authorPrompt(files, instr, arm === 'B' ? reminder : null), o.authorModel)
  drafts.push({ arm, n, text: d.text })
  log.drafts.push({ arm, n, tokens: d.tokens, usd: d.usd, control: makeControl(d.text) }); log.tokens += d.tokens; log.usd += d.usd
  fs.writeFileSync(path.join(o.out, `draft-${arm}${n}.md`), d.text); save()
  console.log(`draft ${arm}${n}: ${d.tokens} tokens, ${d.usd.toFixed(3)} USD`)
  if (drafts.length === 1 && !d.reused && d.tokens > o.budget) { console.log(`over the budget of ${o.budget} tokens per draft: stopping before spending more (see ${o.out})`); process.exit(3) }
}
const { blinded, key } = blind(drafts, o.seed)
const template = fs.readFileSync(path.join(HERE, '..', '..', 'templates', 'rule-probe-checker.md'), 'utf8').replace(/<!--[\s\S]*?-->\n?/, '')
const verdicts = {}
for (const b of blinded) {
  const c = claude(checkerPrompt(template, o.rule, id, b.text), o.checkerModel)
  const m = c.text.match(/\{[\s\S]*\}/)
  try { verdicts[b.label] = JSON.parse(m ? m[0] : c.text) } catch { verdicts[b.label] = { tasks: [], unreadable: c.text.slice(0, 300) } }
  log.checks.push({ label: b.label, tokens: c.tokens, usd: c.usd }); log.tokens += c.tokens; log.usd += c.usd; save()
}
fs.writeFileSync(path.join(o.out, 'verdicts.json'), JSON.stringify({ key, verdicts }, null, 1))
const s = score(key, verdicts)
log.score = s; save()
console.log(JSON.stringify({ rule_id: id, score: s, control: log.drafts.map((d) => ({ draft: d.arm + d.n, ...d.control })), tokens: log.tokens, usd: Number(log.usd.toFixed(3)), out: o.out }, null, 1))
