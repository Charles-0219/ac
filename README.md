# AC v0.3.0 — Antigravity × Codex App-Server 可视化监控 + Claude Code 工作台与三端自动编排插件

> **English Overview**: **AC v0.3.0** is an open-source, zero-native-compile Google Antigravity plugin that pairs an official **`codex app-server --stdio` Visual Monitor (`AC Monitor`)** — with sticky multi-color spark progress bars, live commands, syntax-highlighted Diff with inline PR-style review comments, official 5h/7d Codex quota ring, and mid-turn Steer — alongside the live **Codex TUI + Claude Code TUI BSP terminal workbench (`AC Terminal`)**, an AGY-led **dynamic 3-way orchestrator** (`Plan → Impl → Redacted Adversarial Review → Auto-Repair`, plus parallel **Dual-Worktree Race**), **APFS CoW-warmed worktrees**, **OAuth subscription protection**, and **non-invasive session hooks**. Inspired by OpenAI's [`codex-plugin-cc`](https://github.com/openai/codex-plugin-cc) and Antigravity's native MCP-App architecture.

---

## 核心特性

- **AC Monitor 可视化监控面板 (`ac_open_panel` — v0.3.0)**
  - **官方 `codex app-server --stdio` 双向控制面 + Claude Code 无头协同**：通过标准 JSON-RPC 流式追踪任务阶段、命令执行、文件 Diff 与 Token 缓存命中率；自动继承 `~/.codex/config.toml` 的 `model` / `model_reasoning_effort` / `model_provider`；Claude 只读审查自动采用 `--permission-mode dontAsk --allowedTools Read,Glob,Grep`，完美兼容官方订阅与第三方中转代理，并采集真实模型、Token 消耗与估算费用。
  - **多引擎对应额度与实时用量视图**：顶栏额度胶囊与弹窗随 `[Codex | Claude | 三方]` **即时联动**——`Codex` 展示官方 5h / 7d 滑动窗口额度（或第三方自定义源提示 + 官方参考）；`Claude` 切换为接入来源（官方订阅 / 自定义兼容源 / API Key）、当前模型及今日 / 近 7 天派单次数、Token 与费用统计；`三方` 提供 Codex + Claude 双端总览。
  - **方案 A+ 交互体验（全局统一时间线 + 即时派单感）**：
    - 切换顶栏 `Codex / Claude / 三方` 时，全界面品牌标题、图标徽章、主题色、主按钮与快捷派单弹窗同步切换，且设置落盘采用**最新值合并串行队列**（极速连点绝不丢点击）；
    - 左侧保留跨引擎全局统一时间线，内置 `全部 / Codex / Claude / 三方` 引擎筛选条、可折叠/展开的项目分组头（搜索时自动展开且清空后恢复原状态）、以及带 3.5 秒二次确认的悬浮删除按钮；
    - 主舞台顶部按需呈现当前引擎上下文横幅，右侧派单气泡支持安全 Markdown 渲染与超过 4 行默认折叠；
    - 底部常驻**双模式智能派单框**（`+ 新派给 Codex/Claude/三方` ↔ `↩ 续跑/纠偏当前单`），附带内联 `Worktree`、`只读` 与三方编排策略选择，输入回车即可直接开单，同时保护运行中任务的 Steer 与 `■ 停止`。
  - **全功能可视化监控与双入口切换**：Warm Paper / Dark Scroll 双主题吸顶彩虹进度条、红绿语法高亮 Diff 与行内评审批注一键打回返工、运行中 `ac_steer` 中途纠偏（`turn/steer`）、待审批/提问卡片（`ac_reply`）、会话健康度检查（压缩上下文 / 分叉线程 / 引用回主对话或落盘交接）与 7 日遥测统计；右侧辅助栏与左侧全页同时提供 **AC Monitor**（`ac_open_panel`）与原生 **AC Terminal**（`ac_open_terminal`）。

- **双入口统一活体工作台 (`Global` + `Aux Pane` MCP App)**
  - **左侧边栏全页 (`global`)**：占满主画布的宽屏 BSP 多窗格工作台（默认可并排运行 `Claude Code TUI | Codex TUI | Shell`）。
  - **聊天右侧辅助栏 (`aux_pane`)**：调用 `ac_open_panel` 自动弹出并聚焦，边和 Antigravity 对话边实时围观双 TUI，原生支持划词 **「引用 → AGY」**（上下文胶囊 `updateModelContext`）与 Antigravity 明暗主题实时同步；并持久化最近活跃工作区路径。
  - **按需独立常驻 PTY 守护进程**：内置零原生编译 Python 3 标准库 PTY 桥（无需 `node-pty`，不强依赖 `tmux`）+ `@xterm/headless` 屏幕快照。切页、折叠 `0×0` 侧栏、切换对话甚至重载 MCP Server，**活体 Claude/Codex 会话均不断线、不丢屏**。
