/**
 * Lead-Competition Arena — a Cordis Host plugin for the DeepSeek Harness profile.
 *
 * It distills the multi-agent collaboration architecture used in the CS1602
 * leaderboard project into reusable orchestration tools:
 *
 *   Lead (orchestrator / judge)
 *     + two independent, double-blind teams (leader / architect / executor)
 *     + per-round brief -> candidate recording -> unified verdict
 *     + reward / punishment scoring, streak obligations, shared winner baseline
 *     + a repeatable round loop ending in a champion with delivery rights
 *
 * Arena state lives in `<workspace>/.arena/` (state.json, scoreboard.md,
 * rounds/round-NN/brief-<team>.md, verdicts/round-NN.json, FINAL.md).
 *
 * The plugin deliberately does not spawn agents or run judge scripts itself:
 * the Lead agent owns those actions with its own tools, and this plugin owns
 * the protocol, bookkeeping, scoring, and hand-off obligations. External
 * submission stays human-only.
 */

import { promises as fsp } from 'node:fs'
import path from 'node:path'

const name = 'lead-arena'
const inject = ['tools', 'systemPrompt', 'workingDirectory']

const STATE_VERSION = 1
const STATE_DIR = '.arena'

const DEFAULT_POLICY = {
  win: 2,
  loss: -2,
  tie: -1,
  streak_loss_extra: -2,
  violation: -5,
  streak_limit: 2,
}

const DEFAULT_JUDGE = {
  metric: 'S',
  direction: 'higher',
  min_gain_pct: 1,
  aa_sigma_pct: 0,
  require_total: false,
  reject_state_changes: false,
  gate_correctness: true,
  gate_compliance: true,
  pair_rounds: 3,
}

const DEFAULT_TEAMS = [
  { name: 'team1', dir: 'work/team1' },
  { name: 'team2', dir: 'work/team2' },
]

const TOOL_NAMES = [
  'arena_init',
  'arena_round_open',
  'arena_record',
  'arena_judge',
  'arena_status',
  'arena_finalize',
]

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------

function nowIso() {
  return new Date().toISOString()
}

function pad2(value) {
  return String(value).padStart(2, '0')
}

function round2(value) {
  return Math.round(value * 100) / 100
}

function fmtNum(value) {
  if (!Number.isFinite(value)) return '-'
  if (Number.isInteger(value)) return String(value)
  return String(round2(value))
}

function fmtSigned(value) {
  if (!Number.isFinite(value)) return '-'
  return value > 0 ? `+${fmtNum(value)}` : fmtNum(value)
}

function fmtPct(value) {
  if (!Number.isFinite(value)) return '-'
  return `${value > 0 ? '+' : ''}${round2(value)}%`
}

function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function mergeDefaults(defaults, override, label) {
  const merged = { ...defaults }
  if (override === undefined || override === null) return merged
  if (!isObject(override)) throw new Error(`${label} must be an object`)
  for (const key of Object.keys(override)) {
    if (!Object.hasOwn(defaults, key)) {
      throw new Error(`${label}.${key} is unknown; allowed keys: ${Object.keys(defaults).join(', ')}`)
    }
    merged[key] = override[key]
  }
  return merged
}

function numberArg(value, field, opts = {}) {
  const { required = false, integer = false, min, max } = opts
  if (value === undefined || value === null) {
    if (required) throw new Error(`${field} is required`)
    return undefined
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`${field} must be a finite number`)
  if (integer && !Number.isInteger(value)) throw new Error(`${field} must be an integer`)
  if (min !== undefined && value < min) throw new Error(`${field} must be >= ${min}`)
  if (max !== undefined && value > max) throw new Error(`${field} must be <= ${max}`)
  return value
}

function integerArg(value, field, fallback, min) {
  if (value === undefined || value === null) return fallback
  return numberArg(value, field, { integer: true, min: min === undefined ? undefined : min })
}

function stringArg(value, field, opts = {}) {
  const { required = false } = opts
  if (value === undefined || value === null) {
    if (required) throw new Error(`${field} is required`)
    return undefined
  }
  if (typeof value !== 'string') throw new Error(`${field} must be a string`)
  return value
}

function booleanArg(value, field, opts = {}) {
  const { required = false, fallback } = opts
  if (value === undefined || value === null) {
    if (required) throw new Error(`${field} is required`)
    return fallback
  }
  if (typeof value !== 'boolean') throw new Error(`${field} must be a boolean`)
  return value
}

function enumArg(value, field, allowed) {
  if (typeof value !== 'string' || !allowed.includes(value)) {
    throw new Error(`${field} must be one of: ${allowed.join(', ')}`)
  }
  return value
}

function validatePolicy(policy) {
  const out = { ...policy }
  for (const key of ['win', 'loss', 'tie', 'streak_loss_extra', 'violation']) {
    out[key] = numberArg(out[key], `policy.${key}`, { required: true })
  }
  out.streak_limit = numberArg(out.streak_limit, 'policy.streak_limit', { required: true, integer: true, min: 1 })
  return out
}

function validateJudge(judge) {
  const out = { ...judge }
  out.metric = stringArg(out.metric, 'judge.metric', { required: true })
  out.direction = enumArg(out.direction, 'judge.direction', ['higher', 'lower'])
  out.min_gain_pct = numberArg(out.min_gain_pct, 'judge.min_gain_pct', { required: true, min: 0 })
  out.aa_sigma_pct = numberArg(out.aa_sigma_pct, 'judge.aa_sigma_pct', { required: true, min: 0 })
  out.pair_rounds = numberArg(out.pair_rounds, 'judge.pair_rounds', { required: true, integer: true, min: 1 })
  out.require_total = booleanArg(out.require_total, 'judge.require_total', { required: true })
  out.reject_state_changes = booleanArg(out.reject_state_changes, 'judge.reject_state_changes', { required: true })
  out.gate_correctness = booleanArg(out.gate_correctness, 'judge.gate_correctness', { required: true })
  out.gate_compliance = booleanArg(out.gate_compliance, 'judge.gate_compliance', { required: true })
  return out
}

function readBaseline(input, label) {
  if (!isObject(input)) throw new Error(`${label} must be an object`)
  const out = { label: stringArg(input.label, `${label}.label`, { required: true }) }
  if (input.path !== undefined) out.path = stringArg(input.path, `${label}.path`)
  if (input.hash !== undefined) out.hash = stringArg(input.hash, `${label}.hash`)
  if (input.score !== undefined) out.score = numberArg(input.score, `${label}.score`)
  if (input.total !== undefined) out.total = numberArg(input.total, `${label}.total`)
  return out
}

function readGates(input) {
  if (!isObject(input)) throw new Error('gates must be an object with correctness and compliance booleans')
  const out = {
    correctness: booleanArg(input.correctness, 'gates.correctness', { required: true }),
    compliance: booleanArg(input.compliance, 'gates.compliance', { required: true }),
  }
  if (input.evidence !== undefined) out.evidence = stringArg(input.evidence, 'gates.evidence')
  return out
}

// ---------------------------------------------------------------------------
// Arena state I/O
// ---------------------------------------------------------------------------

