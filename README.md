# JS Knowledge Collector

从网页或本地 PDF、DOCX、MD、HTML、TXT 收集正文，按需总结，保存到 SQLite 或远端知识库，并检索和导出。支持 Codex skill、stdio MCP 和持久化任务队列；飞书入口通过标准 js-superagent-skill 接入，定时批次通过 js-longrun 的项目业务路由执行，无需 OpenClaw。

多平台视频接入、后台配置及跨批次等待见 [视频采集](VIDEO-COLLECTION.md)。

飞书部署和旧 JSONL 队列迁移见 [迁移与部署](MIGRATION.md)。接单只入队，默认每 30 分钟冻结一批、串行处理；批次开始后新收到的链接留待下一批。

## 开发运行

需要 Node.js **22.13+** 和 npm。依赖已使用注册表版本，不再要求相邻的 js-eyes 仓库。

```sh
npm ci
npm test
node cli/knowledge.js --help
node cli/knowledge.js doctor
```

旧入口 `node cli/cli.js` 保留原配置和项目数据路径。新入口 `cli/knowledge.js`、`mcp/server.js`、`cli/worker.js` 使用独立用户配置，不读取 OpenClaw 配置，也不自动加载当前目录的 `.env`。

## Codex 插件

插件源码位于 `codex-plugin/js-knowledge-collector`。构建会把运行时和锁定依赖清单放进包内，不复制数据库、缓存、环境文件或 node_modules。

```sh
npm run build:plugin
node dist/js-knowledge-collector/scripts/launch.mjs setup
```

`setup` 使用 `npm ci` 安装当前机器需要的依赖。构建产物为 `dist/js-knowledge-collector`，可复制到其他目录或机器，在目标机器执行 setup 后安装到 Codex。Node/npm 是外部运行环境；浏览器服务不是插件自带的后台服务。源代码包跨平台，安装后的原生依赖需要在目标平台重新 setup。

可将准备好的插件加入个人 marketplace 后用 `codex plugin add js-knowledge-collector@personal` 安装；已有个人 marketplace 名称可能不同，应使用实际名称。安装或更新后在新 Codex 会话使用。不要把本项目的源码目录直接当作包含独立运行时的发行包，先执行构建。

也可以先单独接 MCP（将路径替换为本机绝对路径）：

```sh
codex mcp add knowledge -- node /absolute/js-knowledge-collector/mcp/server.js
```

Skill 可单独复制到 `.agents/skills/knowledge-collector`；没有 MCP 时可按照 skill 的运行说明使用 JSON CLI。

## 配置与已有数据

新入口默认读取 `~/.js-knowledge-collector/config.json`，不存在时使用默认值。参考仓库 `config.example.json`；显式 `--config` 指向不存在的文件会报错。

优先级：调用配置／CLI 参数 → 环境变量 → JSON 配置 → 默认值。配置文件中的相对路径以配置文件目录为基准；显式 CLI 路径以当前工作目录为基准。

| 配置 | 环境变量 | 默认值 |
|---|---|---|
| 配置文件 | `KNOWLEDGE_CONFIG` | `~/.js-knowledge-collector/config.json` |
| `dataDir` | `KNOWLEDGE_DATA_DIR` | `~/.js-knowledge-collector` |
| `dbPath` | `DB_PATH` | `<dataDir>/data.db` |
| `workDir` | `KNOWLEDGE_WORK_DIR` | `<dataDir>/work` |
| `exportDir` | `KNOWLEDGE_EXPORT_DIR` | `<dataDir>/exports` |
| `jobsDbPath` | `KNOWLEDGE_JOBS_DB_PATH` | `<dataDir>/jobs.db` |

接入旧知识库时显式设置 `dbPath` 为旧 `data/data.db` 的绝对路径。不会自动搬迁、合并或覆盖旧库。任务表放在独立 `jobs.db`，即使文章使用远端存储，任务仍保存在本机。

远端示例：

```json
{
  "remote": {
    "enabled": true,
    "baseUrl": "http://127.0.0.1:3000",
    "apiPrefix": "/api/v1"
  }
}
```

通过 `REMOTE_DB_TOKEN` 提供认证令牌。支持 `REMOTE_DB_ENABLED`、`REMOTE_DB_BASE_URL`、`REMOTE_DB_API_PREFIX` 和 `REMOTE_DB_HTTP_PROXY`。远端失效会报错，不降级到空本地库。强制更新文章要求远端服务升级到支持 PATCH 的本版本。