- **纯净 BSP 多窗格终端体验**
  - **扁平几何零重载分屏**：新建、关闭、最大化 (`⤢`)、隐藏保活 (`—`) 均仅更新 CSS 坐标，绝不销毁终端实例。
  - **开箱即用的 Webview / macOS 中文输入法防坑**：完整保护 `e.isComposing || keyCode === 229` 拼音选词、`Tab`/`Shift+Tab` 焦点锁定、`Shift+Enter` 多行输入、`@xterm/addon-unicode11` 宽字符对齐、`0×0` 缩放防抖、剪贴板截图落盘注入，并附带 `Cmd+K` 可呼出的原生中文安全输入抽屉。
- **深度自动编排 + 动态智能路由 + 高自治闭环**
  - **动态路由 (`ac_orchestrate`)**：AGY 根据任务特征动态指派谁写谁审（`claude-impl-codex-review` / `codex-impl-claude-review`），或一键启动 **双端 Worktree 赛马 (`dual-worktree-race`)** 并行实现后盲审择优。
  - **高自治自动闭环 + 5 重熔断保护**：支持最多 **4 轮**（可配 `1–5` 轮）自动修复循环、去锚定对抗审查（Redaction Rule，剥离作者自述仅审规格+真实 Diff）、连续重复发现熔断、25s 阻塞看门狗（零轮询 `ac_wait_event`）与**人类打字/人工接管即时抢占锁**。
  - **破坏性命令安全底线**：常规编辑/测试全自动放行，但对 `git push --force`、`rm -rf`（根/家/上级/通配目录）及工作区外写入强制拦截。
- **按任务非侵入式 Skill 共享与快照固定 (`skills?: string[]`)**
  - `ac_pane_send`、`ac_rescue`、`ac_orchestrate` 均支持按任务挂载 Skill（如 `skills: ["demolab/gemini-frontend-design"]`），按白名单优先级（项目 `.agents/skills` → 个人 `~/.agents/skills` → 已启用插件 → 内置）解析并支持 `<namespace>/<name>` 同名消歧。
  - 派单时将 `SKILL.md` 及轻量 `references/` 打包成 SHA-256 去重快照写入目标工作区 / Worktree 的 `.ac/handoffs/skills/`，天然穿透 Codex/Claude 沙箱边界、保证 `dual-worktree-race` 双端读到同一版本，且不污染全局 `~/.claude` / `~/.codex` 配置。
- **共享工作区 + 一键隔离 Git Worktree（含 APFS CoW / Reflink 秒级预热）**
  - 默认共享目录带「单写者冲突提醒 + 只读审查者」保护；一键创建的独立 Worktree 自动**携带当前未提交脏改动**、同步 `.env` / `.worktreeinclude`、通过 macOS APFS `cp -cR` / Linux `cp --reflink=always` 秒级零拷贝预热被忽略的 `node_modules` / `.venv`、禁用共享 `git stash`，并支持一键合回主分支与清理。
- **OAuth 订阅保护 + 非侵入式会话 Hook**
  - 默认在托管 PTY 中剥离环境里杂散的 `ANTHROPIC_API_KEY` / `OPENAI_API_KEY`，防止绕过你的 Claude Pro/Max 或 ChatGPT Plus/Pro 订阅误走 API 扣费（顶栏可一键切换）。
  - Claude 通过行内 `--settings` 临时注入 HTTP Hooks，Codex 通过 `-c` + JSONL Rollout 追踪，**绝不修改你的全局 `~/.claude/settings.json` 与 `~/.codex/config.toml`**。
  - 完整保留 `openai/codex-plugin-cc` 能力：`ac_review`、`ac_adversarial_review`、`ac_rescue`（含 `spark` → `gpt-5.3-codex-spark` 别名）、`ac_job_status`/`result`/`cancel`、`ac_setup` 与默认关闭的可选 `Stop` 审查门禁。

---

## 环境要求

