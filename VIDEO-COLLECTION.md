# 多平台视频采集

本项目负责接单、每 30 分钟冻结一批、知识入库、Flomo 和飞书批次通知；`yt-study-archive` 负责视频归档、字幕和语音转写。两个项目有各自的持久化队列，通过本地 JSON CLI 交接，不共用数据库，不把耗时下载放在飞书工单里。

## 来源与内容边界

- 自动识别单条 YouTube、B站（含 b23）、视频号，以及常见抖音、TikTok、快手、Vimeo、Dailymotion 视频链接、视频直链。
- X 普通帖子仍走网页提取；发现视频媒体、链接包含 `/video/` 或明确指定 `video:true` 时进入视频流程。
- 小红书 `xiaohongshu.com` 视频笔记（链接含 `type=video` 或抓取到视频媒体）以及 `xhslink.cn` 短链自动展开识别进入视频流程；普通小红书图文笔记仍走网页提取。
- 抖音视频链接（`douyin.com/video/...`、`share/video/...`、`iesdouyin.com/share/video/...`、`modal_id=...` 及 `v.douyin.com` 短链）会自动展开并规范化为 `https://www.douyin.com/video/<id>` 交给 `yt-dlp`；实际下载依赖 `yt-study-archive` 配置浏览器中有效的新鲜抖音 cookies。
- 其他视频站可以显式传 `video:true`，实际能否下载取决于 yt-dlp 对该来源的支持和登录条件。不会承诺所有网站可用。
- 本地 `mp4/webm/mkv/mov` 可由本机 CLI/MCP 入队；飞书入口仍只接受 HTTP(S) 链接，不接受远端消息指定本地路径。
- 优先复用字幕，无字幕时使用 archive 配置的 Whisper。媒体下载成功，但没有语音、没有可用分段或转写可信度不足时，archive 返回独立终态 `archived`，含义为“视频已归档、无可信转写”；正文及语音分段为空，保留具体转写原因。下载故障、转写服务不可用或质量证据无法验证仍按原错误处理。
- Collector 收到上述终态后，用远程视觉接口对抽样画面执行 OCR 和视觉总结，再走摘要及入库。原帖文字原样保留，单独标注为作者提供的来源资料；OCR、模型视觉总结与字幕／语音转写分别标明来源，不能相互冒充。
- 视频号依赖已有下载器、已登录微信及兼容窗口连接；连接不可用时保留等待状态。

## 安装与配置

两个仓库分别安装锁定依赖。collector 配置示例（路径替换为实际路径）：

```json
{
  "worker": { "mode": "scheduled" },
  "schedule": { "enabled": true, "notify": true, "intervalMinutes": 30 },
  "llm": {
    "baseURL": "https://gateway.example/v1",
    "model": "deepseek-flash",
    "reasoningEffort": "low",
    "maxTokens": 8192
  },
  "vision": {
    "model": "deepseek-flash",
    "reasoningEffort": "low",
    "maxTokens": 8192,
    "maxFrames": 12
  },
  "videoArchive": {
    "enabled": true,
    "repoPath": "/absolute/yt-study-archive",
    "dataDir": "/absolute/archive-data",
    "language": "zh",
    "timeoutMs": 15000
  }
}
```

将 `llm.baseURL` 替换为实际远程网关，并通过 `LLM_API_KEY` 或私有配置提供密钥。`llm` 用于文本摘要，`vision` 用于图片输入的 OCR／视觉总结；两者分别选择模型和推理强度。`vision` 默认继承 `llm` 的网关、密钥及代理，也可覆盖 `vision.baseURL/apiKey/proxy`，默认模型为 `deepseek-flash`、推理强度为 `low`。当前部署的文本摘要也已改为远程 `deepseek-flash` / `low` / `maxTokens:8192`。配置 `vision.enabled:false` 会明确报告视觉未启用，并保留已归档事实。此配置不替换 ASR。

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
3. archive 返回 `succeeded` 时，下一个批次取回可信转写；返回 `archived` 时，保留“视频已归档、无可信转写”并执行 OCR／视觉总结。可用内容随后走摘要、入库和 Flomo 检查点。
4. 视觉完成记录 `videoTask.visualStatus:complete`，其 `videoTask.status` 仍为 `archived`。视觉处理失败记录 `visualStatus:failed`，保留 archive 任务 ID、视频 ID、归档状态与错误；采集任务按错误是否可重试进入重试或失败，不删除视频，也不把原帖简介当作转写成功。
5. 真正失败保留错误；Flomo 仅在 HTTP 2xx 且业务码 `code:0` 时确认成功。`result.flomoReceipt` 保存 HTTP 状态、业务码、回执时间及可用的消息/memo ID；非零业务码、无效响应或发送中断保留不确定状态，不自动重发。