摘要使用独立 LLM API：配置 `llm.baseURL/apiKey/model/proxy` 或 `LLM_API_BASE_URL/LLM_API_KEY/LLM_API_MODEL`（代理为 `LLM_HTTP_PROXY`）。文本摘要可设为 `llm.model:"deepseek-flash"`、`llm.reasoningEffort:"low"`、`llm.maxTokens:8192`；当前部署已采用这组远程网关配置。不配置接口时仍可收藏正文，返回明确的摘要失败状态；`noSummary:true` 表示主动跳过。Codex 当前会话不会自动充当该 API。

视频没有可信转写时，使用独立的 `vision` 配置执行抽样画面 OCR 和视觉总结。默认模型为远程 `deepseek-flash`、推理强度为 `low`，网关、密钥和代理继承 `llm`，也可单独覆盖；配置 `vision` 不会修改文本摘要的 `llm.model`。最多抽取 12 帧，结果保留时间戳、原帖文字与各项内容来源，并说明抽样遗漏和 OCR 误差；视觉内容不称为语音转写。ASR 仍由 archive 自己的 Whisper 配置负责。详情与配置示例见 [视频采集](VIDEO-COLLECTION.md)。

浏览器 SDK 是可选依赖。`browser.serverUrl` 指向已有 JS Eyes 服务，`browser.modulePath` 或 `JS_EYES_MODULE_PATH` 可指定自定义 SDK；`browser.useBrowser:false` 可显式使用普通 HTTP 抓取。仅安装 SDK 不代表浏览器服务已连接。视频抓取可能还需要 yt-dlp、ffmpeg 等已有运行依赖。

Flomo 使用 `flomo.apiUrl` 或 `FLOMO_API_URL`／`FLOMO_WEBHOOK_URL`，且仅当调用传 `flomo:true` 才发送。飞书受信入队入口可通过 `flomo.defaultEnabled:true` 保存默认推送授权，单条 `flomo:false` 优先。不要把令牌、API key、Webhook 写入待分发插件。

## JSON CLI 与 MCP

CLI 输出一行 `{ok:true,data:...}` 或 `{ok:false,error:{code,message,retryable}}`，日志到 stderr，失败退出码为 1。完整工具参数见 `mcp/README.md`。

```sh
node cli/knowledge.js collect --path /absolute/notes.md --no-summary
node cli/knowledge.js collect --url https://example.com/article --no-summary --use-browser false
node cli/knowledge.js search --keyword MCP
node cli/knowledge.js get --id ARTICLE_ID --content-offset 0 --content-limit 12000
node cli/knowledge.js export --ids ID1,ID2 --format md --output-dir /absolute/exports
node cli/knowledge.js enqueue --path /absolute/notes.md --no-summary
node cli/knowledge.js job-status --id JOB_ID
```

搜索默认只返回摘要和来源；全文通过详情分页读取。Markdown/JSON 导出同一天重复调用会替换对应日期的导出文件；Prism 保持原增量行为。`force` 刷新抓取和已有记录；`forceSummary` 刷新摘要；总结失败不会抹掉旧摘要，返回警告说明其可能过时。

## 后台任务

定时批次模式配置 `worker.mode:"scheduled"`，并在准备完成后启用 `schedule.enabled`。检查队列或手动执行一个有限批次：

```sh
node cli/knowledge.js queue-status
node cli/knowledge.js queue-list --status pending
node cli/knowledge.js batch-list
node cli/batch.js --config /absolute/config.json
node adapters/longrun.mjs --config /absolute/config.json status knowledge-collection
```

`cli/batch.js` 是显式手动执行，不检查是否到点。自动运行使用 longrun wrapper；不是让模型循环处理链接。批次启动时冻结最多 `schedule.batchLimit` 条（默认 100），全局只有一个活动批次。失败任务下一批才重试；空队列不生成报告工单。终止后恢复原批次，新增链接不会混入。批次存档保留本轮结果，后续重试不会改写旧统计。

`schedule.notify:true` 且配置好项目飞书操作者时，非空批次通过短 Superagent 报告工单发送原生操作者私信。报告工单完成和消息送达是两个独立状态。视频通知优先采用已保存的完成结果；可信转写显示 `videoTask.status:succeeded`，无可信转写则保持 `videoTask.status:archived`，并用 `visualStatus:complete/failed` 区分视觉处理结果。视觉内容入库成功不改变“视频已归档、无可信转写”的事实。完成检查点同步这些状态，旧记录查询也可从匹配的完成结果推导状态，避免初始 `queued` 覆盖后续结果；历史批次快照仍保留当时状态。组内原接单回执仍走原通道，批次汇总默认不群发。

报告状态通过 longrun 的通用 `reconcile` 路由核对：文件事件加快响应，组件的独立周期检查补偿遗漏。Collector 不运行另一条轮询循环，也不读取组件私有数据库；读取使用公共观察会话。适配器要求 longrun 的 reconciliation/partial-results v1 能力，不支持的绑定会明确拒绝启动 watcher。