- **Google Antigravity 2.0**（已安装 `agy` CLI）
- **Node.js >= 20**（构建与运行）
- **Python 3**（macOS / Linux 系统自带，用于零编译 POSIX PTY 桥接）
- **OpenAI Codex CLI**（`npm install -g @openai/codex` && `codex login`）
- **Anthropic Claude Code CLI**（`claude login`）

---

## 快速安装与验证

### 方式一：直接通过 Antigravity CLI 校验 / 克隆安装

```bash
# 校验远程 GitHub 插件包
agy plugin validate --strict https://github.com/Charles-0219/ac/tree/main/plugins/ac

# 克隆并一键安装到本机 Antigravity (~/.gemini/config/plugins/ac)
git clone https://github.com/Charles-0219/ac.git
cd ac
npm run install-local
```

### 方式二：从源码重新构建并运行全量测试

```bash
# 1. 安装构建期依赖并打包零依赖离线插件包 plugins/ac/
npm install
npm run build

# 2. 运行全套自动化单元测试与集成测试（含 v0.3.0 AC Monitor 14 项专项回归测试）
npm test

# 3. 使用 Antigravity 官方插件严格校验器检查（0 Errors, 0 Warnings）
npm run validate

# 4. 一键安装到本机 Antigravity (~/.gemini/config/plugins/ac)
npm run install-local
```

> **离线 UI 预览**：无需启动后端，直接用浏览器打开 `plugins/ac/runtime/ui/monitor-app.html?demo=1`（深色模式加 `&theme=dark`）即可体验完整的 AC Monitor 交互、引擎切换联动、双端额度弹窗与 Diff 批注。

卸载清理：

```bash
npm run uninstall-local
```

---

## 快捷键速查（BSP 终端工作台）

| 快捷键 | 功能 |
| :--- | :--- |
| `Alt + 1..4` | 快速切换焦点到第 1–4 个可见窗格 |
| `Ctrl + \` | 在可见窗格间循环切换焦点 |
| `Cmd + Shift + U` | 瞬间跳转到任意「待审批 (`waiting_approval`)」窗格 |
| `Cmd + K` | 呼出 / 收起底部原生中文安全输入抽屉（支持粘贴图片自动落盘） |
| `Tab` / `Shift + Tab` | 锁定在 TUI 内部（完整保留 Claude Code 模式切换，绝不逃出面板） |
| `Shift + Enter` | 在 Claude / Codex 输入框内换行 |

---

## 全部 Skill 使用指南

关于 7 个内置 Skill（`ac-panel`、`ac-rescue`、`ac-adversarial-review`、`ac-orchestrate`、`ac-review`、`ac-setup`、`ac-jobs`）的梯队定位、可直接照抄的自然语言指令示例及组合工作流，请查看完整文档：[**SKILLS.md**](./SKILLS.md)。

---

## 仓库架构

```text
agy+codex/
├── src/
│   ├── daemon/                 # 持久化 PTY 守护内核、Git/Worktree、OAuth/Hook、动态编排引擎
│   └── ui/                     # 扁平几何 BSP 引擎、xterm.js 硬化封装、双通道传输层
├── scripts/
│   ├── build.mjs               # esbuild 离线打包器（产出零 node_modules 的 plugins/ac/）
│   ├── install.sh              # 校验并安装至 ~/.gemini/config/plugins/ac
│   └── uninstall.sh            # 本地卸载脚本
├── tests/                      # 基于 node:test + Mock CLI 的全覆盖自动化测试
└── plugins/ac/                 # 纯净可分发的 Antigravity 原生插件包
    ├── plugin.json
    ├── mcp_config.json         # ac-hub MCP Server (Global + Aux MCP App + 编排工具)
    ├── hooks.json              # SessionStart + 可选 Stop Review Gate
    ├── runtime/                # mcp-server.mjs, daemon.mjs, cli.mjs, pty_bridge.py, lib/, hooks/, ui/{monitor-app,global-app}.html
    ├── skills/                 # 7 个核心技能 (ac-orchestrate / ac-panel / ac-review / ...)
    ├── agents/                 # 3 个专属子代理 (ac-codex-rescue / ac-claude-worker / ac-adversarial-reviewer)
    ├── prompts/ & schemas/     # 去锚定对抗审查、赛马评审、Stop 门禁与强类型 JSON Schema
    ├── rules/AGENTS.md         # 常驻协同与安全规则
    └── assets/logo.svg         # AC 矢量 Logo
```

---

## License

MIT
