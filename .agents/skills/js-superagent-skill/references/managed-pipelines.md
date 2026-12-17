# 受管流水线与外部触发接入

当项目需要从飞书等外部入口接收一次明确请求，再驱动多阶段构建、外部采集、跨语言渲染或专用投递流程时，不应让通用 Worker 在自由终端会话中临时拼装多步脚本，也不应由 Worker 直接读取密钥或绕过投递收据。推荐采用 **明确请求路由 + 请求/结果交接文件 + 受管 Host 命令 + 确定性宿主流水线** 模式。

以下使用一个完全虚构的离线植物图鉴汇编项目 `field-atlas` 作为示例。

## 架构分工与边界

| 层 | 职责 | 不承担什么 |
|---|---|---|
| 渠道与协调者 | 项目专属飞书 App 收单；`routingMode: "explicit"` + `workflowMode: "continuous"` 直接接单建工单；通过 `knowledge/project.md` 理解触发入口与参数约定 | 不执行流水线，不读取项目外私密凭据，不假称已完成交付 |
| Worker | 检查请求并在项目工作区写入 `.automation-request.json`（含 `requestId`/工单 ID 等）；使用 `js_superagent_job_start` / `js_superagent_job_wait` 触发受管命令；读取 `.automation-result.json` 如实汇报 | 不绕过受管命令手写整套构建链，不直接调用外部消息 CLI 发信，不修改只读模板或底层注册表 |
| 受管 Host 命令与宿主 CLI | 由 `jobs set` 预先登记可信 `command` profile（如 `build-atlas`）；负责步骤编排、检查点持久化、按需调用 `js-agent-runtime`、产出校验与同 App 投递，并将成功或失败摘要写入 `.automation-result.json` | 不篡改 `js-superagent` 状态库，不把未入库密钥写入配置 |

## 最小可复用配置要点（虚构示例）

### 1. 窄化 `paths`，避开 512 MiB 校验树上限

`js-superagent` 在受管命令执行前后会对配置的 `paths` 计算内容指纹，单次上限为 `512 MiB`、最多 `50,000` 个文件（`MAX_BYTES` / `MAX_FILES`）。资产仓库、构建产物目录或大媒体目录如果沿用默认值 `["."]`，启动受管命令前就会报 `Verification tree exceeds byte limit`。

做法：把 `jobs set` 的顶层 `paths` 和 `profile.paths` 精确收敛到交接文件本身，并把这两个临时文件加入项目 `.gitignore`：

```json
{
  "paths": [".automation-request.json", ".automation-result.json"],
  "profiles": {
    "build-atlas": {
      "id": "build-atlas",
      "version": "1",
      "kind": "command",
      "command": "/usr/local/bin/node",
      "args": [
        "/path/to/field-atlas/tools/pipeline/cli.mjs",
        "run-request",
        "--file",
        ".automation-request.json"
      ],
      "cwd": ".",
      "paths": [".automation-request.json", ".automation-result.json"],
      "timeoutMs": 1800000,
      "holdSlot": true,
      "environment": "host",
      "allowHostExecution": true,
      "env": {
        "HTTP_PROXY": "http://127.0.0.1:7890",
        "HTTPS_PROXY": "http://127.0.0.1:7890",
        "NO_PROXY": "localhost,127.0.0.1"
      }
    }
  },
  "limits": {
    "maxJobs": 8,
    "maxActive": 1,
    "maxDepth": 1,
    "backgroundTimeoutMs": 2400000,
    "maxPreviewTtlMs": 1800000
  }
}
```

### 2. 最小环境变量透传与密钥隔离

`js-superagent` 执行受管 Host 命令时，只从父进程继承基础环境键（`PATH`、`HOME`、`TMPDIR`、`TMP`、`TEMP`、`LANG`、`LC_ALL`、`SystemRoot`），再合并 `profile.env`。

- **非敏感网络配置**：如果宿主流水线或其中调用的模型 CLI 需要本地代理，必须在 `profile.env` 中显式声明 `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` / `NO_PROXY`。
- **密钥严禁写入 `jobs` 配置**：App Secret、API Key 等应放在宿主自己读取的私有 `.env` 或权限为 `0600` 的凭据文件中（或通过 `service install --env-file <path>` 传入服务端），切勿写入 `jobs set` JSON 或 Worker 提示词。
- **Worker 配置与提示词覆盖**：Worker 需在执行配置中启用 `enableManagedJobs: true`；通过 `prompts set` 写入 `overrides["runtime/worker"]`，明确约定 `.automation-request.json` 的输入字段、受管 profile ID（如 `build-atlas`）、禁止调用的旁路 CLI 与只读目录，以及 `.automation-result.json` 的读取汇报字段。

### 3. 阶段检查点、`requestId` 自动续跑与失败摘要落盘

长链路外部任务最容易在中途超时、断网或重试后失明，设计宿主 CLI 时建议同时具备三件事：

