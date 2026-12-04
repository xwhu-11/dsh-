# 方法论：从 Lead-竞争轮到可复用插件

> 提取对象：本项目（CS1602 Mini NumPy 冲榜，队伍「嘉龙奶茶」）在 2026-12-03 使用的多智能体协作架构、R6 起升级的奖赏/惩罚规则、以及 R1–R10 打磨出的判分与轮次循环机制。
>
> 主要来源：`shared/BRIEF.md`（第 4、5 节）、`judge/scoreboard.md`（含「竞争规则升级（R6 起生效）」）、`report/PHASE_REPORT.md`（第 3 节）、`report/REPORT_FORMAL.md`（第 4 节）、`work/team1/REPORT_DRAFT.md`（4.1 节）、`work/team1/REFLECTION_R10.md`/`work/team2/REFLECTION_R10.md`。

## 1. 一句话概括

**Lead（总控/裁判）** 只保留三类权力——派发与共享信息、统一判分、对外（人类）接口；把执行拆给 **两支相互双盲、各自三层（leader / architect / executor）的团队**。每轮按固定循环推进：**简报 → 独立产出 → 统一测量与门禁 → 判决 → 奖惩结算 → 胜方代码成为下一轮共同起点 → 下一轮**，直到终局由累计分最高者获得最终交付决定权。

## 2. 三层协作架构

原项目结构（`shared/BRIEF.md` §4 草图 + `work/team1/REPORT_DRAFT.md` §4.1）：

```
                    Lead（总控 / 裁判 / 唯一人类接口）
                   /                                    \
    team1（leader-1 / architect-1 / executor-1）    team2（leader-2 / architect-2 / executor-2）
                   \                                    /
        每轮：Lead 用统一 judge 判分 → 胜方代码归档 shared/winner_rN → 下一轮两队从胜方出发
```

| 角色 | 职责 |
| --- | --- |
| **Lead** | 任务分解、时间盒与冻结令、唯一计分器判分、正确性门 + 合规扫描、胜方代码/公开情报单点转发、记分板维护、汇总后交人类做对外提交。 |
| **team leader** | 制定 `PLAN.md`/`STATUS.md`、调度 architect/executor、独立 profiling 与复核、验收（公开测试 + 合规 + 差分 + judge）、写 `SUBMISSION.md`。 |
| **architect** | 分项 profiling、原语地板对照、`DESIGN.md`、可运行原型（`proto/`）、风险矩阵。 |
| **executor** | 实现优化、同进程交错 A/B、公开测试与语义对拍、快照回滚链、变体包构建。 |
| **人类** | 环境与规则裁决、服务器提交（唯一对外接口，AI 不接触凭据）、最终决策。 |

隔离规则（硬规则，来自 BRIEF §4）：

- 两队互不读取对方 `work/teamN/**`、禁止直接 `send_message`；一切跨队信息由 Lead 转发。
- 写入边界：teamN 只写自己的目录；`shared/**`、`judge/**` 只读；角色各自只改职责范围内文件。
- 唯一事实来源：`shared/BRIEF.md`（本轮之后由 Lead 每轮下发更新）；汇报格式 `[roundN][teamN][role] 状态/数据/下一步`。

## 3. 轮次循环

原项目 10 轮实际执行（`report/PHASE_REPORT.md` §3.2，`judge/scoreboard.md`）：

1. **R0 基线测绘**：确认起点与瓶颈 → 决定优化权重。
2. **竞争轮（R1–R4）**：两队从同一最强起点出发独立产出候选；Lead 统一判分，胜方代码归档为下一轮起点。
3. **交付轮（R5）**：报告、提交包、测试与归档。
4. **超限竞争轮（R6/R7）**：允许推翻重来，鼓励架构级尝试；仍按同一门槛判分。
5. **硬指标冲刺（R8）→ 用户授权轮（R9）→ 冲榜轮（R10）**：说明循环是**可加赛**的，计划轮次是软上限，不是硬截止。
6. **终局**：R7 结束后两队不冲突的增量被整合为最终交付体；总冠军获得交付架构决定权。

插件抽象出的循环状态机：

