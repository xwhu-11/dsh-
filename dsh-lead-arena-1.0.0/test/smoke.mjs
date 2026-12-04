/**
 * Offline smoke test for the lead-arena plugin logic.
 *
 * Runs the real plugin module against a mock Cordis context: no DSH host is
 * required, no network, and all arena state lives in an OS temp directory.
 *
 * Run: node plugins/lead-arena/test/smoke.mjs
 */

import assert from 'node:assert/strict'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { apply } from '../index.js'

const tools = new Map()
const sections = []
const disposers = []

const ctx = {
  tools: {
    register(definition) {
      tools.set(definition.name, definition)
      return () => tools.delete(definition.name)
    },
  },
  systemPrompt: {
    section(section) {
      sections.push(section)
      return () => {}
    },
    getSectionOrder() {
      return 600
    },
  },
  workingDirectory: {
    async ensure(agent) {
      return agent.cwd
    },
  },
  effect(callback) {
    disposers.push(callback())
  },
}

apply(ctx, { promptSection: true })

const root = await mkdtemp(path.join(tmpdir(), 'lead-arena-smoke-'))
const agent = { id: 'smoke-agent', cwd: root }
const signal = new AbortController().signal
const exec = { agent, signal }

async function call(name, args) {
  const tool = tools.get(name)
  assert.ok(tool, `tool ${name} is registered`)
  return tool.execute(args, exec)
}

async function readJson(relative) {
  return JSON.parse(await readFile(path.join(root, relative), 'utf8'))
}

function pass(label) {
  console.log(`PASS  ${label}`)
}

// --- registration -----------------------------------------------------------
assert.equal(tools.size, 6, 'six arena tools are registered')
assert.equal(sections.length, 1, 'protocol prompt section is registered')
assert.match(sections[0].text, /arena_judge/, 'prompt section mentions the tool loop')
pass('registration: 6 tools + protocol prompt section')

// --- init -------------------------------------------------------------------
const init = await call('arena_init', {
  objective: 'smoke leaderboard',
  rounds: 5,
  baseline: { label: 'base-v1', path: 'work/base', hash: 'abc123', score: 100, total: 1000 },
})
assert.match(init.markdown, /竞技场已建立/)
let state = await readJson('.arena/state.json')
assert.equal(state.teams.length, 2)
assert.equal(state.policy.win, 2)
assert.equal(state.policy.streak_loss_extra, -2)
pass('arena_init: state + policy created')

// --- round 1 ----------------------------------------------------------------
const open1 = await call('arena_round_open', { time_box_min: 30 })
assert.match(open1.markdown, /Round 1 已开启/)
const brief1 = await readFile(path.join(root, '.arena', 'rounds', 'round-01', 'brief-team1.md'), 'utf8')
assert.match(brief1, /唯一事实来源/)
assert.match(brief1, /角色分工/)
assert.match(brief1, /Round 1 简报 · team1/)
pass('arena_round_open: double-blind briefs written')

await call('arena_record', {
  team: 'team1',
  candidate: 'cand-t1-r1',
  hash: 'aaa',
  score: 102.5,
  total: 995,
  gates: { correctness: true, compliance: true },
  change_type: 'structural',
})
await call('arena_record', {
  team: 'team2',
  candidate: 'cand-t2-r1',
  hash: 'bbb',
  score: 101.8,
  total: 990,
  gates: { correctness: true, compliance: true },
  change_type: 'structural',
})
const judge1 = await call('arena_judge', {})
assert.match(judge1.markdown, /胜方：team1/)
state = await readJson('.arena/state.json')
assert.equal(state.teams.find((t) => t.name === 'team1').score, 2)
assert.equal(state.teams.find((t) => t.name === 'team2').score, -2)
assert.equal(state.teams.find((t) => t.name === 'team2').obligations.audit, true)
assert.equal(state.teams.find((t) => t.name === 'team1').obligations.firstMove, true)
assert.equal(state.baseline.sourceTeam, 'team1')
pass('arena_judge R1: win +2 / loss -2, audit + first-move obligations')

