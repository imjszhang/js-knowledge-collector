# 多平台视频采集

本项目负责接单、每 30 分钟冻结一批、知识入库、Flomo 和飞书批次通知；`yt-study-archive` 负责视频归档、字幕和语音转写。两个项目有各自的持久化队列，通过本地 JSON CLI 交接，不共用数据库，不把耗时下载放在飞书工单里。

## 来源与内容边界

- 自动识别单条 YouTube、B站（含 b23）、视频号，以及常见抖音、TikTok、快手、Vimeo、Dailymotion 视频链接、视频直链。
- X 普通帖子仍走网页提取；发现视频媒体、链接包含 `/video/` 或明确指定 `video:true` 时进入视频流程。
- 其他视频站可以显式传 `video:true`，实际能否下载取决于 yt-dlp 对该来源的支持和登录条件。不会承诺所有网站可用。
- 本地 `mp4/webm/mkv/mov` 可由本机 CLI/MCP 入队；飞书入口仍只接受 HTTP(S) 链接，不接受远端消息指定本地路径。
- 优先复用字幕，无字幕时使用 archive 配置的 Whisper。无有效文本不能把视频简介当成视频正文入库。
- 本阶段不分析画面，不做 OCR、抽帧理解或视觉摘要。无语音且无字幕的视频会明确失败。
- 视频号依赖已有下载器、已登录微信及兼容窗口连接；连接不可用时保留等待状态。

## 安装与配置

两个仓库分别安装锁定依赖。collector 配置示例（路径替换为实际路径）：

```json
{
  "worker": { "mode": "scheduled" },
  "schedule": { "enabled": true, "notify": true, "intervalMinutes": 30 },
  "videoArchive": {
    "enabled": true,
    "repoPath": "/absolute/yt-study-archive",
    "dataDir": "/absolute/archive-data",
    "language": "zh",
    "timeoutMs": 15000
  }
}
```

如果 archive 使用自定义配置文件，另填 `videoArchive.configPath`；可通过 `nodePath` 固定 Node 可执行文件。archive 的下载代理、cookies、视频号连接及 Whisper 地址/凭证保留在 archive 自己的配置中。配置含凭证时不提交 Git。当前部署沿用中文转写 `language: "zh"`；英文等可设为 `en` 等明确语言。`auto` 会省略语言参数，是否自动检测取决于 ASR 后端；当前本机 Whisper 后端省略时仍默认中文，不能当作多语言自动检测。

archive 需要持续运行准备任务的 worker（原下载 worker 不负责转写）：

```bash
cd /absolute/yt-study-archive
node cli/yt.js prepare-worker --json --data-dir /absolute/archive-data
```

macOS 可安装每个资料库独立的 LaunchAgent；安装不启动任务：

```bash
node scripts/prepare-service.mjs install --data-dir /absolute/archive-data
node scripts/prepare-service.mjs start --data-dir /absolute/archive-data
node scripts/prepare-service.mjs status --data-dir /absolute/archive-data
# 停止或移除：stop / uninstall，使用相同 --data-dir 和 --config
```

有自定义配置时，安装时同时传 `--config /absolute/archive-config.json`，与 collector 指向一致。在其他系统由服务管理器托管 `prepare-worker`。archive worker 持续处理已提交视频；collector 的提交、检查及入库仍按 30 分钟批次进行。

macOS 首次由后台 Node 读取下载器保存的视频时，可能弹出访问“下载”文件夹的授权请求。需要操作者在系统弹窗允许；未授权时可能表现为下载已经完成、归档仍等待。保留原任务并完成系统授权，无需重复发送链接。

## 使用与状态

飞书私聊照常发送视频链接即可。非自动识别来源可明确说“采集这个视频”，接单端会保存 `video:true`。本机示例：

```bash
node cli/knowledge.js enqueue 'https://example.com/video-page' --video
node cli/knowledge.js enqueue /absolute/clip.mp4
node cli/knowledge.js job-status JOB_ID
```

业务状态：

1. `pending`：等待下一批。
2. `retry_wait` + `stage: waiting_video`：已交给 archive，`videoTask.taskId` 是持久化关联；此等待不消耗失败额度。
3. archive 完成后，下一个批次取回正文，走原摘要、入库和 Flomo 检查点。
4. 真正失败保留错误；Flomo 仅在 HTTP 2xx 且业务码 `code:0` 时确认成功。`result.flomoReceipt` 保存 HTTP 状态、业务码、回执时间及可用的消息/memo ID；非零业务码、无效响应或发送中断保留不确定状态，不自动重发。

批次可以完成且仍有视频处理中。通知区分 `waiting`、成功、失败和真正的重试，不能把“已提交视频任务”报告成“采集完成”。完成时同步 `videoTask.status:succeeded`，通知优先采用已保存的转写结果；旧记录可依据匹配任务 ID 的完成结果展示当前状态，不再沿用初始 `queued`。批次快照保留当时状态，后续批次再报告完成结果，不改写历史等待记录。新链接和等待中的视频都由后续冻结批次领取，不在同一批内循环等待。

archive 查询：

```bash
node cli/yt.js prepare-status TASK_ID --json
```

取消 collector 等待任务会停止后续入库和推送，但不删除 archive 资料，也不强行中止其他使用者可能共享的下载。重复提交复用 archive 任务/媒体；collector `force` 不等于强制重新下载视频。需要修复 archive 终态失败时，先修复来源条件，再用 archive 的 `prepare SOURCE --force --json` 重置该来源对应任务（保留同样的语言/画质参数），然后通过已有队列管理恢复采集任务。

知识正文保留转写及归档 ID/来源；结构化时间戳片段存放于采集缓存和 archive 转写文件。大视频留在 archive，不复制进知识库或 Flomo。
