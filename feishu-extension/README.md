# Feishu Harness Bot

This Cordis extension connects a self-built Feishu bot to DeepSeek Harness over
Feishu's long connection. Each Feishu chat owns a persistent session catalog and
one current Harness session.
Private chats support both text and Feishu voice messages. Voice input is
transcribed by Doubao ASR, and the answer is returned as text plus Opus audio.

With `fastAckEnabled: true`, authorized incoming text/audio receives an `OK`
reaction immediately. For audio input only, a tool-free `deepseek-flash` call
(`reasoningEffort: off`) generates a short, intent-specific acknowledgement;
Doubao synthesizes it and the bot uploads/sends the Opus message before
admitting the background task. Text input receives text output, not audio.
Session/menu/cancel commands retain their dedicated handling.
The acknowledgement has an 8-second budget; on failure the task proceeds without
a canned replacement. Metrics are exposed in the authenticated
`/api/feishu/status` response, without message text or credentials.
Native Feishu audio messages follow the client's playback behavior; the bot
cannot force automatic playback. Reaction and audio upload permissions must be
available to the app. No synthetic test messages are sent automatically.

## Meeting-only entry points

Run `outputs/start-feishu-bot.command` to start the single 3082 Harness process
with Feishu chat and native meeting voice. `start-feishu-voice-call.command`
is a compatibility alias for the same launcher. The old 3080/3081/3084
launchers only print a retirement notice; no launcher starts the 3083 gateway.
The Feishu patch no longer mounts the browser voice plugin or `/api/voice/*`.

Shared audio and task modules now live in `voice-core/`. The launcher runs
`voice-core/scripts/prepare-harness-config.mjs` to write the private
`work/harness-connection.local.json` connection file. Formal meeting operation
no longer imports the retired lab/gateway directories or reads gateway config.
The client derives its RPC origin from the configured local launch URL;
`harnessConnectionUrl` optionally selects a different connection file.
Native task/history APIs and old-record delivery compatibility remain.
Enabling `nativeMeetingsEnabled` also installs the shared task/history service;
`nativeVoiceEnabled` remains available for legacy consumers.

Workbench links last seven days. Requesting a link after expiry issues and
persists a new token; the expired link remains invalid. Unexpired links are
reused without extending their original expiry.

## Safety defaults

- Private chats are accepted only from `allowedOpenIds`.
- Group messages are accepted only when the bot is mentioned. On an authorized
  mention, the bot reads a bounded window of recent group history, including
  messages sent by other apps, and marks that history as untrusted context.
- Unmentioned group messages never trigger processing or replies.
- An empty allowlist denies every user.
- Messages are deduplicated by Feishu `message_id`.
- Work is serialized per chat and submitted to Harness in `queue` mode.
- Voice and text messages share the same Harness session and queue.
- Voice resources are bounded by configured byte and duration limits.
- Audio conversion uses the project-local `ffmpeg-static` binary.
- Sessions use the `feishu` preset, which keeps standard coding tools but asks
  clarification questions as ordinary text instead of Web-only UI controls.
- Credentials are read from `work/feishu-bot.local.json` and never copied into
  the profile patch or state file.

## Feishu console setup

1. Enable the bot capability.
2. Grant permissions to receive private messages, receive group @ messages,
   read group history, and send/reply to messages.
3. Under Events and Callbacks, select long connection mode.
4. Subscribe to `im.message.receive_v1`. For session card buttons, also configure
   the callback `card.action.trigger` using long connection mode.
5. Publish the application version and include the test user in its availability.

## First authorization

Start the bot with `outputs/start-feishu-bot.command`, then send it a private
text message. With the default empty allowlist, the bot replies with your
`open_id` and stores it in `work/feishu-bot-state.local.json`.

Add that value to `allowedOpenIds` in `work/feishu-bot.local.json`:

```json
{
  "appId": "cli_xxx",
  "appSecret": "xxx",
  "allowedOpenIds": ["ou_xxx"]
}
```

Restart the bot. Normal text now enters the bound Harness session. Send `/new`
to create a fresh context while preserving the previous conversation in history.

## Session management

| Text sent to bot | Result |
| --- | --- |
| `新建对话` or `/new` | Create and select a new context |
| `历史会话` or `/sessions` | Paginated cards, newest first, current marker |
| `切换会话 1` or `/switch 1` | Resume the stable numbered conversation |
| `查看会话 1` or `/history 1` | Read user/assistant messages without switching |
| `历史会话 2` / `查看会话 1 2` | Read page two of list / transcript |

Configure floating menus with response action **send text**. Suggested layout:
`新建对话`, `历史会话`, and a `语音` submenu containing `语音通话` and
`新语音通话`. The two voice commands now return meeting instructions, without a
web link. Existing send-text menus remain compatible without a console change.
Menu and callback changes must be published in the Feishu console.
Text commands work without adding menus or subscribing to card callbacks.

State v4 stores `history[chatId]` in creation order and the private-chat owner
mapping used by meeting delegation; indices remain stable across
restarts and switches. First user text becomes the title. Migration imports only
the previously bound session; older sessions whose chat ownership was overwritten
are deliberately not discovered globally.

Admission is serialized per chat, but waiting for model completion is separate,
so switching/new-session/cancel commands remain available during execution.
Old tasks continue and their replies are labeled with the originating session.
An active meeting retains its original session binding. After selecting a new
session, remove and re-invite the bot to bind the meeting to that session.
Card callbacks verify the operator allowlist, chat binding, and session ownership.
History only contains user/assistant text, excluding tools and reasoning.

For meeting voice, use these private-chat commands or send-text menu items:

- `语音通话`, `/voice`, or `会议语音` selects the current context and explains how to invite the bot.
- `新语音通话` or `/voice-new` creates a fresh Harness session and returns the same meeting instructions.
- In a group, these commands direct the user to the private chat without creating a group voice session.

Meeting transcripts and responses are recorded in the native session history,
and background task results are delivered to the bound chat.

Native meeting voice uses the same current Harness session as the inviter's
private bot chat. The inviter-to-chat binding is learned from private messages;
single-owner deployments can also set `meetingOwnerOpenId` and `meetingChatId`.
When Magic Share starts or ends, the bot tracks the active `share_id` and Docx
or Wiki URL. A delegated request includes only the currently active shared
documents, and DeepSeek Harness reads the document before analyzing it. Screen
sharing pixels are not exposed by the meeting event API and are never described
as readable. A local PCM voice-activity detector opens the provider microphone
on speech and commits the turn after 500 ms of silence; delayed meeting
transcript events are metrics-only and cannot trigger or echo a response.
Acknowledgement PCM is forwarded as TTS chunks arrive instead of waiting for the
whole clip. Stopping speech clears meeting playback but does not cancel a queued
or running Harness task.

To use voice, send a voice message in the private bot chat. Feishu emits the
event only after recording is sent, so this is low-latency voice-message
interaction rather than a full-duplex phone call. The bot includes the
transcript in its text response and also sends synthesized audio.

## Local files

- Credentials: `work/feishu-bot.local.json` (mode `0600`)
- Voice provider credentials: `work/voice-provider.local.json`
- State: `work/feishu-bot-state.local.json` (mode `0600`)
- Log: `work/feishu-bot.log`
- Patch: `feishu-extension/config/feishu.patch.yml`

Run unit tests with:

```bash
npm test --prefix feishu-extension
```
