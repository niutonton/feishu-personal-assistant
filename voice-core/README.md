# 共享语音与后台任务模块

正式飞书聊天和会议直接引用 `voice-core/src/`，不再从网页语音实验目录导入实现。该目录依赖同级 `runtime/` 提供的 `ws`；使用 Node.js 24 或更新版本。

| 模块 | 职责 |
| --- | --- |
| `doubao-realtime.mjs` | 豆包实时语音连接、事件和委派说明 |
| `doubao-audio.mjs` | ASR/TTS 与语音配置读取 |
| `markdown-speech.mjs`、`errors.mjs` | 朗读文本转换、公共错误类型 |
| `coordinator.mjs` | 持久化记录、任务队列、恢复与结果跟踪 |
| `harness.mjs` | Harness 登录、提交任务及查询结果 |

正式启动器运行 `scripts/prepare-harness-config.mjs`，从本机启动日志生成 `work/harness-connection.local.json`（权限 0600，原子替换）。该文件仅保存后台登录 URL，不包含网页网关签名配置。Harness 客户端由登录 URL 推导 RPC 地址，允许本机 `127.0.0.1` 上的 HTTP/HTTPS 地址；正式启动端口仍为 3082。`installNative` 可通过 `harnessConnectionUrl` 指定其他连接配置文件。

会议开启时自动安装共享任务能力，无需依赖 `nativeVoiceEnabled` 开关。历史会话、任务状态和语音提供商凭据的路径保持原样。

旧 `live-voice/` 和 `voice-extension/` 路径保留转导出兼容入口；实验用 Harness 适配器显式保留原网关配置和 `live-query` 新建会话参数。正式部署仍须包含 `feishu-extension/`、`voice-core/`、`runtime/`、启动器、实际工具运行环境以及持久化数据。旧实验目录暂不删除。

验证：`npm test --prefix voice-core`，并运行飞书、语音扩展、实验语音和旧网关各自的测试。新增的连接测试使用模拟请求，不调用真实模型或飞书。
