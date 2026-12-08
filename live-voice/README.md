# 原生语音独立验证入口

地址：<http://127.0.0.1:3084/>。豆包全双工 3.0 负责实时听说，DeepSeek Harness 的 `live-query` preset 负责真实只读查询和后台分析。

## 启动

先保持原有 3082 Harness 服务运行，再双击 `outputs/start-live-voice.command`。
或者在项目根目录执行：

```sh
node live-voice/src/server.mjs
```

本工程复用 `runtime/node_modules/ws`，无需重新安装依赖。需 Node.js 24。
服务仅监听 `127.0.0.1:3084`；必须使用该地址访问，不能改成 `localhost`。
保持启动终端开启；Ctrl+C 结束独立服务。

## 体验

1. 点击“开始通话”，允许麦克风，建议戴耳机。
2. 先闲聊，再说：“帮我搜索 AD1010 相关文档，给出来源链接。”
3. 任务分析期间继续说话，观察后台任务和字幕。
4. 点击“停止播报”，确认后台任务仍继续。也可用真人插话检验停说响应。
5. 文字输入“总结刚才的讨论”；完成后可继续语音问结果。
6. 挂断再拨号延续当前记录；“新建会话”创建空上下文。

旧会话记录仍保存在本机，当前入口没有历史列表切换。
后台结果在任务卡片中展开，保留原始 Markdown 文本，HTTPS 链接可点击；语音模型根据事实生成简短口语。
任务卡片显示实际调用的查询工具。授权失效或查询失败显示“查询未成功”，不再等同于“已完成”。
后台页签会自动静音，返回后手动点击“恢复麦克风”。单次连接最多 30 分钟。

## 与正式入口的关系

- 3084 是独立实验入口；飞书正式语音已接入 3083，详见 `outputs/飞书原生语音正式接入验证.md`。
- 3084 的记录保存在独立状态文件中，不与飞书正式会话互通。

## 边界

- 后台只开放 `search_documents`、`read_document`、`read_agenda`，使用本机 `lark-cli --profile niuxiaoteng-avatar --as user` 的身份和现有权限；没有任意 Shell、写文件、发送消息、创建日程工具。
- 文档搜索每页5条、关键词最多30字，可分页；只读取飞书 docx/wiki HTTPS 链接，日程单次最多31天。大结果会明确标注截断。
- 已有无工具会话在下一次提交任务时切换到新 Harness 会话，保留页面字幕和任务结果，注入最近共享上下文，不重做历史任务。
- 停止播报不会取消后台任务；本阶段没有取消后台执行功能。
- 音频不落盘，字幕与结果持久化到 `work/live-voice/state.json`；测试生成的合成音频例外。
- 长期语音 key 与 Harness 登录凭据只在服务端读取，不进入前端。
- 字幕标记为“生成”，播放单独统计时长，尚不提供逐词的已听范围。
- 上游断线需重新点击开始通话；恢复上下文不会重放已执行任务。
- 服务重启或结果不确定时将任务标记为待核对，禁止自动重做；新建会话可继续验证。

## 验证

```sh
node --test live-voice/tests/*.test.mjs
node live-voice/probe-doubao.mjs
node live-voice/smoke.mjs
node live-voice/smoke-query.mjs
```

`smoke.mjs` 会调用真实语音/后台服务并产生相应费用；只上传合成语音，不录制麦克风。
验证“文字记住口令 → 合成语音委派 → Harness 读取草案 → 豆包回传口令及结果并生成音频”。
输出 `work/live-voice-smoke.json`。真人插话、回声和连续听感另行验收。

`smoke-query.mjs` 验证实际文档工具调用、任务进行中停止播报、口令上下文及语音结果回传。
输出 `work/live-query-smoke.json`，分别记录 `transportPassed`（链路通过）和 `sourceQueryPassed`（真实数据查询成功）。
登录过期时，前者通过不代表后者通过；需要恢复授权后重新执行。

当前登录过期时，在宿主机终端执行（保持本机服务运行）：

```sh
lark-cli --profile niuxiaoteng-avatar auth login --domain docs,drive,calendar
```

完成扫码授权后重新提交查询；历史失败任务不会自动重做。

音频格式经真实输出验证：输入 PCM16 LE / 16kHz，20ms 一包；输出 float32 LE / 24kHz。
浏览器使用 AudioWorklet FIFO 和 120ms 首播缓冲，不在每个短语处重建播放器。
主线程暂存快速生成的音频，按 worklet 的实际消耗量补充，worklet 中最多待播 600ms。
两级缓存均随插话/停止播报清空；超过 180 秒的异常长回复只停止播报，不挂断通话。

后台委派先由豆包生成本次意图对应的 `acknowledgement`，通过独立流式 TTS 播放，再提交 Harness。
不得在等待 Function Calling 结果的原生会话中插入打招呼请求，否则可能扰乱后续回复。
首响统计见 `outputs/播放积压修复与快速回应验证.md`；当前尚未达到稳定一秒内起播。
