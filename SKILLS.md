# AC Skills 完整使用指南

在 Antigravity 中使用 AC 的 7 个 Skill 时，**不需要记忆底层 MCP 工具名或 JSON 参数**，直接在对话框里用自然语言提需求即可；如果想确保稳定按指定流程执行，在句首带上 Skill 名称（例如 `用 ac-rescue …`）即可。

---

## 速查总览（按日常实用频率分级）

| 梯队 | Skill | 一句话定位 | 适用频率 |
| :--- | :--- | :--- | :--- |
| **第一梯队（日常主力）** | [`ac-panel`](#1-ac-panel打开并操控活体终端工作台) | 打开并操控活体多窗格终端工作台（Codex / Claude / Shell） | 高频 |
| **第一梯队（日常主力）** | [`ac-rescue`](#2-ac-rescue把硬骨头或独立子任务外包给-codex--claude) | 把疑难排障、重构或有界子任务单点委派给 Codex / Claude | 高频 |
| **第一梯队（日常主力）** | [`ac-adversarial-review`](#3-ac-adversarial-review提交前的去锚定盲审) | 跨模型、只读、去锚定对抗审查，专挑并发/安全/回滚坑 | 高频 |
| **第二梯队（按需使用）** | [`ac-orchestrate`](#4-ac-orchestrateagy-领衔的三端自动编排与双端赛马) | 高自治 Plan → Impl → Review → Auto-Repair 闭环或双端赛马 | 中低频（重型任务） |
| **第二梯队（按需使用）** | [`ac-review`](#5-ac-review提交前的轻量级常规代码审查) | 标准只读 Codex 代码审查，比对抗审查更温和轻量 | 中频（日常小改动） |
| **第三梯队（运维配套）** | [`ac-setup`](#6-ac-setup环境体检订阅保护与审查门禁配置) | 检查 CLI/Daemon/OAuth 状态、调参、开关 Stop Review Gate | 低频（初始化/排障） |
| **第三梯队（运维配套）** | [`ac-jobs`](#7-ac-jobs后台异步任务与隔离-worktree-管理) | 查看/取回/取消后台异步任务，合并或清理隔离 Git Worktree | 配套触发 |

---

## 第一梯队：日常主力

### 1. `ac-panel`：打开并操控活体终端工作台

> Skill 定义：[`plugins/ac/skills/ac-panel/SKILL.md`](./plugins/ac/skills/ac-panel/SKILL.md)

**核心用法**：想把活体 Codex TUI、Claude Code TUI 或 Shell 嵌进 Antigravity 右侧辅助栏（`aux_pane`）或左侧全页工作台（`global`），随时围观、接管，或让 AGY 往活体终端里派活时用。两个入口共享同一个常驻 PTY 守护进程，切对话或折叠侧栏都不会杀掉正在跑的会话。

**可以直接这样说：**
- **日常打开工作台**
  > “用 `ac-panel` 打开工作台，帮我开一个 Codex 窗格和一个 Shell 窗格。”
- **一键拉起双模型并排**
  > “用 `ac-panel` 打开面板，自动并排启动 Claude Code 和 Codex 两个窗格。”
- **派活并实时围观（零轮询等待）**
  > “用 `ac-panel` 起一个只读 Codex 窗格，把‘检查 `src/daemon/server.mjs` 的重连与清理逻辑’发给它，跑完通知我。”
- **只粘贴不回车（人工确认后再发）**
  > “用 `ac-panel` 把这段重构指令暂存到刚才那个窗格的输入框里，先别回车，我检查完自己发。”

**使用小技巧：**
- 右侧栏弹出 **AC Workbench** 后，你随时可以点进终端自己敲命令；人工接管或正在打字期间，AGY 不会强行抢输入。
- 输入中文或贴截图时，按 `Cmd+K` 呼出原生中文安全输入抽屉，避免 Webview 拼音选词吞字。
- 终端报错时直接划词点 **「引用 → AGY」**，即可把选中的日志带回聊天上下文。
- 常用快捷键：`Alt+1..4` 切窗格、`Ctrl+\` 循环焦点、`Cmd+Shift+U` 瞬间跳转到等待审批（`waiting_approval`）的窗格。

---

### 2. `ac-rescue`：把硬骨头或独立子任务外包给 Codex / Claude

> Skill 定义：[`plugins/ac/skills/ac-rescue/SKILL.md`](./plugins/ac/skills/ac-rescue/SKILL.md)

**核心用法**：当 AGY 卡壳需要第二视角查根因，或者想把一个边界清晰的重构、Bug 修复、补单测任务单点外包给 Codex（默认）或 Claude Code 时使用。日常可以顺嘴指定几个最实用的开关：
- **只查不改**（`read-only`） vs **允许改代码**（默认 `workspace-write`）
- **隔离改**（开独立 `worktree`，自动携带当前脏改动且不污染主工作区）
- **接着上次聊**（`resume` / 指定 `sessionId`） vs **新开一局**（`fresh`）
- **模型/强度与后台运行**（支持 `spark` 别名映射 `gpt-5.3-codex-spark`，大任务可挂 `background` 后台跑）

**可以直接这样说：**
- **只读查疑难 Bug（最推荐的起步用法）**
  > “用 `ac-rescue` 让 Codex 在只读模式下排查 `src/daemon/lib/git.mjs` 里 worktree 清理有没有边界漏网，只给根因和方案，不要改文件。”
- **隔离 Worktree 写代码 / 补测试**
  > “用 `ac-rescue` 让 Codex 开一个独立 worktree，给 `git.mjs` 补齐边界单测并跑通 `npm test`。”
- **委派 Claude 做多文件重构**
  > “用 `ac-rescue` 让 Claude 在后台重构 `src/ui/` 里的主题同步模块，完成后把改动摘要给我。”
- **接着上次会话继续追问**
  > “用 `ac-rescue` 接着刚才那个 Codex 会话，把你建议的第 2 个方案落地改掉。”

**你会拿到什么**：清晰的问题根因或改动文件清单，以及一条可直接接管的 `codex resume <session-id>` / `claude --resume <session-id>` 命令。

---

### 3. `ac-adversarial-review`：提交前的「去锚定盲审」

> Skill 定义：[`plugins/ac/skills/ac-adversarial-review/SKILL.md`](./plugins/ac/skills/ac-adversarial-review/SKILL.md)

**核心用法**：代码改完、准备 commit / 提 PR / 发版前，让**独立模型**在严格只读模式下专门挑刺。它与普通审查最大的区别在于 **Redaction Rule（去锚定规则）**：绝不把实现者的自我解释和辩解传给审查者，只传原始验收标准（`specContext`）+ 重点攻击面（`focus`）+ 真实 `git diff`，防止模型互相附和。

你只需要说清两件事：**审哪一段范围**（未提交改动 / 对比 `main` / 某个 commit）+ **重点盯什么风险**（并发、安全、数据丢失、回滚等）。

**可以直接这样说：**
- **提交前盲审未提交改动（最高频）**
  > “用 `ac-adversarial-review` 审一下我当前未提交的改动，重点查并发竞态、异常回滚和权限边界。”
- **对比主分支 + 附原始验收标准**
  > “用 `ac-adversarial-review` 对比 `main` 分支审一下当前分支。验收标准：1）异常中断不能残留孤儿进程；2）写入失败必须能干净回滚。”
- **针对单次提交复核**
  > “用 `ac-adversarial-review` 审一下 commit `848a814`，重点看工作区路径解析和输入校验有没有安全隐患。”
- **交叉模型盲审（如果代码是 Codex 写的）**
  > “这段代码是 Codex 写的，用 `ac-adversarial-review` 换 Claude 来做一次只读对抗审查。”

**你会拿到什么**：严格结构化的审查结论（`approve` 或 `needs-attention`）、精确到 `file:line_start-line_end` 的问题定位、置信度评分和修复建议；全过程**绝不修改工作区文件**。

---

## 第二梯队：特定场景按需使用

### 4. `ac-orchestrate`：AGY 领衔的三端自动编排与双端赛马

> Skill 定义：[`plugins/ac/skills/ac-orchestrate/SKILL.md`](./plugins/ac/skills/ac-orchestrate/SKILL.md)

**核心用法**：面对大型重构、高风险特性或方案尚不确定的需求时，让 AGY 作为总控编排 **Claude Code + Codex** 自动跑完 `Plan → Impl → 去锚定对抗审查 → 自动修复`（默认最多 4 轮，可配 1–5 轮，带连续重复发现熔断保护）。

支持 4 种路由策略：
- **`auto`（默认动态路由）**：架构/多文件重构/前端自动走 Claude 写 + Codex 审；并发/深层 Bug/算法/性能自动走 Codex 写 + Claude 审；高风险模糊设计自动切双端赛马。
- **`claude-impl-codex-review`**：强制 Claude 实现、Codex 盲审。
- **`codex-impl-claude-review`**：强制 Codex 实现、Claude 盲审。
- **`dual-worktree-race`**：两个模型各开一个独立 Worktree 并行实现，最后对比 Diff 和测试结果择优合回。

**可以直接这样说：**
- **自动动态路由闭环（最省心）**
  > “用 `ac-orchestrate` 完成‘支持多工作区会话隔离’这个需求：先出验收标准，在独立 worktree 里自动实现并跑对抗审查修复，最多 3 轮，挂后台运行。”
- **显式指定谁写谁审**
  > “用 `ac-orchestrate` 走 `codex-impl-claude-review` 策略，修复 PTY 断线重放里的竞态问题，审查重点盯锁释放和内存泄漏。”
- **双端 Worktree 赛马择优**
  > “这个状态机重构方案有分歧，用 `ac-orchestrate` 启动 `dual-worktree-race`，让 Claude 和 Codex 各自实现一版，跑完测试后把两版 Diff 和优缺点对比给我选。”
- **想边跑边实时看敲字**
  > “用 `ac-orchestrate` 的活体窗格模式跑这个任务，打开 AC 面板让我能随时围观和接管。”

**注意与建议**：耗时长、额度消耗较大，日常小改动优先用 `ac-rescue` + `ac-adversarial-review`；大需求再上 `ac-orchestrate`，并建议顺手加上“挂后台运行”。

---

### 5. `ac-review`：提交前的轻量级常规代码审查

> Skill 定义：[`plugins/ac/skills/ac-review/SKILL.md`](./plugins/ac/skills/ac-review/SKILL.md)

**核心用法**：调用只读 Codex 对代码改动做一次标准、常规的 Code Review，比 `ac-adversarial-review` 更轻量、节奏更快，适合平时小步提交前顺手扫一眼常规 Bug、代码风格和遗漏点。支持三种范围：`uncommitted`（默认，含已暂存/未暂存/未追踪）、`base`（分支对比）、`commit`（单个提交）。

**可以直接这样说：**
- **快速扫一遍当前未提交改动**
  > “用 `ac-review` 帮我快速 review 一下当前未提交的改动。”
- **对比主分支做 PR 前预审**
  > “用 `ac-review` 对比 `main` 分支审一下这个分支的所有改动，diff 比较大，放后台跑。”
- **复核某一个历史 commit**
  > “用 `ac-review` 检查一下 commit `06a800f` 有没有遗漏的边界情况。”

**你会拿到什么**：按严重级别分组的审查意见和 `codex resume <session-id>` 命令；全过程严格只读，除非你明确要求，否则不会擅自改代码。

---

## 第三梯队：运维体检与配套管理

### 6. `ac-setup`：环境体检、订阅保护与审查门禁配置

> Skill 定义：[`plugins/ac/skills/ac-setup/SKILL.md`](./plugins/ac/skills/ac-setup/SKILL.md)

**核心用法**：用于初次安装检查、排查 CLI/Daemon 异常，以及调整当前工作区的 AC 行为配置——全程**绝不修改你的全局 `~/.claude/settings.json` 或 `~/.codex/config.toml`**。

可管理的核心项：
- **环境与守护进程体检**：检查 `claude` CLI、`codex` CLI、`python3` PTY、`git` 以及常驻 Daemon 状态。
- **OAuth 订阅保护（`oauthProtected`，默认开启）**：自动剥离环境中杂散的 `ANTHROPIC_API_KEY` / `OPENAI_API_KEY`，避免绕过订阅套餐误走 API 扣费。
- **最大自动修复轮数（`maxAutoRounds`，默认 4，范围 1–5）**。
- **Stop Review Gate（默认关闭）**：开启后，每轮包含文件改动的对话结束时会自动触发只读 Codex 审查；虽然自带防循环和无改动跳过机制，但仍会消耗 Codex 额度，按需开启即可。

**可以直接这样说：**
- **检查本地是否就绪 / 排障**
  > “用 `ac-setup` 检查一下我本机的 Codex、Claude Code、Daemon 和 OAuth 保护状态。”
- **调整自动修复轮数或订阅保护**
  > “用 `ac-setup` 把当前工作区的最大自动修复轮数调成 2 轮，保持 OAuth 订阅保护开启。”
- **开启或关闭 Stop Review Gate**
  > “用 `ac-setup` 开启 Stop Review Gate，后面每次改完代码自动帮我过一遍。”
  > “用 `ac-setup` 关掉 Stop Review Gate，先省点 Codex 额度。”

---

### 7. `ac-jobs`：后台异步任务与隔离 Worktree 管理

> Skill 定义：[`plugins/ac/skills/ac-jobs/SKILL.md`](./plugins/ac/skills/ac-jobs/SKILL.md)

**核心用法**：当你通过 `ac-orchestrate`、`ac-rescue`、`ac-review` 或 `ac-adversarial-review` 启动了**后台长任务**（`background: true`），或者在并行开发时创建了**隔离 Git Worktree** 后，用这个 Skill 统一查状态、取结果、强停任务以及合并/清理 Worktree。

**可以直接这样说：**
- **查看正在跑和最近结束的任务**
  > “用 `ac-jobs` 看看当前有哪些后台任务在跑，顺便列一下最近的执行记录。”
- **取回最终报告和可续聊命令**
  > “用 `ac-jobs` 把刚才那个后台审查/编排任务的完整报告取回来。”
- **中止卡住或不再需要的后台任务**
  > “用 `ac-jobs` 取消正在跑的那个后台任务（或者指定 `jobId`）。”
- **管理隔离 Worktree（查看 / 合并 / 清理）**
  > “用 `ac-jobs` 列出当前项目所有的 AC worktree。”
  > “用 `ac-jobs` 把 `ac-worker-xxx` 这个 worktree 的改动合回主分支，并把多余的 worktree 清理掉。”

**你会拿到什么**：任务运行状态、完整结构化报告、可恢复会话命令，以及干净无 `git stash` 冲突的 Worktree 生命周期操作结果。

---

## 推荐组合工作流

### 场景 A：日常开发「黄金三步闭环」（推荐 90% 的时间用这套）

1. **边聊边看**：需要实时看终端输出或手动敲命令时，先用 **`ac-panel`** 拉起右侧工作台。
2. **卡壳摇人**：平时由 AGY 写代码；遇到难缠的并发/底层 Bug 或想隔离做一块重构，用 **`ac-rescue`** 交给 Codex（先加“只读”查根因，确认后再加“开 worktree”落地）。
3. **提交把关**：改动完成、测试通过后，commit 前跑一次 **`ac-adversarial-review`**（或轻量改动跑 **`ac-review`**），确认 `approve` 再提交。

### 场景 B：大型重构 / 高风险需求「重型闭环」

1. **环境确认（首次）**：先跑一次 **`ac-setup`**，确认 Claude Code 与 Codex 均可用且 OAuth 保护已开启。
2. **自动编排 / 双端赛马**：用 **`ac-orchestrate`**（加“独立 worktree + 后台运行”）自动完成实现、跨模型盲审与多轮修复。
3. **追踪与收尾**：过程中用 **`ac-jobs`** 查进度、取回完整报告，选定最终方案后合回主分支并清理临时 worktree。