1. **按阶段落盘检查点**：将抓取、规划、编译、核验、投递拆成幂等阶段，持久化 `completedStages` 和阶段产出索引，禁止用空壳回退产物顶替正式成果。
2. **用 `requestId` 做失败续跑**：Worker 传入当前工单/请求 ID（如 `requestId`）。同一工单因故障重试或人工回复恢复时，宿主先按 `requestId` 查找未完成且未投递的运行记录，跳过已完成阶段，从上次失败阶段继续。
3. **失败也必须写 `.automation-result.json`**：无论成功或失败（非 `exitCode 0` 之前），都应先把结构化状态写回 `.automation-result.json`，至少包含 `ok`、`runId`、`failedStage`、`error` 和 `logPath`。这样 Worker 在等待返回或异常恢复时，能直接读取明确诊断，不会出现“退出码为 1 且无任何结果文件”的盲区。

示例交接结果（虚构字段）：

```json
{
  "ok": true,
  "runId": "atlas-20261207-001",
  "requestId": "ticket-example-01",
  "artifactId": "A0012",
  "outputPath": "out/bundles/atlas-a0012.pdf",
  "delivered": true
}
```

### 4. 单机独占流水线与 `holdSlot: true`（`0.18.0-alpha.4+`）

在隔离工作区模式（`workspace.mode` 为 `worktree` / `copy` / `auto`）下，Worker 调用 `js_superagent_job_wait` 默认会让出父执行槽位（`releaseSlot: true`），调度器随即可能拉起下一张工单。如果宿主命令（如 `build-atlas`）操作共享的外部输出目录、单机渲染器或宿主机互斥锁，多张工单同时进入命令阶段会立刻撞锁；仅靠宿主脚本轮询等锁也不安全，因为每张工单的 `profile.timeoutMs`（上限 `3600000` ms）在命令启动那一刻就已经开始计时。

- 做法：在独占型 `kind: "command"` profile 上显式设置 `"holdSlot": true`，并配合 `scheduler.maxWorkers: 1`。`wait()` 在等待该命令期间（以及同一管理器中仍有未转为预览租约的 `holdSlot: true` 命令处于活跃状态时）会持续占用父槽位，后续工单保持 `queued` 状态排队且不提前消耗自身超时预算，同时保留 `worktree` 工作区隔离。
- 边界：`holdSlot` 仅允许 `kind: "command"` 且必须为布尔值（`kind: "agent"` 会被拒绝；省略时保持原有让槽行为与 `profileDigest` 不变）。当 `maxWorkers > 1` 时，`holdSlot: true` 只保住调用方自己的槽位，不是跨 Worker 的命名互斥锁。
- 宿主侧仍应保留自己的进程锁文件（如 `runner.lock`），用来防御人工在终端手动并发执行时的冲突。

### 5. macOS 后台 QoS 与全链路超时预算

`js-superagent service install` 生成的 macOS `launchd` 配置包含 `ProcessType=Background`，因此后台服务及其拉起的子进程默认处于后台 QoS；无头浏览器渲染、媒体编码或重编译等负载会显著慢于前台终端实测。

- 同步核对三处超时预算，使其相互覆盖而不是提前掐断：宿主单阶段超时 < `profile.timeoutMs`（上限 `3600000` ms） ≤ `limits.backgroundTimeoutMs`（上限 `3600000` ms），且 Worker 执行器 `timeoutMs` 足够覆盖等待整条流水线完成。
- 在宿主侧设置合理的单阶段硬超时、资源上限与进程清理，避免后台挂死长期占用执行槽位。
- 在受管 `jobs:settings` 的 `kind: "command"` profile 中配置 `command` 时，优先使用稳定的 Node 符号链接路径（如 `/opt/homebrew/opt/node@24/bin/node`）或命令名 `node`（配合受控 `PATH`），避免写死带补丁小版本号的 Homebrew Cellar 路径（如 `/opt/homebrew/Cellar/node@24/24.22.1/bin/node`），防止 `brew upgrade` 清理旧 Cellar 目录后受管任务失败。

### 6. `js-agent-runtime` 作为宿主内部适配层

如果流水线中有一两个需要语义归纳、结构规划等非编码大模型步骤，让确定性宿主脚本直接调用 `js-agent-runtime`（`plan` / `probe` / `run`）完成有界单步调用与 JSON Schema 校验，优于把整段上下文交给外层编码 Worker 自由发挥；外层 Worker 只负责接单交接与结果汇报。

## 验收检查清单

1. **离线单测与医生检查**：在项目内运行自动化测试和 `doctor` 探针，不触发真实投递。
2. **配置与提示词检查**：运行 `setup check --check-connections`，确认 `routingMode: "explicit"`、`workflowMode: "continuous"`、`enableManagedJobs: true`、受管 profile ID 与 `.gitignore` 已就绪。
3. **一次真实端到端触发**：向项目专属通道发送一条真实输入，随后按[运行维护](operations.md)与[明确请求路由与接单维护](routing.md)分别核对路由事件（`diagnostics events`）、`.automation-result.json` 与投递回执（`diagnostics replies`）。
