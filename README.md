# 飞书个人助理

基于 DeepSeek Harness 的飞书个人助理，支持文字与实时语音交互、多会话管理和后台任务执行，包含语音消息及会议语音接入。

## 目录

- `deepseek-harness/`：上游核心仓库，以 Git 子模块固定版本。
- `feishu-extension/`：飞书长连接、消息卡片、会话与会议集成。
- `voice-core/`：共享语音连接、任务队列与 Harness 客户端。
- `voice-extension/`、`voice-gateway/`、`live-voice/`：语音扩展与历史实验入口。
- `runtime/`：运行环境的依赖清单和锁文件。
- `agent-bin/`：本地工具适配脚本。
- `outputs/*.command`：本地启动入口。

## 获取与安装依赖

克隆时使用 `git clone --recurse-submodules https://github.com/niutonton/feishu-personal-assistant.git`。已克隆的仓库可以运行 `git submodule update --init --recursive`。

共享语音模块要求 Node.js 24 或更新版本。运行依赖可以按锁文件安装：

```bash
npm ci --prefix runtime
npm ci --prefix feishu-extension
npm ci --prefix voice-gateway
```

核心仓库的构建与开发步骤见 `deepseek-harness/AGENTS.md`。

## 本地配置

这份仓库保存源码与启动脚本。本机的凭据、授权、会话、日志、调试材料及导出文件不提交到 Git。

运行前需要自行配置 `work/feishu-bot.local.json`、`work/voice-provider.local.json`、Harness 的 `feishu-bot` profile 和工具授权。将 `feishu-extension/config/feishu.patch.example.yml` 复制为 `feishu.patch.yml` 并填写本机路径和身份配置；示例的空白名单会拒绝所有用户。飞书配置项及控制台接入步骤见 `feishu-extension/README.md`；共享连接配置见 `voice-core/README.md`。

启动脚本依赖本机工具、授权目录及 profile；`agent-bin/lark-cli` 中的工具路径、启动脚本中的用户 profile 和 `feishu-extension/config/feishu.patch.yml` 需要按部署机器核对。源码上传完成不代表新机器已完成部署。

正式入口为 `outputs/start-feishu-bot.command`，启动飞书聊天与会议语音服务，端口为 3082。历史实验入口的说明可能对应较早的架构，请以正式飞书扩展的说明为准。
