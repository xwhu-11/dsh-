# Lead 竞争轮竞技场（lead-arena）

把「Lead 总控 + 双盲团队竞争」的多智能体协作架构、R6 起升级的奖惩规则、以及 R1–R10 打磨出的判分/轮次循环纪律，提炼成一个可直接使用的 DeepSeek Harness 插件。

- 包名：`@local/dsh-lead-arena`（版本 1.0.0，Host-only bundle）
- 插件行 id：`lead-arena`
- 状态目录：`<工作区>/.arena/`
- 已安装到 `desktop` profile；安装后 6 个 `arena_*` 工具对本 profile 的会话可用，同时在系统提示中注入精简协议。

方法论文档见 [METHODOLOGY.md](docs/METHODOLOGY.md)，其中给出与本工作区原始赛制（[judge/scoreboard.md](../../judge/scoreboard.md)、[shared/BRIEF.md](../../shared/BRIEF.md)、[report/PHASE_REPORT.md](../../report/PHASE_REPORT.md)）的逐项对应。

## 1. 它解决什么问题

原项目里，Lead 智能体靠「BRIEF 广播 + 人工维护记分板 + 每轮口头宣布奖惩」组织两个双盲队伍竞争。这套协作很有效，但状态散落在 Markdown 与 Lead 的记忆里：

- 谁先手、谁该写审计报告、谁连续两轮负必须重写——容易漏；
- 积分、连负、违规扣分靠手算，无法追溯；
- 每轮简报（起点、门槛、隔离规则、提交格式）要重复手写；
- 判分口径（≥1% 有效增益、A/A 校准、S 与 total 同向、结构型 vs 状态型）靠 Lead 自觉执行。

本插件把这些机制固化为**状态机 + 规则引擎 + 简报生成器**：Lead 只需要做它真正该做的事（派发、测量、决策、人类对接），协议记账与仲裁交给工具。

## 2. 六个工具

| 工具 | 时机 | 作用 |
| --- | --- | --- |
| `arena_init` | 开始 | 建立竞技场：目标、队伍与写入区、计划轮次、奖惩策略、判分口径、初始起点。 |
| `arena_round_open` | 每轮开始 | 快照共同起点，生成每队**双盲简报**（三层角色分工、硬规则与验收门、提交格式、隔离规则、当前义务），写盘并返回可直发的简报原文。 |
| `arena_record` | 收集提交 | 由 Lead 录制每队候选：候选标识/哈希、统一判分协议实测分数、可选 total、正确性/合规门结果、改动类型（structural/state/mixed）。 |
| `arena_judge` | 判决 | 应用门槛与规则：正确性/合规违规、有效增益门槛（含 A/A 校准与 total 同向门）、连负额外扣分、平局、先手权、独立审计、完整重写义务；选出下一轮共同起点，写记分板与判决 JSON。 |
| `arena_status` | 随时/恢复 | 读出积分榜、当前轮与提交状态、上轮判决、各队义务、**下一步循环指令**。 |
| `arena_finalize` | 结束 | 宣告冠军（最高累计分，或显式指定）、最终交付架构决定权、其余队伍的独立验收报告义务，写 `.arena/FINAL.md` 并冻结。 |

工具返回均为 Markdown（Lead/用户可读），可选 `details` 为紧凑 JSON（供程序化消费）。

## 3. 标准使用流程

```
arena_init                        # 目标 + 队伍 + 起点 baseline（含同协议分数）
arena_round_open                  # 生成每队简报 → 用 send_message 分别发送
  （两队在各自 work/teamN 内独立工作，互不通信）
arena_record  × 队伍数            # Lead 先跑正确性/合规门 + 同 session 配对判分，再逐队录制
arena_judge                       # 结算积分、连负、违规、义务、下一轮起点
arena_status                      # 查看下一步：round_open 下一轮 / finalize
arena_round_open …                # 循环
arena_finalize                    # 冠军 + 决定权 + 验收报告义务
```

关键约束（插件只记账，不替代 Lead）：

- 插件**不创建智能体**、**不运行 judge 脚本**、**不执行对外提交**；测量与派发由 Lead 用自身工具完成，外部上传始终由人类执行。
- 队伍之间双盲：简报分别发送，胜方代码与跨队信息只由 Lead 单点转发。
- 判分数字必须来自 Lead 的统一协议实测（同 session 配对、多轮中位），队伍自报数字不作为判分依据。

