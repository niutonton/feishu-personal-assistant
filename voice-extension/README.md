# Harness voice extension

Opt-in, out-of-tree Cordis plugin for DeepSeek Harness 0.1.5-rc.2. Upstream source is unchanged. The installed runtime supplies `ws` and `@deepseek-ai/dsh-llm`; this extension expects the sibling `runtime/` installation.

## Run and configuration

Load `config/voice.patch.yml` with the `voice-dev` dsh profile. Open the original Harness `/` page after authentication, select a chat, and use Start voice above the composer. `/api/voice` remains the developer test page. The overlay selects the task workspace, foreground provider/model, and absolute `providerConfig` file. The private JSON file contains `provider: "doubao"`, `apiKey`, and optional `speaker` (default `zh_female_vv_uranus_bigtts`). Keep this file outside the source package. Credentials remain on the server and are sent only to Doubao's official speech endpoint.

The audio adapter uses ASR 2.0 (`volc.seedasr.sauc.duration`) and TTS 2.0 (`seed-tts-2.0`). Foreground reasoning uses the injected Harness LLM service and its existing credentials, with a separate bounded conversation history. The public capability endpoint reports configuration presence, not provider health.

## Behavior

- Browser AudioWorklet captures microphone audio, resamples to 16 kHz PCM and sends 200 ms frames through authenticated Harness HTTP routes. The host maintains the upstream ASR WebSocket and deduplicates final utterances.
- Foreground dialogue returns validated intents. Only final transcripts reach task control. Task generation checks prevent stale cancellations; request ids deduplicate task dispatch.
- Replies are generated as a short complete text, then TTS PCM streams to Web Audio playback. This is not token-by-token LLM-to-TTS synthesis; first-response latency still includes the foreground model call.
- Outside playback, speech-start detection aborts foreground reasoning. During playback, interruption waits for a finalized non-echo transcript; matching fragments of the current reply are filtered through a 2.5-second playback tail. This conservative guard adds ASR endpointing latency to barge-in and is not full acoustic echo cancellation. Explicit stop commands remain actionable. Interruption clears scheduled playback. This does not cancel the background task. Explicit task cancellation clears both background queues.
- Background completion is polled and announced while the foreground is idle. Passive announcements cannot dispatch tools or tasks.
- Ending voice releases the microphone and provider connection but lets background work continue.
- One minute without detected speech (while not playing) or a ten-minute voice session disconnects automatically. Server-side abandoned audio connections expire after 15 seconds without frames. These bounds are not monetary budget caps.

## Validation

`npm test`: 24 tests, including barge-in stale-output guards, passive-announcement task isolation, provider frame parsing and cancellation safety.

`node tests/loader-smoke.mjs`: live authenticated Loader integration; existing-session binding, duplicate binding rejection, real read-only task, duplicate dispatch prevention, queue clearing, cancellation, and stale cancellation rejection.

Live Doubao tests synthesized a short sentence and recognized the same sentence. The same round trip passed through the authenticated HTTP proxy with 55 streamed chunks. Real foreground DeepSeek tests separated ordinary chat from stop-output. The user confirmed real microphone recognition and audible replies in the browser.

## Remaining limitations

Microphone echo cancellation and the simple energy threshold depend on the device and browser; spoken interruption, task completion speech and long conversations still need interactive acceptance testing. No automatic audio reconnection, persistent foreground history, or voice-based permission/approval flow yet. Background tool approvals still use the original Harness UI. The native client registers through `conversation.input.dock` without modifying upstream UI code. Voice binds the selected existing session and its workspace; switching sessions ends the voice connection. Task prompts and results use the original persistent timeline. Ordinary voice chat captions remain in the dock and are not persisted; foreground dialogue does not yet load prior text-chat history. Server restart invalidates voice bindings. The audio/dialogue provider interfaces remain replaceable (`src/contracts.d.ts`).

## Native voice input (updated)

The original UI now uses `public/native-session.mjs`: every finalized non-echo utterance is sent unchanged through the native session prompt, including greetings and questions. No foreground intent classifier is involved in this mode. Messages and assistant answers persist in the main conversation; the separate caption history is removed. While a task runs, new messages queue for the next turn. Assistant text events are polled and spoken in chunks; tool payloads and reasoning are not spoken. Playback interruption does not cancel an in-flight native turn. The standalone developer page retains the older foreground workflow.

## Streaming speech update

Native voice consumes agent/assistant-stream text-delta events, emits sentence chunks before message settlement, and flushes the final remainder. Reasoning and tool deltas are excluded. Long unpunctuated text is split at 120 characters. Client checks for chunks every 200 ms and speaks them in order. Interruption drops queued chunks and mutes the current attempt; a new attempt can speak again. This is sentence-streaming with a separate TTS request per chunk, so synthesis latency and inter-sentence gaps remain.
