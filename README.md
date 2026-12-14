# AgentsManager

本地 Agent 调度、额度监控和共享 MCP 服务，支持 **Codex CLI**、**Antigravity (AGY)** 和 **DeepSeek Harness**。

## 核心特性

1. **5 小时滚动窗口 & 7 天每周额度监控（Quota Hub）**
   - 实时解析 `~/.codex/sessions/**/rollout-*.jsonl` 中的 `rate_limits` 与对话轮次，对超大历史日志自动采用头尾切片与内存缓存，低内存、毫秒级响应。
   - 当 Codex 5h 或 7d 剩余额度低于阈值（默认 `15%`，可配置）或耗尽（`0%`）时发出分级预警并推荐改派 AGY 或拆分任务 — **严格等待用户确认，永不静默自动切换**。
   - AGY 额度由 `agy usage --json` 获取（Antigravity CLI 1.5.22+），CLI 不可用时显示有来源标识的本地标定或估算。
   - DeepSeek 余额由官方 API 提供，按币种显示，密钥由启动环境提供。
2. **结构化审批闭环（Plan → Review → Revise → User Approval → Execute）**
   - `drafting`（AGY 起草计划）→ `reviewing`（强制以 `-s read-only` 沙箱调用 Codex 审阅代码与计划）→ `revising`（AGY 修订计划）→ `awaiting_approval`（用户对照计划、审阅意见与实时配额建议显式确认执行方与沙箱）→ `executing`（Codex 默认 `-s workspace-write`，或改派 AGY）→ `completed`。
3. **统一直接调度 & 实时 SSE 流式输出**
   - 支持选择 Agent（`codex` / `agy` / `deepseek`）、模型、项目和会话。SSE 推送运行状态与输出，支持取消等待。
4. **本地 SQLite 共享结果缓存（Blackboard Artifacts）**
   - 使用 Node.js 24 内置 `node:sqlite`（零原生编译依赖），持久化存储 `projects`、`runs`、`artifacts`、`workflows`、`quota_settings`。
5. **双向 MCP 互调与安全边界**
   - HTTP 服务严格绑定 `127.0.0.1`（默认端口 `3847`）。
   - 子进程调用严禁 `shell: true` 字符串拼接，全部使用参数数组 + stdin 传入 prompt。
   - `hub_dispatch` 强制执行递归深度护栏（`depth < 3`），防止 AGY ↔ Codex 无限循环。

---

## 快速启动

安装 **Node.js 24+**，解压源码或克隆仓库，在项目根目录运行以下命令。应用本身使用 Node.js 内置模块。

```powershell
npm start
```