async function resolveArena(exec, ctx) {
  const cwd = exec.agent !== undefined
    ? await ctx.workingDirectory.ensure(exec.agent, exec.signal)
    : process.cwd()
  const dir = path.join(cwd, STATE_DIR)
  return {
    cwd,
    dir,
    state: path.join(dir, 'state.json'),
    scoreboard: path.join(dir, 'scoreboard.md'),
  }
}

async function readState(paths) {
  try {
    const text = await fsp.readFile(paths.state, 'utf8')
    return JSON.parse(text)
  } catch (error) {
    if (error && error.code === 'ENOENT') return null
    throw error
  }
}

async function writeJson(file, value) {
  await fsp.mkdir(path.dirname(file), { recursive: true })
  await fsp.writeFile(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

async function writeText(file, text) {
  await fsp.mkdir(path.dirname(file), { recursive: true })
  await fsp.writeFile(file, text.endsWith('\n') ? text : `${text}\n`, 'utf8')
}

async function saveArena(paths, state) {
  state.updatedAt = nowIso()
  await writeJson(paths.state, state)
  await writeText(paths.scoreboard, renderScoreboard(state))
}

function serialize(fn) {
  const run = mutationChain.then(() => fn())
  mutationChain = run.then(() => undefined, () => undefined)
  return run
}

let mutationChain = Promise.resolve()

// ---------------------------------------------------------------------------
// Domain helpers
// ---------------------------------------------------------------------------

function requiredGain(state) {
  const judge = state.judge
  let threshold = Number.isFinite(judge.min_gain_pct) ? judge.min_gain_pct : 1
  if (Number.isFinite(judge.aa_sigma_pct) && judge.aa_sigma_pct > 0) {
    threshold = Math.max(threshold, Math.max(judge.aa_sigma_pct * 3, 5))
  }
  return threshold
}

function gainAgainst(baselineScore, score, direction) {
  if (!Number.isFinite(baselineScore) || baselineScore === 0 || !Number.isFinite(score)) return null
  const base = Math.abs(baselineScore)
  const raw = direction === 'lower'
    ? (baselineScore - score) / base
    : (score - baselineScore) / base
  return raw * 100
}

function totalSameDirection(judge, baseline, submission) {
  if (!judge.require_total) return true
  if (!Number.isFinite(baseline.total) || !Number.isFinite(submission.total)) return true
  const metricDelta = submission.score - baseline.score
  if (Math.abs(metricDelta) < 1e-12) return true
  const totalFavourable = submission.total < baseline.total
  if (judge.direction === 'lower') return (metricDelta < 0) === totalFavourable
  return (metricDelta > 0) === totalFavourable
}

function gatePass(judge, submission) {
  const correctness = !judge.gate_correctness || submission.gates.correctness !== false
  const compliance = !judge.gate_compliance || submission.gates.compliance !== false
  return correctness && compliance
}

function findRound(state, roundNo) {
  if (!Number.isInteger(roundNo)) return undefined
  return state.rounds.find((entry) => entry.round === roundNo)
}

function openRound(state) {
  return state.rounds.find((entry) => entry.status !== 'judged') ?? undefined
}

function teamState(state, teamName) {
  const team = state.teams.find((entry) => entry.name === teamName)
  if (team === undefined) {
    const known = state.teams.map((entry) => entry.name).join(', ')
    throw new Error(`unknown team "${teamName}"; known teams: ${known}`)
  }
  return team
}

function candidateBaseline(submission, roundNo, teamName) {
  const out = {
    label: submission.candidate,
    score: submission.score,
    sourceRound: roundNo,
    sourceTeam: teamName,
  }
  if (submission.path !== undefined) out.path = submission.path
  if (submission.hash !== undefined) out.hash = submission.hash
  if (submission.total !== undefined) out.total = submission.total
  return out
}

function statusLabel(status) {
  switch (status) {
    case 'ready': return '待开启第 1 轮'
    case 'briefed': return '本轮简报已下发，等待提交'
    case 'collecting': return '本轮正在收集提交'
    case 'judged': return '本轮已判决'
    case 'finalized': return '已终局'
    default: return status
  }
}

function obligationsText(team) {
  const lines = []
  if (team.obligations.firstMove) lines.push('先手权：可指定本轮优化方向（由 Lead 转达给双方简报）。')
  if (team.obligations.rewrite) lines.push('连续两轮负：本轮必须完整重写，不得只在起点上增量修改。')
  else if (team.obligations.audit) lines.push('独立审计：提交中必须包含对当前起点（上轮胜方代码）的独立审计报告。')
  if (team.obligations.acceptanceReport) lines.push('终局验收：必须提交独立验收报告。')
  if (lines.length === 0) lines.push('无额外义务：正常竞争轮。')
  return lines
}

// ---------------------------------------------------------------------------
// Markdown renderers
// ---------------------------------------------------------------------------

function renderSubmissionRow(state, submission) {
  const judge = state.judge
  const gain = Number.isFinite(submission.gainPct) ? fmtPct(submission.gainPct) : '-'
  return `| ${submission.team} | ${submission.candidate} | ${submission.gates.correctness ? 'PASS' : 'FAIL'} | ${submission.gates.compliance ? 'PASS' : 'FAIL'} | ${fmtNum(submission.score)} | ${gain} |`
}

function renderRoundSection(state, round) {
  const judge = state.judge
  const lines = []
  const baseline = round.baseline
  lines.push(`### Round ${round.round} - ${round.objective}`, '')
  lines.push(`- 起点：${baseline.label}${baseline.path === undefined ? '' : ` (${baseline.path})`}  |  ${judge.metric} = ${fmtNum(baseline.score)}${baseline.total === undefined ? '' : `  |  total = ${fmtNum(baseline.total)}`}`)
  lines.push(`- 状态：${round.status}  |  开启：${round.openedAt}${round.judgedAt === undefined ? '' : `  |  判决：${round.judgedAt}`}`)
  const submissionNames = Object.keys(round.submissions ?? {})
  if (submissionNames.length > 0) {
    lines.push('', `| 队伍 | 候选 | 正确性 | 合规 | ${judge.metric} | 相对起点 |`, '| --- | --- | --- | --- | ---: | ---: |')
    for (const teamName of state.teams.map((team) => team.name)) {
      const submission = round.submissions[teamName]
      if (submission === undefined) {
        lines.push(`| ${teamName} | (未提交) | - | - | - | - |`)
      } else {
        lines.push(renderSubmissionRow(state, submission))
      }
    }
  }
  const verdict = round.verdict
  if (verdict !== undefined && verdict !== null) {
    const winnerText = verdict.winner === null || verdict.winner === undefined ? '无（平局/无效轮）' : verdict.winner
    lines.push('', `- 判决：**${verdict.kind === 'violation' ? '违规轮' : verdict.kind === 'tie' ? '平局' : '胜出'}**  |  胜方：${winnerText}  |  有效增益门槛：${fmtPct(verdict.requiredGainPct)}`)
    const pointText = state.teams.map((team) => `${team.name} ${fmtSigned(verdict.points[team.name] ?? 0)}`).join('  |  ')
    lines.push(`- 本轮积分：${pointText}`)
    if (verdict.notes !== undefined && verdict.notes.length > 0) {
      for (const note of verdict.notes) lines.push(`- ${note}`)
    }
  }
  lines.push('')
  return lines
}

function renderScoreboard(state) {
  const policy = state.policy
  const judge = state.judge
  const required = requiredGain(state)
  const lines = []
  lines.push(`# ${state.objective} - 竞技场记分板`, '')
  lines.push(`> 状态：${statusLabel(state.status)}  |  计划轮次：${state.roundsPlanned}  |  当前轮：${state.currentRound === null ? '-' : state.currentRound}  |  更新：${state.updatedAt ?? nowIso()}`, '')
  lines.push('## 奖惩与判分口径', '')
  lines.push('| 项 | 值 |', '| --- | --- |')
  lines.push(`| 胜 / 负 / 平 | +${policy.win} / ${policy.loss} / ${policy.tie} |`)
  lines.push(`| 连续负满 ${policy.streak_limit} 轮额外 | ${policy.streak_loss_extra} |`)
  lines.push(`| 正确性/合规违规 | ${policy.violation}（该轮违规队判负） |`)
  lines.push(`| 有效增益门槛 | ${fmtPct(required)}${judge.aa_sigma_pct > 0 ? `（A/A 校准：3sigma = ${fmtPct(judge.aa_sigma_pct * 3)}，阈值取 max(3sigma, 5%)）` : ''} |`)
  lines.push(`| 判分口径 | ${judge.metric}（${judge.direction === 'higher' ? '越高越好' : '越低越好'}），同 session 配对 ${judge.pair_rounds} 轮中位${judge.require_total ? '，且与 total 同向' : ''} |`)
  if (judge.reject_state_changes) lines.push('| 改动类型 | 仅接受结构型改动；状态型候选不得胜出 |')
  lines.push('', '## 累计积分', '')
  lines.push('| 队伍 | 积分 | 胜 | 负 | 平 | 连负 | 下一轮义务 |', '| --- | ---: | ---: | ---: | ---: | ---: | --- |')
  const sortedTeams = [...state.teams].sort((a, b) => b.score - a.score)
  for (const team of sortedTeams) {
    const obligations = obligationsText(team).join(' ')
    lines.push(`| ${team.name} | ${fmtSigned(team.score)} | ${team.wins} | ${team.losses} | ${team.ties} | ${team.streak} | ${obligations} |`)
  }
  lines.push('', '## 轮次台账', '')
  if (state.rounds.length === 0) {
    lines.push('_尚无轮次。调用 arena_round_open 开启第 1 轮。_')
  } else {
    for (const round of state.rounds) lines.push(...renderRoundSection(state, round))
  }
  if (state.champion !== null && state.champion !== undefined) {
    lines.push('## 终局', '')
    lines.push(`- 冠军：**${state.champion.team}**（累计 ${fmtSigned(state.champion.score)}）`)
    lines.push(`- 权利：最终交付架构决定权；其余队伍须提交独立验收报告。`)
    if (state.champion.notes) lines.push(`- 备注：${state.champion.notes}`)
    lines.push('')
  }
  return lines.join('\n')
}

function renderBrief(state, round, team) {
  const judge = state.judge
  const required = requiredGain(state)
  const baseline = round.baseline
  const lines = []
  lines.push(`# Round ${round.round} 简报 · ${team.name}`, '')
  lines.push(`> 竞技场：${state.objective}`)
  lines.push(`> 时间盒：${round.timeBoxMin} 分钟  |  生成：${nowIso()}  |  唯一事实来源：本简报 + Lead 指定的共享规则`, '')
  lines.push('## 1. 起点', '')
  lines.push(`- 标签：${baseline.label}`)
  lines.push(`- 路径：${baseline.path === undefined ? '-' : baseline.path}`)
  lines.push(`- 指纹：${baseline.hash === undefined ? '-' : baseline.hash}`)
  lines.push(`- 基准分（统一判分协议实测）：${judge.metric} = ${fmtNum(baseline.score)}${baseline.total === undefined ? '' : `  |  total = ${fmtNum(baseline.total)}`}`)
  lines.push('')
  lines.push('## 2. 本轮目标', '')
  lines.push(round.objective)
  if (round.directives) {
    lines.push('')
    lines.push(`本轮方向（Lead / 上轮胜方先手指定）：${round.directives}`)
  }
  lines.push('')
  lines.push('## 3. 你的义务', '')
  for (const item of obligationsText(team)) lines.push(`- ${item}`)
  lines.push('')
  lines.push('## 4. 角色分工（三层）', '')
  lines.push('- leader：制定 PLAN / STATUS、调度、独立复核、验收并写 SUBMISSION。')
  lines.push('- architect：分项 profiling、原语地板对照、DESIGN、可运行原型、风险矩阵。')
  lines.push('- executor：实现优化、同进程交错 A/B、测试与语义对拍、快照回滚链。')
  lines.push('若由单个智能体承担多角色，按 leader -> architect -> executor 的顺序推进。')
  lines.push('')
  lines.push('## 5. 硬规则与验收门', '')
  lines.push(state.rules.trim() === '' ? '- （Lead 未附加项目硬规则；沿用任务原始约束。）' : state.rules)
  lines.push(`- 正确性门：${judge.gate_correctness ? '必须 PASS（公开测试/专项验证全部通过）' : '按项目约定。'}`)
  lines.push(`- 合规门：${judge.gate_compliance ? '必须 PASS（规则扫描/红线检查通过）' : '按项目约定。'}`)
  lines.push(`- 性能门：相对起点的有效增益必须 >= ${fmtPct(required)}；同 session 配对、${judge.pair_rounds} 轮取中位${judge.require_total ? '；且 ' + judge.metric + ' 与 total 必须同向变动' : ''}。`)
  if (judge.reject_state_changes) lines.push('- 改动类型门：只接受结构型改动；状态型（预热/GC/环境）改动不得作为胜出候选。')
  lines.push('- 无数据不采纳：不得用未配对测量、跨 session 绝对耗时或单次结果作为胜负证据。')
  lines.push('')
  lines.push('## 6. 提交要求', '')
  lines.push(`- 提交 SUBMISSION_R${round.round}.md：改动摘要、逐项与综合 ${judge.metric} 测量、正确性证据、合规扫描结果、回滚快照、风险与残余不确定性。`)
  lines.push(`- 向 Lead 汇报格式：[round${round.round}][${team.name}][role] 状态/数据/下一步`)
  lines.push('- 候选必须由 Lead 用统一判分器在同 session 配对测量后录制；队伍自报数字不作为判分依据。')
  lines.push('')
  lines.push('## 7. 隔离与信息流', '')
  lines.push(`- 只能在 ${team.dir} 内写入；不得读取其他队伍目录、不得直接联系其他队伍。`)
  lines.push('- 起点代码、公开情报、胜方代码与判决由 Lead 单点转发；对判分口径的疑问先问 Lead。')
  lines.push('- 禁止任何外部上传/提交；是否对外提交由人类决定。')
  lines.push('')
  lines.push('## 8. 当前累计分与奖惩', '')
  const scores = state.teams.map((entry) => `${entry.name} ${fmtSigned(entry.score)}`).join('  |  ')
  lines.push(scores)
  lines.push(`本轮结算：胜 +${state.policy.win} / 负 ${state.policy.loss} / 平 ${state.policy.tie} / 连续负额外 ${state.policy.streak_loss_extra} / 违规 ${state.policy.violation}。`)
  return lines.join('\n')
}

function nextAction(state) {
  if (state.status === 'finalized') return '已终局：归档交付物；外部提交由人类执行。'
  const open = openRound(state)
  if (open !== undefined) {
    if (open.status === 'briefed' || open.status === 'collecting') {
      const missing = state.teams.filter((team) => open.submissions[team.name] === undefined).map((team) => team.name)
      if (missing.length > 0) {
        return `Round ${open.round} 收集中：等待 ${missing.join(', ')} 提交后用 arena_record 录制，再调用 arena_judge。`
      }
      return `Round ${open.round} 全部提交已录制：调用 arena_judge 判决。`
    }
  }
  const next = (state.currentRound ?? 0) + 1
  if (state.rounds.length === 0) {
    return '调用 arena_round_open 开启 Round 1（首次需要 baseline 起点分数）。'
  }
  if (state.currentRound >= state.roundsPlanned) {
    return `计划轮次（${state.roundsPlanned}）已到：可 arena_finalize 终局，或继续 arena_round_open 加赛竞轮。`
  }
  return `调用 arena_round_open 开启 Round ${next}（默认从上一轮判决产生的共同起点出发）。`
}

// ---------------------------------------------------------------------------
// Tool output helper
// ---------------------------------------------------------------------------

function ok(markdown, details) {
  const out = { markdown: String(markdown) }
  if (details !== undefined) {
    out.details = typeof details === 'string' ? details : JSON.stringify(details)
  }
  return out
}

function textTool(toolName, description, parameters, handler) {
  return {
    name: toolName,
    description,
    parameters,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          markdown: { type: 'string', description: 'Markdown report for the Lead.' },
          details: { type: 'string', description: 'Optional compact machine-readable details as a JSON string.' },
        },
        required: ['markdown'],
      },
      render(_args, value) {
        return [{ type: 'text', text: value.details === undefined ? value.markdown : `${value.markdown}\n\n${value.details}` }]
      },
    },
    execute: handler,
  }
}

