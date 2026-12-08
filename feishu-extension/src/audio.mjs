import { spawn } from 'node:child_process';
import ffmpegPath from 'ffmpeg-static';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function readBoundedStream(stream, maxBytes) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > maxBytes) throw new Error('AUDIO_TOO_LARGE');
    chunks.push(bytes);
  }
  return Buffer.concat(chunks, size);
}

export function transcode(input, args, { timeoutMs = 45000, maxOutputBytes = 20_000_000 } = {}) {
  if (!ffmpegPath) return Promise.reject(new Error('FFMPEG_UNAVAILABLE'));
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath, ['-hide_banner', '-loglevel', 'error', ...args], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const output = [];
    const errors = [];
    let outputBytes = 0;
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value);
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(new Error('AUDIO_CONVERSION_TIMEOUT'));
    }, timeoutMs);
    timer.unref?.();
    child.stdout.on('data', chunk => {
      outputBytes += chunk.length;
      if (outputBytes > maxOutputBytes) {
        child.kill('SIGKILL');
        finish(new Error('AUDIO_TOO_LARGE'));
        return;
      }
      output.push(chunk);
    });
    child.stderr.on('data', chunk => {
      if (errors.reduce((total, item) => total + item.length, 0) < 8192) errors.push(chunk);
    });
    child.on('error', error => finish(error));
    child.on('close', code => {
      if (code !== 0) {
        const detail = Buffer.concat(errors).toString('utf8').trim().slice(-500);
        finish(new Error(detail ? `AUDIO_CONVERSION_FAILED: ${detail}` : 'AUDIO_CONVERSION_FAILED'));
        return;
      }
      finish(undefined, Buffer.concat(output, outputBytes));
    });
    child.stdin.on('error', error => {
      if (error.code !== 'EPIPE') finish(error);
    });
    child.stdin.end(input);
  });
}

export function opusToPcm(opus, maxOutputBytes) {
  return transcode(opus, [
    '-i', 'pipe:0',
    '-vn',
    '-f', 's16le',
    '-acodec', 'pcm_s16le',
    '-ar', '16000',
    '-ac', '1',
    'pipe:1',
  ], { maxOutputBytes });
}

export function pcmToOpus(pcm) {
  return transcode(pcm, [
    '-f', 's16le',
    '-ar', '24000',
    '-ac', '1',
    '-i', 'pipe:0',
    '-vn',
    '-c:a', 'libopus',
    '-application', 'voip',
    '-b:a', '32k',
    '-vbr', 'on',
    '-f', 'opus',
    'pipe:1',
  ]);
}

async function pushWithBackpressure(audio, id, bytes) {
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      return audio.push(id, bytes);
    } catch (error) {
      if (error?.code !== 'AUDIO_BACKPRESSURE') throw error;
      await sleep(10);
    }
  }
  throw new Error('ASR_BACKPRESSURE_TIMEOUT');
}

export async function transcribePcm(audio, id, pcm) {
  await audio.open(id);
  const finalTexts = [];
  let interim = '';
  const consume = result => {
    if (result?.interim?.trim()) interim = result.interim.trim();
    for (const event of result?.events ?? []) {
      if (event?.text?.trim()) finalTexts.push(event.text.trim());
    }
  };
  try {
    for (let offset = 0; offset < pcm.length; offset += 6400) {
      consume(await pushWithBackpressure(audio, id, pcm.subarray(offset, offset + 6400)));
    }
    const silence = Buffer.alloc(32000);
    for (let offset = 0; offset < silence.length; offset += 6400) {
      consume(await pushWithBackpressure(audio, id, silence.subarray(offset, offset + 6400)));
      await sleep(20);
    }
    for (let attempt = 0; attempt < 8; attempt++) {
      await sleep(250);
      consume(await pushWithBackpressure(audio, id, Buffer.alloc(0)));
      if (finalTexts.length && attempt >= 2) break;
    }
    const finalText = finalTexts.join('').trim();
    const text = interim.length >= finalText.length ? interim : finalText;
    if (!text) throw new Error('ASR_EMPTY_RESULT');
    return text;
  } finally {
    audio.close(id);
  }
}

export async function streamTtsPcm(response, onChunk, maxBytes = 20_000_000) {
  if (!response.body) throw new Error('TTS_EMPTY_RESPONSE');
  const decoder = new TextDecoder();
  let pending = '';
  let size = 0;
  let succeeded = false;
  const consume = line => {
    if (!line.trim()) return;
    const item = JSON.parse(line);
    // #region debug-point A:voice-missing-replies-tts
    if (process.env.DEBUG_SESSION_ID === 'voice-missing-replies' && item.code !== 0) void fetch(process.env.DEBUG_SERVER_URL, { method: 'POST', body: JSON.stringify({ sessionId: process.env.DEBUG_SESSION_ID, runId: process.env.DEBUG_RUN_ID ?? 'pre-fix', hypothesisId: 'A', location: 'audio:streamTtsPcm', msg: '[DEBUG] TTS terminal status', data: { code: item.code, message: String(item.message ?? '').slice(0, 250), bytes: size }, ts: Date.now() }) }).catch(() => {});
    // #endregion
    if (item.code === 20000000) {
      succeeded = true;
      return;
    }
    if (item.code !== 0) throw new Error('TTS_PROVIDER_ERROR');
    if (typeof item.data !== 'string' || !item.data) return;
    const bytes = Buffer.from(item.data, 'base64');
    size += bytes.length;
    if (size > maxBytes) throw new Error('AUDIO_TOO_LARGE');
    onChunk(bytes);
  };
  for await (const chunk of response.body) {
    pending += decoder.decode(chunk, { stream: true });
    let newline;
    while ((newline = pending.indexOf('\n')) >= 0) {
      consume(pending.slice(0, newline));
      pending = pending.slice(newline + 1);
    }
    if (pending.length > 2_000_000) throw new Error('TTS_FRAME_TOO_LARGE');
  }
  pending += decoder.decode();
  consume(pending);
  if (!succeeded || !size) throw new Error('TTS_INCOMPLETE');
  return size;
}

export async function readTtsPcm(response, maxBytes = 20_000_000) {
  const chunks = [];
  const size = await streamTtsPcm(response, chunk => chunks.push(chunk), maxBytes);
  return Buffer.concat(chunks, size);
}

export function pcmDurationMs(pcm, sampleRate = 24000) {
  return Math.ceil((pcm.length / 2 / sampleRate) * 1000);
}