```
ready ──arena_round_open──> briefed ──arena_record──> collecting
  ^                                                     │
  │                                              arena_judge
  │                                                     v
  └──── arena_round_open（下一轮，新共同起点） <──── judged ──arena_finalize──> finalized
```

每轮固定五段：

1. **简报**：目标、起点（代码 + 同协议分数）、验收门、提交格式、隔离规则、当前义务（先手/审计/重写）。
2. **独立产出**：两队双盲工作。
3. **统一测量与门禁**：Lead 在安静环境同 session 配对测量（多轮中位）+ 正确性门 + 合规扫描。
4. **判决与结算**：胜/负/平/违规 → 积分、连负、义务、下一轮起点。
5. **信息单点转发**：胜方代码成为两队下一轮共同起点；公开情报由 Lead 同步。

## 4. 判分机制（以及 R10 的最终修正）

### 4.1 硬门与软门

- **正确性门**：公开测试 + 差分对拍 + 模糊/风险矩阵 + 隐藏风险专项，全过才算有效候选。
- **合规门**：规则红线静态扫描（禁库/禁调用/并发等）；违规直接判负，即使性能更高。
- **性能门**：与同轮起点在同一 session 内**配对测量**（baseline 与候选交替、每项 1 预热 + 多轮计时取中位、多 seed 取 S 中位）；有效增益门槛 R1–R9 为 **≥1%**。
- **判定原则**：`正确性/合规 FAIL` 的候选不得胜出；都达标才比较性能；都未达门槛视为平局。

### 4.2 R10 之后的最终修正（插件 `aa_sigma_pct` / `require_total` / `reject_state_changes` 即此结论的参数化）

来自 `work/team1/REFLECTION_R10.md`、`work/team2/REFLECTION_R10.md` 与 `judge/scoreboard.md` R10 反思：

1. **本地小幅差异不是胜负证据**：本地 S 中位差 2–4% 可能只是噪声（R10 预热本地 +2.4%，服务器 −8.2%）。
2. **采纳阈值**：`max(3σ_AA, 5%)`（先做 A/A 校准，n≥9），且要求 **S 与 total 同向**。
3. **结构型改动可迁移，状态型不可迁移**：减少指令/分配数的改动（如 R9 的 12 pass → 1 pass）可跨环境保留；预热/GC/环境类改动一律不再提交。
4. **冻结/回滚**：连续两次低于基线即冻结回滚，不再合并未配对验证的变体。
5. **测量不确定性**：服务器单次测量 σ≈3–6%，小于 1σ 的榜差不应追逐。

## 5. 奖惩机制（两代规则）

### 5.1 第一代（R1–R5，BRIEF §5）

- 胜方 +1 分，代码复制为 `shared/winner_rN/`；下一轮两队都从胜方代码出发。
- 败方下一轮必须从胜方代码出发，并额外负责回归测试/鲁棒性验证。
- 连续两轮失败记 −1 分；正确性/合规出问题 = 本轮直接判负。

### 5.2 第二代（R6 起，最终版，`judge/scoreboard.md`）

| 项 | 规则 |
| --- | --- |
| 每轮胜方 | **+2 分** + 下一轮"先手权"（其代码为下一轮唯一共享起点，可指定下轮优化方向） |
| 每轮负方 | **−2 分**，下一轮只能从胜方代码出发 + 提交《胜方代码独立审计报告》 |
| 连续两轮负 | 额外 **−2 分**，下一轮必须完全重写而非增量修改 |
| 并列（双方增益均低于门槛） | 双方各 **−1 分** |
| 正确性/合规违规 | 单轮判负 + **−5 分**，该轮成绩作废 |
| 终极奖励 | 累计分最高队获得最终交付架构决定权；负方写最终独立验收报告 |

原项目结算实例（scoreboard）：R6 平局双方各 −1 → 累计 team2 +3、team1 +1；R7 再平 → team2 +2、team1 0 → 总冠军 team2。可见奖惩的核心作用不是"发奖"，而是**制造持续压力、防止摆烂、迫使落后方做独立审计与重写**。

### 5.3 插件对规则的工程化处理