常规核对只处理尚未终结的报告回执，每页最多 50 条，在完整回执操作之间按 2 秒协作预算让出；后续页从游标继续，单项读取失败不会挡住其他报告。`complete:false` 表示尚有后续页或检查失败，不代表采集任务失败。启动、30 分钟 tick 和显式 collect 才发现历史已完成批次中漏建的回执；批次提交后、回执建立前崩溃的缺口仍由这些恢复入口补齐。报告引用不确定时只找回唯一的原工单，不自动重发；明确变更的工单绑定标为 `ticket_changed`，缺少身份信息则保留原状态等待重查。

状态核对不会开采集批次、重转写或重发 Flomo。业务配置继续为 `schedule.intervalMinutes=30`，本项目原生 tick 间隔继续为 1800 秒；暂停采集后，在途报告仍可收尾。`ticket_completed` 只表示报告工单完成，飞书实际送达需要另查 Superagent 的通知回执。

以下为兼容的持续消费模式（`worker.mode:"continuous"`）；定时模式会拒绝启动此 worker：

```sh
node cli/worker.js --config /absolute/config.json
node cli/worker.js --config /absolute/config.json --once
```

worker 是前台进程，默认串行领取任务。`--once` 最多处理一个当前可领取任务；多个任务应持续运行 worker。SIGINT/SIGTERM 等当前采集结束后退出，强制结束则等待租约到期恢复。不会自动安装系统常驻服务。

采集任务状态为 `pending → running → succeeded`，可重试失败进入 `retry_wait`，超过次数或不可重试错误进入 `failed`。关联的视频任务另有 `archived` 终态（视频已归档、无可信转写）；采集成功可来自已标注来源的 OCR 和视觉总结，视觉失败也保留此归档状态与原因。迁移中无法确定的任务进入 `needs_review`；显式取消保留为 `cancelled`。同一活动目标排重，`force:true` 创建独立任务。`enqueue-many` 使用稳定 `requestId` 保证整条消息重放返回原回执，即使原任务已经完成。多 worker 使用 SQLite 原子领取和租约避免重复领取。配置 `worker.maxAttempts` 默认 3（首次也计入），`leaseMs` 默认 30000，`pollMs` 默认 1000，`retryBaseMs` 默认 2000。

文章保存后先持久化检查点，再执行 Flomo。只有 HTTP 2xx 且业务响应 `code:0` 才确认成功，队列结果的 `flomoReceipt` 保存 HTTP 状态、业务码、回执时间以及响应中可用的消息和 memo ID，不保存完整响应或凭据。发送前持久化意图；发送过程崩溃、非零业务码或无法确认的响应会保留 `flomoStatus:uncertain`，不会自动重发。需要先人工核对 Flomo。标签、备注和自动标签来源标记保留在任务及批次快照中；本次迁移不新增文章标签字段或自动打标模型。

## 升级与故障处理

升级流程：停止本项目旧消费入口 → 更新代码／替换源插件 → 构建并 setup → 从实际 marketplace 重新安装 → 在新会话启用，按原模式恢复 worker 或 longrun 服务。插件缓存可替换，数据目录保持独立。OpenClaw JSONL 通过显式迁移工具导入，原文件和迁移快照保留；不要同时运行两套消费器。新队列产生写入后的回退需要核对新事实，不能直接恢复旧 JSONL 重跑。

`doctor` 返回数据库可用性、路径、LLM 是否配置、SDK 是否安装和 worker 心跳，不输出密钥。SDK 检查不建立浏览器连接；浏览器运行可用性以实际抓取结果为准。`AUTH_FAILED` 检查令牌；`BROWSER_UNAVAILABLE` 检查 SDK／服务；`CONFIG_INVALID` 检查配置；摘要失败查看返回的 `warnings`。

测试覆盖旧 API、远端 PATCH、本地文档和 HTTP 抓取、LLM 隔离、MCP 子进程、任务竞争与崩溃恢复。发布前运行 `npm test`，按 `VALIDATION.md` 复核实际安装与 Codex 验收记录。

通用 `chat` / `chatMessages` 会将 `reasoningEffort` 转为 API 的 `reasoning_effort`；具体档位取决于所连网关与模型。需为推理和最终输出预留足够 token，截断结果会明确失败。视觉结果按媒体内容、模型、推理强度、抽帧方案及原帖来源缓存；`force` 可重新分析画面，`forceSummary` 只刷新文本摘要。切换模型或查询旧记录不会自动重写历史摘要、旧批次或 Flomo 回执。