批次可以完成且仍有视频处理中。通知区分 `waiting`、成功、失败和真正的重试，不能把“已提交视频任务”报告成“采集完成”。完成时同步 `videoTask.status:succeeded` 或 `archived` 及相应视觉状态，通知优先采用已保存结果；旧记录可依据匹配任务 ID 的完成结果展示当前状态，不再沿用初始 `queued`。`archiveStatus:archived` 表示媒体已归档；还需结合 `transcriptStatus:unavailable` 才能判断无可信转写，可信转写的 `transcriptStatus` 为 `available`。批次快照保留当时状态，后续批次再报告完成结果，不改写历史等待或失败记录。新链接和等待中的视频都由后续冻结批次领取，不在同一批内循环等待。

archive 查询：

```bash
node cli/yt.js prepare-status TASK_ID --json
```

取消 collector 等待任务会停止后续入库和推送，但不删除 archive 资料，也不强行中止其他使用者可能共享的下载。重复提交复用 archive 任务和媒体；`archived` 是终态，查询或重复提交不会自动重跑转写。collector 的 `force` 可刷新采集内容并跳过视觉缓存，不等于强制重新下载或重跑 ASR；`forceSummary` 只刷新文本摘要。需要重新评估 archive 的失败或 `archived` 终态时，先修复来源条件，再用 archive 的 `prepare SOURCE --force --json` 重置同一任务（保留相同语言／画质参数），然后通过已有队列管理恢复采集。读取旧状态不会迁移或改写旧失败任务。

## OCR、视觉总结与来源记录

视觉流程使用本机 ffprobe／ffmpeg 读取归档并抽取画面，将图片交给远程 `vision` 接口。`vision.maxFrames` 可设为 1–12，默认最多 12 帧，短视频会减少帧数。画面在整段时长中均匀抽样并保留实际采样时间戳；这不是逐帧分析，可能遗漏帧间出现的文字、动作和短暂场景。OCR 可能有误，没有清晰文字时会保留“未识别出清晰文字”的结果；视觉总结只依据可见画面，不据此推断声音、旁白、作者意图或画面外事实。

原帖文字优先使用 archive 保存的平台原文：先取 `originalPost.text`，再取 `description`；两者均缺失时才回退到初次网页提取或其缓存，避免网页翻译覆盖平台原文。原始文本不经模型改写。正文分列“原帖文字”“画面文字识别”“视觉总结”“画面观察”及局限说明。结构化采集记录保存 `original_post`、`content_sources`、`visual_analysis`、`video_archive` 和空的 `transcript_segments`；原帖来源标为 `web-post` 或 `platform-description`，OCR 和视觉总结另带模型、媒体 SHA256、生成时间与对应帧时间戳。可信字幕／语音路径仍保存转写和结构化语音分段。

视觉缓存保存在 collector 工作目录的 `video-vision` 下，绑定媒体 SHA256、模型、推理强度、网关标识、抽帧方案、原帖文字和来源；命中缓存可复用结果，失效或无效缓存重新分析。摘要有独立缓存，模型切换不会自动重生成已保存摘要。显式重跑产生新结果，旧批次快照及已确认的 Flomo 回执保持原事实，不因模型或状态升级重发。大视频留在 archive，不复制进知识库或 Flomo。