// --- round 2: tie below threshold ------------------------------------------
await call('arena_round_open', { directives: 'focus on dot kernel' })
await call('arena_record', { team: 'team1', candidate: 'cand-t1-r2', score: 102.6, total: 995, gates: { correctness: true, compliance: true } })
await call('arena_record', { team: 'team2', candidate: 'cand-t2-r2', score: 103.5, total: 990, gates: { correctness: true, compliance: true } })
const judge2 = await call('arena_judge', {})
assert.match(judge2.markdown, /平局/)
state = await readJson('.arena/state.json')
assert.equal(state.teams.find((t) => t.name === 'team1').score, 1)
assert.equal(state.teams.find((t) => t.name === 'team2').score, -3)
assert.equal(state.teams.find((t) => t.name === 'team2').streak, 0)
assert.equal(state.baseline.label, 'cand-t2-r2', 'tie adopts best positive candidate as next baseline')
pass('arena_judge R2: tie -1 each, best candidate adopted as baseline')

// --- round 3: team1 wins, team2 first loss ---------------------------------
await call('arena_round_open', {})
await call('arena_record', { team: 'team1', candidate: 'cand-t1-r3', score: 105, total: 990, gates: { correctness: true, compliance: true } })
await call('arena_record', { team: 'team2', candidate: 'cand-t2-r3', score: 104, total: 995, gates: { correctness: true, compliance: true } })
await call('arena_judge', {})
state = await readJson('.arena/state.json')
assert.equal(state.teams.find((t) => t.name === 'team2').streak, 1)
assert.equal(state.teams.find((t) => t.name === 'team2').obligations.rewrite, false)
pass('arena_judge R3: team1 win, team2 streak = 1')

// --- round 4: team2 second consecutive loss -> extra penalty + rewrite -----
const open4 = await call('arena_round_open', {})
assert.match(open4.markdown, /简报原文/)
await call('arena_record', { team: 'team1', candidate: 'cand-t1-r4', score: 107, total: 985, gates: { correctness: true, compliance: true } })
await call('arena_record', { team: 'team2', candidate: 'cand-t2-r4', score: 106, total: 993, gates: { correctness: true, compliance: true } })
const judge4 = await call('arena_judge', {})
assert.match(judge4.markdown, /完整重写/)
state = await readJson('.arena/state.json')
const team2 = state.teams.find((t) => t.name === 'team2')
assert.equal(team2.streak, 2)
assert.equal(team2.obligations.rewrite, true)
assert.equal(team2.lastVerdict.points, -4, 'loss -2 plus consecutive-loss extra -2')
assert.equal(team2.score, -3 - 2 - 4, 'cumulative score includes the extra penalty')
const brief5 = await call('arena_round_open', {})
assert.match(brief5.markdown, /完整重写/)
pass('arena_judge R4: consecutive-loss extra + full-rewrite obligation')

// --- violation rule ---------------------------------------------------------
await call('arena_record', { team: 'team1', candidate: 'cand-t1-r5', score: 110, total: 980, gates: { correctness: true, compliance: true } })
await call('arena_record', { team: 'team2', candidate: 'cand-t2-r5', score: 120, total: 970, gates: { correctness: false, compliance: true } })
const judge5 = await call('arena_judge', {})
assert.match(judge5.markdown, /违规/)
state = await readJson('.arena/state.json')
const afterT2 = state.teams.find((t) => t.name === 'team2')
assert.equal(afterT2.lastVerdict.points, -7, 'violation -5 replaces normal loss points, consecutive-loss extra -2 still stacks')
assert.equal(afterT2.score, -16, 'cumulative score includes violation and streak penalties')
pass('arena_judge R5: correctness-gate violation costs -5 (streak extra stacks)')

// --- status -----------------------------------------------------------------
const status = await call('arena_status', {})
assert.match(status.markdown, /累计积分/)
assert.match(status.markdown, /下一行动/)
pass('arena_status: scoreboard + next action')

// --- finalize ---------------------------------------------------------------
const finalize = await call('arena_finalize', {})
assert.match(finalize.markdown, /冠军/)
state = await readJson('.arena/state.json')
assert.equal(state.champion.team, 'team1')
assert.equal(state.status, 'finalized')
const finalMd = await readFile(path.join(root, '.arena', 'FINAL.md'), 'utf8')
assert.match(finalMd, /最终交付架构决定权/)
assert.match(finalMd, /独立验收报告/)
pass('arena_finalize: champion, decision right, acceptance-report obligation')

console.log(`\nALL PASS  (${root})`)