打开 [本地控制台](http://127.0.0.1:3847/)。Windows 也可以双击 `start-agents-manager.bat`。

按需要安装并登录对应的官方客户端。

| Agent | 本地配置 |
| --- | --- |
| Codex | 安装 Codex 桌面版，或运行 `npm install -g @openai/codex` 后登录。可设置 `CODEX_BIN` 指定 CLI 路径。 |
| Antigravity | 安装并登录官方 `agy` CLI。页面会读取账号可用模型和额度。桌面会话直连另需 Sidecar 连接环境。 |
| DeepSeek Harness | 安装官方桌面版并在 DSH 登录 DeepSeek 账号，或在 Node.js 24.9+ 下运行 `npm install -g @deepseek-ai/dsh` 并配置 API 密钥。Windows 可直接发现已安装的桌面版并后台启动任务。 |

使用 API 密钥时的启动示例（PowerShell 7）：

```powershell
$env:DEEPSEEK_API_KEY = Read-Host 'DeepSeek API 密钥' -MaskInput
npm start
```

macOS 或 Linux 的 Bash 示例：

```bash
read -rsp 'DeepSeek API key: ' DEEPSEEK_API_KEY
export DEEPSEEK_API_KEY
printf '\n'
npm start
```

### DeepSeek Harness 会话

要在 DSH 桌面里找到网页创建的对话，先在 DSH 中创建或打开对应工作区，再安装本仓库的桌面桥接插件。从 AgentsManager 根目录运行以下命令。第二条命令使用与桌面端共用配置的 DSH CLI。

```sh
npm pack ./plugins/dsh-agents-manager
dsh plugin --profile desktop add ./dsh-agents-manager-desktop-0.1.3.tgz
```

插件安装后启动 DSH 桌面端。若升级后网页仍无法连接，重启 DSH 桌面端。网页中选择「DSH 桌面工作区」后，项目和会话来自桌面工作区登记，选择「新建」会把对话加入该工作区，选择已有会话会继续原对话。`hub_list_sessions` 和 `hub_dispatch` 支持 `deepseekDesktop: true`，分别用于列出桌面会话和向桌面会话提问。DSH 也可以用插件提供的 `agents_manager_dispatch` 向其他测试会话发起只读协作。桌面桥接仅监听本机回环地址，授权描述文件留在本机的 DSH 数据目录。

需要在 DSH 关闭时执行时，选择「AgentsManager 后台」。后台新任务使用 Headless。Standard、Minimal 或 PTC 会话可由官方 SDK 恢复，需等待桌面端释放会话写入。按运行记录的提示在同项目新建时，会创建使用原项目目录和本次提示词的独立会话。[DeepSeek Harness Headless](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/bundle/headless/README.md) · [DeepSeek Harness SDK](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/sdk/protocol/README.md)

设置 `DEEPSEEK_API_KEY` 时使用官方 API Key。未设置时由 Harness 使用已有 DSH 登录；对于新会话，若 DSH 尚未登录，则尝试其官方 API Key 路由。AgentsManager 为本次后台进程设置临时配置，并关闭额外的会话日志上传功能。

网页中新建 AGY 会话使用 CLI 并回传输出。选择已有桌面会话时，需要 AgentsManager Sidecar 连接，网页会显示连接状态。运行 Sidecar 时由 Antigravity 启动 AgentsManager，默认端口 `3847` 留给 Sidecar 使用。[Antigravity Sidecar 配置](https://antigravity.google/docs/sidecars/)

余额优先使用官方 API。若 API 无法使用且本机已启用 DSH 小鲸鱼记账，面板会读取 `$DSH_HOME/.dshw-usage.json` 或默认 DSH 目录下的账本，显示最近一次观测的余额及时间。小鲸鱼会在 DSH 中更新账本。AgentsManager 以只读方式取数，无需访问 DSH 凭据库。账本保留在本机。[DeepSeek 余额接口](https://api-docs.deepseek.com/api/get-user-balance/) · [DSH 小鲸鱼](https://github.com/MeteorNOX/DeepSeek-Balance-Whale-Widget)

「今日本机估算」将小鲸鱼记录的 DeepSeek 回合费用按北京时间的结束时刻归入峰段和谷段。它只覆盖账本已记录的回合。节假日已内置 2026 和 2027 年安排，缺少日历时，工作日的潜在峰段标为「未分类」。[DeepSeek 计费时段](https://api-docs.deepseek.com/quick_start/pricing/)

---

## MCP 注册配置

AgentsManager 同时提供两种 MCP 接入方式，都使用项目 `data` 目录下的本地数据库。
- **Streamable HTTP MCP**：`http://127.0.0.1:3847/mcp`（需先启动 `npm start` 或 `start-agents-manager.bat`）
- **Stdio MCP**：`node <项目绝对路径>/src/mcp-stdio.js`（由客户端按需启动）

### 1. Antigravity（`~/.gemini/config/mcp_config.json`）

在 `~/.gemini/config/mcp_config.json` 的 `mcpServers` 中添加以下配置。把示例路径换成本地仓库的绝对路径。

**方式 A：Stdio（随 AGY 自动启动，推荐）**

```json
{
  "mcpServers": {
    "agents-manager": {
      "command": "node",
      "args": ["/path/to/AgentsManager/src/mcp-stdio.js"]
    }
  }
}
```

**方式 B：Streamable HTTP（连接常驻 Web 控制台）**

```json
{
  "mcpServers": {
    "agents-manager": {
      "serverUrl": "http://127.0.0.1:3847/mcp"
    }
  }
}
```

### 2. Codex CLI（`codex mcp add`）

**方式 A：Stdio**

```powershell
codex mcp add agents-manager -- node /path/to/AgentsManager/src/mcp-stdio.js
```

**方式 B：Streamable HTTP**

```powershell
codex mcp add agents-manager --url http://127.0.0.1:3847/mcp
```

---

## 可用 MCP 工具列表

| 工具名 | 说明 |
| --- | --- |
| `hub_get_quota` | 获取 Codex、AGY 额度与 DeepSeek API 余额 |
| `hub_list_projects` | 列出已登记及自动发现的项目目录 |
| `hub_list_sessions` | 按 Agent 和项目过滤列出会话 |
| `hub_dispatch` | 向指定 Agent 派发任务（强制 review 只读与 `depth < 3` 护栏，自动缓存结果产物）。只有 `succeeded` 代表本轮已完成，失败和取消均返回 MCP 错误。 |
| `hub_save_artifact` | 保存计划、审阅、执行总结或笔记至共享 SQLite 缓存 |
| `hub_read_artifact` | 按 `id` 读取完整产物内容 |
| `hub_search_artifacts` | 按项目、工作流、类型、作者或关键词检索产物 |
| `hub_workflow_create` | 创建新工作流并保存初始计划产物 |
| `hub_workflow_run_review` | 以强制 `read-only` 沙箱调用 Codex 审阅计划 |
| `hub_workflow_submit_revision` | 提交 AGY 修订后的计划并进入 `awaiting_approval`（附实时配额建议） |
| `hub_workflow_status` | 查询工作流详情、审批状态与关联产物 |
| `hub_list_inbox` | 查询排队等待 AGY 处理的 `inbox_pending` 任务 |
| `hub_complete_inbox_run` | 完成 AGY Inbox 任务，自动保存产物并同步工作流至 `completed` |
| `hub_schedule_dispatch` | 创建单次定时 / 等 5h 额度恢复发送任务，支持预设缺额度策略与备用模型/Agent |
| `hub_list_schedules` | 列出当前定时与等额度待发队列 |
| `hub_cancel_schedule` | 按 `jobId` 取消待发送的定时任务 |
| `hub_plan_create` | 将讨论好的 Spec 摘要、目标与多步骤任务一键写入左侧「Plan 计划树」（每步可独立指定 `agy`/`codex`/`deepseek`、模型、项目、会话或 `@from:prev`、依赖、定时与备用模型） |
| `hub_plan_status` | 查询指定多任务 Plan 的各步骤状态、等待原因与产出摘要（省略 `planId` 则列出全部计划） |
| `hub_plan_control` | 控制整份计划（`start`/`pause`/`cancel`）或单个步骤（`run_now`/`retry`/`use_fallback`/`force_primary`/`wait_quota`/`skip`/`cancel`） |

### Spec → Plan 协同执行约定（给 Agent 的标准用法）

在聊天输入框点击 **「✦ Spec」** 开关后，前端会自动按当前 AgentsManager 安装路径在提示词开头注入：
「`使用本地的<AgentsManager本地路径>工具，阅读其使用文档以执行spec。`」。当 Agent 收到该指令时，应按以下步骤协作：

1. **先讨论对齐 Spec 与目标**：与用户澄清需求边界、设计方案和验收标准，避免未经确认直接大规模改动。
2. **查询当前额度、项目与会话**：调用 `hub_get_quota`、`hub_list_projects`、`hub_list_sessions`（或访问 `http://127.0.0.1:3847/api/quota`、`/api/models?agent=codex|agy|deepseek`）了解三端剩余额度、5h 重置时间及可用模型。
3. **写入结构化多任务 Plan**：方案敲定后，调用 `hub_plan_create`（或 `POST http://127.0.0.1:3847/api/plans`）写入计划：
   - 必填：`title`、`goal`、`specSummary`、`defaultProjectPath`、`tasks[]`；
   - 每条任务明确指定：`title`、`prompt`、`agent`（`codex` / `agy` / `deepseek`）、`model`、`reasoningEffort`、`mode`（`execute`/`review`/`ask`）、`sandbox`、`projectPath`、`sessionId`（留空新建、已有会话 ID，或 `@from:prev` 续接上一步会话）、`dependsOn`（省略默认串行上一步；`[]` 表示独立并行）；
   - 定时与缺额度策略：`triggerType`（`immediate` / `at_time` / `quota_ready` / `time_and_quota`）、`runAt`（ISO 时间）、`minRemainingPct`、`onQuotaShortage`（`auto_fallback` / `wait_quota` / `pause_confirm`）与 `fallback`（`{ agent, model, reasoningEffort }`）。
4. **交由用户检查并启动**：默认 `autoStart: false`，写入后计划会立即出现在 AgentsManager 左侧「**Plan 计划树**」中，用户确认或点「▶ 执行」即可开始自动推进，各步骤 AI 输出将带对应头像实时呈现在右侧对话流中。

### 会话锁自动接管与三端会话历史同步

- **自动会话锁处理**：
  - 当 Codex 桌面端正打开某个会话时（`already has an active writer`），`ask` / `execute` 模式会自动切换至官方 `codex queue --thread <id>` 投递并等待本轮回复；`review` 只读审阅模式会保持严格只读边界并给出清晰中文提示。
  - 当 DSH 桌面端正打开某个会话且已启用桌面桥接时（`DSH_SESSION_BUSY`），会自动转交 DSH 桌面桥接续聊。
- **三端独立项目树与只读历史同步**：
  - 左侧「项目与会话」提供 `AGY / Codex / DSH` 三端独立页签，严格按各自客户端原生项目与活跃会话同步（不混入无头 CLI 测试残留或已归档会话）。
  - 点击任意已有会话时，通过只读接口 `GET /api/sessions/history` 同步加载对应客户端本地对话记录并按时间轴呈现。
- **Windows 下 AGY MCP 建议**：常驻 Sidecar 运行时，推荐通过 `agy mcp add -t http agents-manager http://127.0.0.1:3847/mcp` 使用 Streamable HTTP MCP，避免 CLI 每次查询额度时拉起 stdio 子进程。

向已被 Codex 桌面端持有的本地会话提问时，`hub_dispatch` 支持 `useSessionQueue: true`。指定该会话的 `sessionId`，使用 `mode: "ask"`，沿用会话自身的模型与权限。AgentsManager 使用 `codex queue` 投递，按请求编号从会话日志回读本轮回复。正常只读审阅仍使用独立的 `codex exec` 沙箱。

知道目标项目路径和会话标题时，可以在一次 `hub_dispatch` 中传入 `projectPath`、精确 `sessionTitle` 和 `compact: true`。这会在近期会话中定位目标并直接返回任务状态和正文。遇到重名会话时传入具体 `sessionId`。该方式减少查找工具往返，模型推理和桌面会话队列会占用各自的时间。

---

## 可选环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `3847` | HTTP / MCP 监听端口（始终绑定 `127.0.0.1`） |
| `AGENTS_MANAGER_DB` | `data/agents-manager.db` | SQLite 数据库路径 |
| `CODEX_SESSIONS_DIR` | `~/.codex/sessions` | Codex JSONL 会话日志根目录 |
| `CODEX_BIN` | 自动解析 npm `codex.js` / PATH | 自定义 Codex 可执行文件或脚本路径 |
| `AGY_CLI_PATH` | 自动查找 PATH 和官方用户级安装目录 | 可指定官方 `agy` CLI 路径，用于读取账号模型与额度、执行指定模型的任务 |
| `AGY_CONVERSATION_SERVICE_URL` | 未设置 | 可选本地 ConversationService HTTP 地址 |
| `DSH_CLI_PATH` | 自动查找 PATH、npm 目录和已安装的 Windows 桌面版 | 可指定 DeepSeek Harness CLI、npm 入口或官方 Windows 启动脚本 |
| `DEEPSEEK_API_KEY` | 未设置 | DeepSeek 官方 API 密钥，供余额查询和 Harness 任务使用 |

本地测试使用 `npm test`。运行数据库、会话、令牌、`.env` 和部署配置应保存在各自的本机环境中。