## 4. 默认奖惩与判分（可在 arena_init 覆盖）

奖惩（R6 起最终版，来源 `judge/scoreboard.md`「竞争规则升级」）：

| 规则 | 默认值 |
| --- | --- |
| 每轮胜方 | **+2**，并获得下一轮先手权（可指定方向） |
| 每轮负方 | **−2**，下一轮必须从胜方代码出发并提交独立审计报告 |
| 连续两轮负 | 额外 **−2**，下一轮必须完整重写（不得增量修改） |
| 平局（双方有效增益均低于门槛） | 双方各 **−1** |
| 正确性/合规违规 | 单轮判负并 **−5**（该轮成绩作废；连负额外分仍叠加） |
| 终局冠军 | 最高累计分获得最终交付架构决定权；其余队伍写独立验收报告 |

判分（默认沿用项目「≥1% 有效增益」门槛；开启 A/A 校准后即 R10 修正版）：

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `metric` / `direction` | `S` / `higher` | 主指标与方向（也支持越低越好）。 |
| `min_gain_pct` | `1` | 相对起点有效增益门槛（%）。 |
| `aa_sigma_pct` | `0` | >0 时门槛变为 `max(min_gain_pct, 3σ_AA, 5%)`，对应 R10 反思结论。 |
| `require_total` | `false` | 开启后要求主指标与 total 同向变动。 |
| `reject_state_changes` | `false` | 开启后 `change_type=state` 的候选不得胜出（只采纳可迁移的结构型改动）。 |
| `gate_correctness` / `gate_compliance` | `true` | 任一失败 = 本轮违规。 |
| `pair_rounds` | `3` | 仅记录到简报与记分板，提示 Lead 的配对轮数。 |

一个可复用的「最终校准模式」建场示例：

```json
{
  "min_gain_pct": 1,
  "aa_sigma_pct": 1.7,
  "require_total": true,
  "reject_state_changes": true
}
```

## 5. 产物与状态

```
<workspace>/.arena/
├── state.json                 # 全量状态（队伍、积分、轮次、判决、义务、冠军）
├── scoreboard.md              # 人类可读记分板（自动重生成）
├── rounds/round-01/brief-<team>.md
├── verdicts/round-01.json     # 单轮判决快照
└── FINAL.md                   # 终局裁定（arena_finalize 后）
```

`state.json` 带 `schemaVersion`；插件升级可在未来迁移。删除 `.arena/` 即重置（或 `arena_init force:true`）。

## 6. 安装 / 更新

已在当前 `desktop` profile 安装。若修改了插件源码：

- 仅改文档/本地化资源：通常无需重启；
- 改 `index.js`：`plugin_manager install_bundle` 重新安装后，按结果提示重启 Harness（替换已安装包需要重新加载 JS 模块代际）。

本地包目录：`plugins/lead-arena/`（`package.json` + `cordis.patch.yml` + `index.js` + `locale/*.json` + `icon.svg`）。

## 7. 验证记录

- `node --check index.js` 通过。
- 离线 smoke test（`node plugins/lead-arena/test/smoke.mjs`）：6 工具注册 + 协议段注册 + init/round_open/record/judge×5（胜、平、连负、违规）/status/finalize，**10 项断言全 PASS**。
- 实机验证：`application: applied` 后工具出现在当前会话，`arena_init → round_open → record ×2 → judge → finalize` 全链路跑通，`.arena/` 文件正确落盘；验证后已清理测试产物。
- 显示资源（标题/描述/图标）已按 locale 与 `./icon` 导出；浏览器端渲染结果未在本会话内目视核验。

## 8. 已知边界

- 一个工作区同时只维护一个竞技场（固定 `.arena/`）。
- 子代理/队友不会自动被插件驱动：Lead 需用 `send_message` 派发简报。
- 违规分与连负额外分按「规则逐项叠加」处理（−5 后再叠加连负额外，若已触发）。
- 未提供 Web UI 面板：当前为 Host 工具 + 系统提示协议；记分板以 `.arena/scoreboard.md` 与工具返回呈现。