function baselineSchema() {
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      label: { type: 'string', description: 'Human label of the shared starting implementation.' },
      path: { type: 'string', description: 'Workspace-relative path of the starting candidate.' },
      hash: { type: 'string', description: 'Content hash of the starting candidate, when available.' },
      score: { type: 'number', description: 'Measured primary score under the judge protocol.' },
      total: { type: 'number', description: 'Measured secondary metric (for example total milliseconds).' },
    },
    required: ['label'],
  }
}

function overrideSchema() {
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      kind: { type: 'string', enum: ['win', 'tie', 'violation'], description: 'Verdict to force instead of the automatic rule.' },
      team: { type: 'string', description: 'Team to force as winner or violator; required for win and violation.' },
      note: { type: 'string', description: 'Reason recorded in the scoreboard.' },
    },
    required: ['kind'],
  }
}

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

function apply(ctx, config = {}) {
  const promptEnabled = config === null || config === undefined || config.promptSection !== false

  // --- system prompt section -------------------------------------------------
  if (promptEnabled) {
    const section = {
      name: 'lead-arena:protocol',
      order: resolveSectionOrder(ctx),
      text: [
        '## Lead 竞争轮竞技场（lead-arena 插件）',
        '当用户要求以「Lead 竞争轮」方式组织多智能体竞争（两支或多支双盲队伍、轮次竞争、统一判分、奖惩积分）时，使用 arena_* 工具维护协议状态，不要手写记分板：',
        '1. arena_init 建立竞技场（目标、队伍、计划轮次、奖惩/判分策略）；随后每轮：arena_round_open 生成各队双盲简报与共享起点 -> 用 send_message 只把各自简报发给该队。队伍之间不得直接通信、不得读取对方工作区，一切跨队信息（起点代码、公开情报、胜方代码、判决）由 Lead 单点转发。',
        '2. 队伍提交后，Lead 亲自用统一 judge 做同 session 配对测量（多轮中位）与正确性/合规门，然后 arena_record 录制每个候选，arena_judge 判决；插件按策略结算积分、连负/违规/平局，并给出下一轮共同起点与各队义务（先手权/独立审计/完整重写）。',
        '3. 判分纪律：本地小幅差异先做 A/A 校准，采纳阈值 = max(3σ_AA, 5%)；只有结构型改动可迁移，状态型改动（预热/GC/环境）不提交；判分指标与 total 须同向；两次低于基线即冻结回滚。对外上传/提交只能由人类执行。',
        '4. 判决后用 arena_status 查看状态与下一步；到达计划轮次或任务完成时 arena_finalize 产生冠军、最终交付决定权与独立验收报告义务。',
      ].join('\n\n'),
    }
    ctx.effect(() => ctx.systemPrompt.section(section), 'lead-arena prompt section')
  }

  // --- tools ----------------------------------------------------------------
  const tools = [
    textTool(
      'arena_init',
      'Initialize a Lead-competition arena in the current workspace. Creates .arena/state.json and a scoreboard, records the teams, planned rounds, reward/punishment policy, and the judge protocol (gain threshold, A/A calibration, total-direction gate). Call once before arena_round_open; pass force to reset an existing arena.',
      {
        type: 'object',
        additionalProperties: false,
        properties: {
          objective: { type: 'string', description: 'Mission objective of the arena, for example the leaderboard goal.' },
          teams: {
            type: 'array',
            description: 'Competing teams. Default: team1 and team2 with work/team1 and work/team2.',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                name: { type: 'string', description: 'Unique team name.' },
                dir: { type: 'string', description: 'Workspace-relative write area of the team.' },
              },
              required: ['name'],
            },
          },
          rounds: { type: 'integer', description: 'Planned number of competition rounds (soft cap; extra rounds may be opened later). Default 10.' },
          rules: { type: 'string', description: 'Project-specific hard rules and acceptance gates, copied into every round brief.' },
          baseline: baselineSchema(),
          policy: {
            type: 'object',
            additionalProperties: false,
            description: 'Reward/punishment policy. Default: win +2, loss -2, tie -1, consecutive-loss extra -2, violation -5, streak limit 2.',
            properties: {
              win: { type: 'number', description: 'Points for the round winner.' },
              loss: { type: 'number', description: 'Points for each losing team.' },
              tie: { type: 'number', description: 'Points for each team on a tie (both below the effective-gain threshold).' },
              streak_loss_extra: { type: 'number', description: 'Extra points added once a team reaches the consecutive-loss limit.' },
              violation: { type: 'number', description: 'Points for a correctness/compliance violation; that team loses the round.' },
              streak_limit: { type: 'integer', description: 'Number of consecutive losses that triggers the extra penalty and a full-rewrite obligation.' },
            },
          },
          judge: {
            type: 'object',
            additionalProperties: false,
            description: 'Judge protocol. Default: metric S, higher is better, min gain 1%, no A/A calibration, correctness and compliance gates on, 3 paired rounds median.',
            properties: {
              metric: { type: 'string', description: 'Primary metric name shown in reports (default S).' },
              direction: { type: 'string', enum: ['higher', 'lower'], description: 'Whether a higher primary metric is better.' },
              min_gain_pct: { type: 'number', description: 'Minimum effective gain in percent for a valid win (default 1).' },
              aa_sigma_pct: { type: 'number', description: 'A/A noise sigma in percent. When > 0, the threshold becomes max(min_gain_pct, 3*sigma, 5). Use for high-noise measurements.' },
              require_total: { type: 'boolean', description: 'Require the secondary total metric to move in the same favourable direction as the primary metric.' },
              reject_state_changes: { type: 'boolean', description: 'Reject state-type changes (warmup/GC/environment) from winning; only structural changes transfer.' },
              gate_correctness: { type: 'boolean', description: 'Treat a correctness-gate failure as a round violation.' },
              gate_compliance: { type: 'boolean', description: 'Treat a compliance-gate failure as a round violation.' },
              pair_rounds: { type: 'integer', description: 'Informational: number of paired measurement rounds the Lead uses.' },
            },
          },
          force: { type: 'boolean', description: 'Reset an existing arena in this workspace.' },
        },
        required: ['objective'],
      },
      async (args, exec) => serialize(async () => {
        const paths = await resolveArena(exec, ctx)
        const existing = await readState(paths)
        if (existing !== null && args.force !== true) {
          throw new Error(`arena already initialized at ${paths.dir}; pass force:true to reset it`)
        }
        const objective = stringArg(args.objective, 'objective', { required: true })
        const teamsInput = args.teams === undefined ? DEFAULT_TEAMS : args.teams
        if (!Array.isArray(teamsInput) || teamsInput.length < 2) throw new Error('teams must be an array with at least two teams')
        const seen = new Set()
        const teams = teamsInput.map((entry, index) => {
          if (!isObject(entry)) throw new Error(`teams[${index}] must be an object`)
          const teamName = stringArg(entry.name, `teams[${index}].name`, { required: true })
          if (seen.has(teamName)) throw new Error(`duplicate team name "${teamName}"`)
          seen.add(teamName)
          const dir = entry.dir === undefined ? `work/${teamName}` : stringArg(entry.dir, `teams[${index}].dir`, { required: true })
          return {
            name: teamName,
            dir,
            score: 0,
            wins: 0,
            losses: 0,
            ties: 0,
            streak: 0,
            lastVerdict: null,
            obligations: { firstMove: false, audit: false, rewrite: false, acceptanceReport: false },
          }
        })
        const roundsPlanned = integerArg(args.rounds, 'rounds', 10, 1)
        const policy = validatePolicy(mergeDefaults(DEFAULT_POLICY, args.policy, 'policy'))
        const judge = validateJudge(mergeDefaults(DEFAULT_JUDGE, args.judge, 'judge'))
        const baseline = args.baseline === undefined ? null : readBaseline(args.baseline, 'baseline')
        const rules = args.rules === undefined ? '' : stringArg(args.rules, 'rules', { required: true })
        const state = {
          schemaVersion: STATE_VERSION,
          objective,
          rules,
          createdAt: nowIso(),
          updatedAt: nowIso(),
          roundsPlanned,
          status: 'ready',
          currentRound: null,
          teams,
          policy,
          judge,
          baseline,
          rounds: [],
          champion: null,
        }
        await writeJson(paths.state, state)
        await writeText(paths.scoreboard, renderScoreboard(state))
        const lines = []
        lines.push(`# 竞技场已建立：${objective}`, '')
        lines.push(`- 状态目录：${paths.dir}`)
        lines.push(`- 队伍：${teams.map((team) => `${team.name} (${team.dir})`).join('  |  ')}`)
        lines.push(`- 计划轮次：${roundsPlanned}（软上限，可加赛）`)
        lines.push(`- 奖惩：胜 +${policy.win} / 负 ${policy.loss} / 平 ${policy.tie} / 连负满 ${policy.streak_limit} 额外 ${policy.streak_loss_extra} / 违规 ${policy.violation}`)
        lines.push(`- 判分：${judge.metric}（${judge.direction === 'higher' ? '越高越好' : '越低越好'}），有效增益门槛 ${fmtPct(requiredGain(state))}${judge.aa_sigma_pct > 0 ? '（A/A 校准）' : ''}，正确性门 ${judge.gate_correctness ? '开' : '关'}，合规门 ${judge.gate_compliance ? '开' : '关'}`)
        lines.push(`- 起点：${baseline === null ? '未设置（arena_round_open 时需要提供 baseline）' : baseline.label}`)
        lines.push('')
        lines.push('下一步：调用 arena_round_open 开启 Round 1。')
        return ok(lines.join('\n'), { state: paths.state, scoreboard: paths.scoreboard, teams: teams.map((team) => team.name) })
      }),
    ),

    textTool(
      'arena_round_open',
      'Open a competition round: snapshot the shared starting baseline, render one double-blind brief per team (roles, hard gates, submission format, isolation rules, current obligations), write the brief files, and advance the loop to the submission phase. The Lead sends each brief only to that team and then records measured candidates with arena_record.',
      {
        type: 'object',
        additionalProperties: false,
        properties: {
          round: { type: 'integer', description: 'Round number; defaults to the next round.' },
          objective: { type: 'string', description: 'Round-specific objective; defaults to the arena objective plus the round number.' },
          baseline: baselineSchema(),
          directives: { type: 'string', description: 'Direction the Lead or the previous winner (first-move right) carries into this round.' },
          time_box_min: { type: 'integer', description: 'Time box in minutes. Default 60.' },
        },
      },
      async (args, exec) => serialize(async () => {
        const paths = await resolveArena(exec, ctx)
        const state = await readState(paths)
        if (state === null) throw new Error('arena 未初始化：请先调用 arena_init')
        if (state.status === 'finalized') throw new Error('arena 已终局；如需继续请用 arena_init force:true 重建')
        const unsettled = openRound(state)
        if (unsettled !== undefined) throw new Error(`Round ${unsettled.round} 尚未判决（status=${unsettled.status}）；先调用 arena_judge`)
        const roundNo = integerArg(args.round, 'round', (state.currentRound ?? 0) + 1, 1)
        if (findRound(state, roundNo) !== undefined) throw new Error(`Round ${roundNo} 已存在`)
        const baseline = args.baseline === undefined ? state.baseline : readBaseline(args.baseline, 'baseline')
        if (baseline === null || baseline === undefined) throw new Error('缺少 baseline：请提供起点标签与同判分协议实测分数，或先由上一轮判决产生共同起点')
        if (!Number.isFinite(baseline.score)) throw new Error('baseline.score 缺失：round_open 需要起点的同协议实测分数作为增益基准')
        const round = {
          round: roundNo,
          status: 'briefed',
          openedAt: nowIso(),
          objective: args.objective === undefined ? `${state.objective} · Round ${roundNo}` : stringArg(args.objective, 'objective', { required: true }),
          baseline: { ...baseline },
          directives: args.directives === undefined ? '' : stringArg(args.directives, 'directives', { required: true }),
          timeBoxMin: integerArg(args.time_box_min, 'time_box_min', 60, 5),
          submissions: {},
          verdict: null,
          judgedAt: null,
        }
        state.rounds.push(round)
        state.currentRound = roundNo
        state.status = 'briefed'
        state.baseline = { ...baseline }
        const roundDir = path.join(paths.dir, 'rounds', `round-${pad2(roundNo)}`)
        const briefs = []
        for (const team of state.teams) {
          const text = renderBrief(state, round, team)
          const file = path.join(roundDir, `brief-${team.name}.md`)
          await writeText(file, text)
          briefs.push({ team: team.name, file, text })
        }
        await saveArena(paths, state)
        const lines = []
        lines.push(`# Round ${roundNo} 已开启`, '')
        lines.push(`- 目标：${round.objective}`)
        lines.push(`- 起点：${round.baseline.label}${round.baseline.path === undefined ? '' : ` (${round.baseline.path})`}  |  ${state.judge.metric} = ${fmtNum(round.baseline.score)}`)
        lines.push(`- 时间盒：${round.timeBoxMin} 分钟  |  简报目录：${roundDir}`)
        if (round.directives) lines.push(`- 本轮方向：${round.directives}`)
        lines.push('')
        lines.push('## Lead 派发清单', '')
        lines.push('1. 用 send_message 只把各自简报发给该队 leader（不要群发对方简报，不要转发工作区路径以外情报给未授权方）。')
        lines.push('2. 在 BRIEF 式共享规则中声明只读区、提交额度由人类掌握、判分口径唯一。')
        lines.push('3. 队伍候选产生后，先跑正确性/合规门与统一 judge 配对测量，再用 arena_record 逐队录制。')
        lines.push('4. 全部录制完成后调用 arena_judge 判决并结算奖惩。')
        lines.push('')
        for (const brief of briefs) {
          lines.push(`## 简报原文 · ${brief.team}`, '')
          lines.push(`> 文件：${brief.file}`, '')
          lines.push(brief.text.trim(), '')
        }
        return ok(lines.join('\n'), { round: roundNo, briefs: briefs.map((brief) => ({ team: brief.team, file: brief.file })) })
      }),
    ),

    textTool(
      'arena_record',
      'Record one team submission for the open round: candidate identity, primary score and optional total measured by the Lead under the unified paired protocol, plus hard-gate results. Call once per team before arena_judge.',
      {
        type: 'object',
        additionalProperties: false,
        properties: {
          round: { type: 'integer', description: 'Round number; defaults to the open round.' },
          team: { type: 'string', description: 'Team name.' },
          candidate: { type: 'string', description: 'Candidate label (hash, version, or short name).' },
          path: { type: 'string', description: 'Optional workspace-relative path of the candidate.' },
          hash: { type: 'string', description: 'Optional content hash of the candidate.' },
          score: { type: 'number', description: 'Measured primary metric under the judge protocol.' },
          total: { type: 'number', description: 'Optional measured secondary metric (for example total milliseconds).' },
          gates: {
            type: 'object',
            additionalProperties: false,
            description: 'Hard-gate results measured by the Lead, not self-reported by the team.',
            properties: {
              correctness: { type: 'boolean', description: 'Correctness gate result.' },
              compliance: { type: 'boolean', description: 'Compliance gate result.' },
              evidence: { type: 'string', description: 'Optional evidence path or summary.' },
            },
            required: ['correctness', 'compliance'],
          },
          change_type: { type: 'string', enum: ['structural', 'state', 'mixed'], description: 'Change class: structural (fewer instructions/allocations, transferable), state (warmup/GC/environment, not transferable), or mixed.' },
          notes: { type: 'string', description: 'Optional Lead notes.' },
        },
        required: ['team', 'candidate', 'score', 'gates'],
      },
      async (args, exec) => serialize(async () => {
        const paths = await resolveArena(exec, ctx)
        const state = await readState(paths)
        if (state === null) throw new Error('arena 未初始化：请先调用 arena_init')
        const round = args.round === undefined ? openRound(state) : findRound(state, args.round)
        if (round === undefined || round === null) throw new Error('没有可录制的轮次：先调用 arena_round_open')
        if (round.status === 'judged') throw new Error(`Round ${round.round} 已判决；不能再录制提交`)
        const team = teamState(state, stringArg(args.team, 'team', { required: true }))
        const submission = {
          team: team.name,
          candidate: stringArg(args.candidate, 'candidate', { required: true }),
          score: numberArg(args.score, 'score', { required: true }),
          gates: readGates(args.gates),
          recordedAt: nowIso(),
        }
        if (args.path !== undefined) submission.path = stringArg(args.path, 'path', { required: true })
        if (args.hash !== undefined) submission.hash = stringArg(args.hash, 'hash', { required: true })
        if (args.total !== undefined) submission.total = numberArg(args.total, 'total', { required: true })
        if (args.change_type !== undefined) submission.changeType = enumArg(args.change_type, 'change_type', ['structural', 'state', 'mixed'])
        if (args.notes !== undefined) submission.notes = stringArg(args.notes, 'notes', { required: true })
        submission.gainPct = gainAgainst(round.baseline.score, submission.score, state.judge.direction)
        round.submissions[team.name] = submission
        round.status = 'collecting'
        await saveArena(paths, state)
        const lines = []
        lines.push(`# Round ${round.round} 提交已录制：${team.name}`, '')
        lines.push(`- 候选：${submission.candidate}${submission.hash === undefined ? '' : ` (${submission.hash})`}`)
        lines.push(`- ${state.judge.metric}：${fmtNum(submission.score)}  |  相对起点：${submission.gainPct === null ? '-' : fmtPct(submission.gainPct)}`)
        lines.push(`- 正确性：${submission.gates.correctness ? 'PASS' : 'FAIL'}  |  合规：${submission.gates.compliance ? 'PASS' : 'FAIL'}`)
        if (submission.changeType) lines.push(`- 改动类型：${submission.changeType}`)
        if (submission.notes) lines.push(`- 备注：${submission.notes}`)
        lines.push('')
        lines.push('## 本轮提交状态', '')
        lines.push(`| 队伍 | 候选 | 正确性 | 合规 | ${state.judge.metric} | 相对起点 |`, '| --- | --- | --- | --- | ---: | ---: |')
        for (const entry of state.teams) {
          const existing = round.submissions[entry.name]
          lines.push(existing === undefined ? `| ${entry.name} | (未提交) | - | - | - | - |` : renderSubmissionRow(state, existing))
        }
        lines.push('')
        const missing = state.teams.filter((entry) => round.submissions[entry.name] === undefined).map((entry) => entry.name)
        lines.push(missing.length === 0 ? '全部队伍已提交：调用 arena_judge 判决。' : `等待提交：${missing.join(', ')}`)
        return ok(lines.join('\n'), { round: round.round, recorded: team.name })
      }),
    ),

    textTool(
      'arena_judge',
      'Judge the open round. Applies the correctness/compliance hard gates, the effective-gain threshold (including A/A calibration and total-direction gate), the reward/punishment policy, consecutive-loss and violation rules, clears or assigns next-round obligations (first-move right, independent audit, full rewrite), selects the shared baseline for the next round, appends the verdict to .arena/scoreboard.md, and returns the loop directive. Use override only for an explicit human/Lead decision.',
      {
        type: 'object',
        additionalProperties: false,
        properties: {
          round: { type: 'integer', description: 'Round number; defaults to the open round.' },
          override: overrideSchema(),
          note: { type: 'string', description: 'Optional verdict note recorded in the scoreboard.' },
        },
      },
      async (args, exec) => serialize(async () => {
        const paths = await resolveArena(exec, ctx)
        const state = await readState(paths)
        if (state === null) throw new Error('arena 未初始化：请先调用 arena_init')
        const round = args.round === undefined ? openRound(state) : findRound(state, args.round)
        if (round === undefined || round === null) throw new Error('没有可判决的轮次：先调用 arena_round_open')
        if (round.status === 'judged') throw new Error(`Round ${round.round} 已判决`)
        const judge = state.judge
        const policy = state.policy
        const required = requiredGain(state)
        const teamNames = state.teams.map((team) => team.name)
        const submissions = round.submissions
        const present = teamNames.map((teamName) => submissions[teamName]).filter((entry) => entry !== undefined)
        if (present.length === 0) throw new Error('本轮没有任何提交：先用 arena_record 录制候选')
        const missing = teamNames.filter((teamName) => submissions[teamName] === undefined)
        const notes = []
        const override = args.override
        let overrideKind = null
        let overrideTeam = null
        if (override !== undefined && override !== null) {
          overrideKind = enumArg(override.kind, 'override.kind', ['win', 'tie', 'violation'])
          if (override.note !== undefined) notes.push(`判决覆写：${stringArg(override.note, 'override.note', { required: true })}`)
          if (overrideKind === 'win' || overrideKind === 'violation') {
            overrideTeam = stringArg(override.team, 'override.team', { required: true })
            if (submissions[overrideTeam] === undefined) throw new Error(`override 指定队伍 ${overrideTeam} 本轮没有提交`)
          }
        }
        for (const submission of present) {
          submission.gainPct = gainAgainst(round.baseline.score, submission.score, judge.direction)
          submission.totalSameDirection = totalSameDirection(judge, round.baseline, submission)
          submission.gatePass = gatePass(judge, submission)
          submission.stateOnly = judge.reject_state_changes && submission.changeType === 'state'
        }
        if (overrideKind === 'violation') submissions[overrideTeam].gatePass = false
        const violating = present.filter((submission) => !submission.gatePass)
        const contenders = present.filter((submission) => submission.gatePass)
        const qualifies = (submission) => !submission.stateOnly
          && Number.isFinite(submission.gainPct)
          && submission.gainPct >= required
          && submission.totalSameDirection
        let winner = null
        let kind = 'tie'
        if (overrideKind === 'win') {
          winner = overrideTeam
          kind = 'win'
        } else if (overrideKind === 'tie') {
          winner = null
          kind = 'tie'
        } else {
          const qualified = contenders.filter(qualifies).sort((a, b) => b.gainPct - a.gainPct)
          const walkover = (violating.length > 0 || missing.length > 0) && contenders.length === 1
          if (qualified.length > 0) winner = qualified[0].team
          else if (walkover) winner = contenders[0].team
          kind = violating.length > 0 ? 'violation' : winner === null ? 'tie' : 'win'
          if (winner !== null && qualified.length === 0) notes.push(`${winner} 因对手违规/未提交而自动胜出（walkover）。`)
        }
        if (winner !== null && !missing.includes(winner)) {
          notes.push(`胜方 ${winner} 获得下一轮先手权。`)
        }
        for (const teamName of missing) notes.push(`${teamName} 本轮未提交，按负处理。`)
        for (const submission of violating) notes.push(`${submission.team} 触发正确性/合规门，按违规处理（${policy.violation} 分）。`)
        const points = {}
        for (const team of state.teams) {
          const submission = submissions[team.name]
          const isViolation = submission !== undefined && !submission.gatePass
          const isWinner = winner === team.name
          const isTie = kind === 'tie' && !isViolation && !missing.includes(team.name)
          let delta
          if (isViolation) delta = policy.violation
          else if (isWinner) delta = policy.win
          else if (isTie) delta = policy.tie
          else delta = policy.loss
          if (isWinner || isTie) {
            team.streak = 0
          } else {
            team.streak = (team.streak ?? 0) + 1
            if (team.streak >= policy.streak_limit) {
              delta += policy.streak_loss_extra
              notes.push(`${team.name} 连续 ${team.streak} 轮负：额外 ${policy.streak_loss_extra} 分，下一轮必须完整重写。`)
            }
          }
          team.score = round2((team.score ?? 0) + delta)
          points[team.name] = delta
          if (isWinner) team.wins += 1
          else if (isTie) team.ties += 1
          else team.losses += 1
          team.obligations = {
            firstMove: isWinner,
            audit: !isWinner && !isTie && winner !== null,
            rewrite: !isWinner && !isTie && team.streak >= policy.streak_limit,
            acceptanceReport: false,
          }
          team.lastVerdict = { round: round.round, kind, winner, points: delta }
        }
        let nextBaseline = round.baseline === null ? null : { ...round.baseline }
        let adopted = null
        if (winner !== null) {
          adopted = candidateBaseline(submissions[winner], round.round, winner)
        } else {
          const positive = contenders
            .filter((submission) => Number.isFinite(submission.gainPct) && submission.gainPct > 0)
            .sort((a, b) => b.gainPct - a.gainPct)
          if (positive.length > 0) {
            adopted = candidateBaseline(positive[0], round.round, positive[0].team)
            notes.push(`未产生达标胜方：按「平局采纳最佳候选」规则，将 ${positive[0].team} 的候选设为下一轮共同起点。`)
          }
        }
        if (adopted !== null) nextBaseline = adopted
        if (args.note !== undefined) notes.push(stringArg(args.note, 'note', { required: true }))
        round.verdict = {
          kind,
          winner,
          requiredGainPct: required,
          gains: Object.fromEntries(present.map((submission) => [submission.team, submission.gainPct])),
          points,
          notes,
          override: overrideKind === null ? null : { kind: overrideKind, team: overrideTeam },
        }
        round.status = 'judged'
        round.judgedAt = nowIso()
        state.status = 'judged'
        state.baseline = nextBaseline
        const verdictPath = path.join(paths.dir, 'verdicts', `round-${pad2(round.round)}.json`)
        await writeJson(verdictPath, { round: round.round, verdict: round.verdict, teams: state.teams.map((team) => ({ name: team.name, score: team.score, streak: team.streak })), nextBaseline })
        await saveArena(paths, state)
        const lines = []
        lines.push(`# Round ${round.round} 判决`, '')
        lines.push('| 队伍 | 候选 | 正确性 | 合规 | ' + judge.metric + ' | 相对起点 | 本轮积分 |', '| --- | --- | --- | --- | ---: | ---: | ---: |')
        for (const submission of present) {
          lines.push(`| ${submission.team} | ${submission.candidate} | ${submission.gates.correctness ? 'PASS' : 'FAIL'} | ${submission.gates.compliance ? 'PASS' : 'FAIL'} | ${fmtNum(submission.score)} | ${submission.gainPct === null ? '-' : fmtPct(submission.gainPct)} | ${fmtSigned(points[submission.team])} |`)
        }
        for (const teamName of missing) {
          lines.push(`| ${teamName} | (未提交) | - | - | - | - | ${fmtSigned(points[teamName])} |`)
        }
        lines.push('')
        lines.push(`**判决：${kind === 'violation' ? '违规轮' : kind === 'tie' ? '平局' : '胜出'}**  |  胜方：${winner === null ? '无' : winner}  |  有效增益门槛：${fmtPct(required)}`)
        if (notes.length > 0) {
          lines.push('')
          for (const note of notes) lines.push(`- ${note}`)
        }
        lines.push('')
        lines.push('## 累计积分', '')
        lines.push('| 队伍 | 本轮 | 累计 | 胜 | 负 | 平 | 连负 |', '| --- | ---: | ---: | ---: | ---: | ---: | ---: |')
        for (const team of [...state.teams].sort((a, b) => b.score - a.score)) {
          lines.push(`| ${team.name} | ${fmtSigned(points[team.name])} | ${fmtSigned(team.score)} | ${team.wins} | ${team.losses} | ${team.ties} | ${team.streak} |`)
        }
        lines.push('')
        lines.push('## 下一轮共同起点', '')
        lines.push(nextBaseline === null ? '- 无：需要 Lead 重新提供 baseline。' : `- ${nextBaseline.label}${nextBaseline.path === undefined ? '' : ` (${nextBaseline.path})`}  |  ${judge.metric} = ${fmtNum(nextBaseline.score)}${nextBaseline.sourceTeam === undefined ? '' : `  |  来源：${nextBaseline.sourceTeam} @ Round ${nextBaseline.sourceRound}`}`)
        lines.push('')
        lines.push('## 各队义务', '')
        for (const team of state.teams) {
          const items = obligationsText(team)
          lines.push(`- ${team.name}：${items.join(' ')}`)
        }
        lines.push('')
        lines.push('## 循环指令', '')
        if (round.round >= state.roundsPlanned) {
          lines.push(`- 已达到计划轮次（${state.roundsPlanned}）：调用 arena_finalize 终局，或继续 arena_round_open 加赛竞轮。`)
        } else {
          lines.push(`- 调用 arena_round_open 开启 Round ${round.round + 1}（默认从上面的共同起点出发）。`)
        }
        return ok(lines.join('\n'), { round: round.round, verdict: round.verdict, nextBaseline, verdictPath })
      }),
    ),

    textTool(
      'arena_status',
      'Read the arena: cumulative scores, standings, current round and submission status, last verdict, each team obligations, and the recommended next action in the round loop. Use it after any judgment or when resuming a competition.',
      {
        type: 'object',
        additionalProperties: false,
        properties: {},
      },
      async (_args, exec) => {
        const paths = await resolveArena(exec, ctx)
        const state = await readState(paths)
        if (state === null) throw new Error('arena 未初始化：请先调用 arena_init')
        const lines = [renderScoreboard(state), '', '## 下一行动', '', `- ${nextAction(state)}`, '', `状态文件：${paths.state}`]
        return ok(lines.join('\n'), { status: state.status, currentRound: state.currentRound, scores: Object.fromEntries(state.teams.map((team) => [team.name, team.score])) })
      },
    ),

    textTool(
      'arena_finalize',
      'Finalize the arena: declare the champion (highest cumulative score, or an explicitly named team), grant the final delivery architecture decision right, require the other teams to submit independent acceptance reports, write .arena/FINAL.md, and freeze the competition.',
      {
        type: 'object',
        additionalProperties: false,
        properties: {
          champion: { type: 'string', description: 'Team name to declare champion; required when the top score is tied.' },
          notes: { type: 'string', description: 'Optional final notes recorded in the result.' },
        },
      },
      async (args, exec) => serialize(async () => {
        const paths = await resolveArena(exec, ctx)
        const state = await readState(paths)
        if (state === null) throw new Error('arena 未初始化：请先调用 arena_init')
        if (state.status === 'finalized') throw new Error('arena 已终局')
        let championName = args.champion === undefined ? undefined : stringArg(args.champion, 'champion', { required: true })
        if (championName === undefined) {
          const sorted = [...state.teams].sort((a, b) => b.score - a.score)
          if (sorted.length > 1 && sorted[0].score === sorted[1].score) {
            throw new Error(`积分并列第一（${sorted[0].name} 与 ${sorted[1].name} 同为 ${fmtSigned(sorted[0].score)}）；请用 champion 参数明确冠军`)
          }
          championName = sorted[0].name
        }
        const champion = teamState(state, championName)
        const notes = args.notes === undefined ? '' : stringArg(args.notes, 'notes', { required: true })
        state.champion = { team: champion.name, score: champion.score, at: nowIso(), notes }
        state.status = 'finalized'
        for (const team of state.teams) {
          team.obligations = {
            firstMove: false,
            audit: false,
            rewrite: false,
            acceptanceReport: team.name !== champion.name,
          }
        }
        await saveArena(paths, state)
        const finalPath = path.join(paths.dir, 'FINAL.md')
        const finalLines = []
        finalLines.push('# 终局裁定', '')
        finalLines.push(`- 目标：${state.objective}`)
        finalLines.push(`- 冠军：**${champion.name}**（累计 ${fmtSigned(champion.score)}）`)
        finalLines.push('- 权利：最终交付架构决定权。')
        finalLines.push(`- 验收义务：${state.teams.filter((team) => team.name !== champion.name).map((team) => team.name).join(', ')} 必须提交独立验收报告。`)
        finalLines.push(`- 判分口径：${state.judge.metric}（${state.judge.direction === 'higher' ? '越高越好' : '越低越好'}），门槛 ${fmtPct(requiredGain(state))}；计划轮次 ${state.roundsPlanned}，实际 ${state.rounds.length} 轮。`)
        if (notes) finalLines.push(`- 备注：${notes}`)
        finalLines.push('')
        finalLines.push('## 交付清单', '')
        finalLines.push('- 最终实现与对应内容指纹（胜方候选或整合体）。')
        finalLines.push('- 正确性证据：公开测试、差分对拍、风险矩阵、合规扫描。')
        finalLines.push('- 报告与归档、回退基线、冻结/回滚策略。')
        finalLines.push('- 对外提交由人类执行，AI 不接触外部凭据。')
        await writeText(finalPath, finalLines.join('\n'))
        const lines = []
        lines.push(`# 竞技场终局：${state.objective}`, '')
        lines.push(`- 冠军：**${champion.name}**（累计 ${fmtSigned(champion.score)}）→ 获得最终交付架构决定权。`)
        lines.push(`- 验收报告义务：${state.teams.filter((team) => team.name !== champion.name).map((team) => team.name).join(', ')}。`)
        lines.push(`- 终局文件：${finalPath}`)
        lines.push(`- 实际轮次：${state.rounds.length}（计划 ${state.roundsPlanned}）。`)
        lines.push('')
        lines.push('冻结策略：外部提交与版本冻结由人类执行；两次低于基线即回滚；状态型改动不再提交。')
        return ok(lines.join('\n'), { champion: champion.name, finalPath })
      }),
    ),
  ]

  for (const tool of tools) {
    ctx.effect(() => ctx.tools.register(tool), `lead-arena tool ${tool.name}`)
  }
}

function resolveSectionOrder(ctx) {
  try {
    const base = ctx.systemPrompt.getSectionOrder('TEAM_POLICY')
    if (Number.isFinite(base)) return base + 50
  } catch {
    // fall through to a stable literal order
  }
  return 650
}

export { apply, inject, name }