- 违规分替换本轮正常胜负分（不重复计 loss），但**该轮仍计为一次负**，因此连负额外分可继续叠加。
- 平局会**重置连负**；平局时若存在正向增益的候选，按原项目 R6 先例**采纳最佳候选为下一轮共同起点**（nextBaseline），但不产生胜方/先手权。
- 未提交按负处理；对手违规/未提交且只剩一支有效候选时，有效候选自动胜出（walkover）。
- 义务字段：`firstMove`（先手权）、`audit`（独立审计）、`rewrite`（完整重写）、`acceptanceReport`（终局验收报告）。

## 6. 终局与交付

- 冠军 = 累计分最高者（并列需人类/Lead 显式指定）；获得**最终交付架构决定权**。
- 其余队伍提交**独立验收报告**；最终交付物通常来自胜方实现或两队不冲突增量的整合体。
- 对外提交只由人类执行；AI 不接触课程服务器凭据，也不得自行上传。
- 冻结策略：留存回退基线；连续两次低于基线即回滚；状态型改动不再提交。

## 7. 插件字段映射

| 原机制 | 插件位置 |
| --- | --- |
| 三层架构 + 双盲隔离 + 写入边界 | `arena_round_open` 生成的每队简报 §3/§4/§7；`teams[].dir` |
| 唯一事实来源 BRIEF | 每轮简报文件 `.arena/rounds/round-NN/brief-<team>.md` + `state.rules` |
| 每轮任务/时间盒/先手方向 | `arena_round_open(objective, time_box_min, directives)` |
| 统一判分与正确性/合规门 | `arena_record(score, total, gates)` + `arena_judge` |
| ≥1% 有效增益 / A/A 校准 / total 同向 | `judge.min_gain_pct` / `aa_sigma_pct` / `require_total` |
| 结构型 vs 状态型 | `change_type` + `judge.reject_state_changes` |
| 胜 +2 / 负 −2 / 平 −1 / 连负 −2 / 违规 −5 | `policy.*`（arena_init 可覆盖） |
| 胜方代码成为下一轮起点 | `arena_judge` 的 `nextBaseline` + `state.baseline` |
| 先手权 / 独立审计 / 完整重写 / 验收报告 | `teams[].obligations`，写入下一轮简报 §3 |
| 记分板 | `.arena/scoreboard.md`（每次变更自动重生成） |
| 终局冠军与决定权 | `arena_finalize` + `.arena/FINAL.md` |

## 8. 复现示例（伪代码）

```text
arena_init(objective="leaderboard speedup", rounds=10,
           baseline={label:"v27", score:9.58, total:103.45},
           judge={metric:"S", direction:"higher", min_gain_pct:1},
           rules="只读区：judge/、shared/；正确性门：138 测试 + 差分对拍；合规门：静态扫描 0 违规")

for round in 1..10:
    briefs = arena_round_open(time_box_min=60)
    send each brief to its team (blind isolation)
    wait for both candidates
    for each team: run hard gates + paired judge, then arena_record(...)
    verdict = arena_judge()
    arena_status()   # 读取 nextBaseline 与各队义务，决定继续还是加赛
arena_finalize()      # 冠军 + 决定权 + 验收报告义务
```

## 9. 泛化边界

- 本机制与具体任务无关：任何"两个方案组从同一代码/文档起点独立竞争、再统一测量"的场景都可用（性能冲榜、实现选型、文档/报告版本竞争等）。
- 但 judge 必须是该任务的**客观、可重复、同 session 配对**的测量；没有可信测量时，规则退化为人类/Lead 主观裁决（插件支持 `arena_judge override`）。
- 插件只固化协作协议与记账；不替代 Lead 的测量、派发与总结能力，也不替代人类的外部提交与最终决策。

## 10. 验证记录

- 插件离线 smoke test：`plugins/lead-arena/test/smoke.mjs`，覆盖注册、建场、双盲简报、胜/平/连负/违规/终局，10 项断言全 PASS。
- 实机验证：安装后 `application: applied`，6 个工具对当前会话可见；`arena_init → arena_round_open → arena_record×2 → arena_judge → arena_finalize` 全链路跑通，`.arena/` 产物正确；验证产物已清理。
