import fs from 'node:fs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
const url = fs.readFileSync('work/voice-server.log', 'utf8').match(/http:\/\/127\.0\.0\.1:3081\/\?token=\S+/)[0];
const origin = new URL(url).origin;
const unauth = await fetch(origin + '/api/voice/capabilities');
assert.equal(unauth.status, 401);
const login = await fetch(url, { redirect: 'manual' });
const cookie = login.headers.get('set-cookie').split(';')[0];
async function api(path, value) {
  const response = await fetch(origin + '/api/voice/' + path, { headers: { cookie, 'Content-Type': 'application/json' }, ...(value === undefined ? {} : { method: 'POST', body: JSON.stringify(value) }) });
  const data = await response.json();
  if (!response.ok) throw Error(JSON.stringify({ status: response.status, ...data }));
  return data;
}
const capabilities = await api('capabilities'); assert.equal(capabilities.audio.configured, true);
const page = await fetch(origin + '/api/voice', { headers: { cookie } }); assert.equal(page.status, 200); assert.match(await page.text(), /开始语音/);
let state = await api('open', {}); assert.equal(state.running, false);
const selectedSessionId = state.taskSessionId;
await api('close', { voiceSessionId: state.voiceSessionId });
state = await api('open', { taskSessionId: selectedSessionId });
assert.equal(state.taskSessionId, selectedSessionId);
await assert.rejects(api('open', { taskSessionId: selectedSessionId }), /SESSION_ALREADY_CONNECTED/);
const command = { voiceSessionId: state.voiceSessionId, generation: state.generation, requestId: randomUUID(), action: 'start', text: 'Read only: read sample.txt and give a one-sentence summary. Do not write any files or use subagents.' };
state = await api('command', command);
const replay = await api('command', command); assert.equal(replay.generation, state.generation);
const deadline = Date.now() + 60000;
while (Date.now() < deadline) {
  state = await api('status?id=' + state.voiceSessionId);
  if (!state.running && state.lastEvent?.type === 'turn/end') break;
  await new Promise(resolve => setTimeout(resolve, 250));
}
assert.equal(state.lastEvent?.outcome, 'completed');
const replies = await api('replies?id=' + state.voiceSessionId + '&after=0');
assert.ok(replies.replies.some(x => x.text.length > 0));
const start = await api('command', { voiceSessionId: state.voiceSessionId, generation: state.generation, requestId: randomUUID(), action: 'start', text: 'Without tools, produce a long list of software testing tips.' });
const queued = await api('command', { voiceSessionId: state.voiceSessionId, generation: start.generation, requestId: randomUUID(), action: 'queue', text: 'Reply QUEUE_SHOULD_BE_CLEARED.' });
const cancelled = await api('command', { voiceSessionId: state.voiceSessionId, generation: queued.generation, requestId: randomUUID(), action: 'cancel' });
assert.equal(cancelled.queued, 0); assert.equal(cancelled.steering, 0);
const deadlineCancel = Date.now() + 10000;
let cancellation;
while (Date.now() < deadlineCancel) {
  cancellation = await api('status?id=' + state.voiceSessionId);
  if (!cancellation.running) break;
  await new Promise(resolve => setTimeout(resolve, 100));
}
assert.equal(cancellation.running, false); assert.equal(cancellation.queued, 0);
const late = await fetch(origin + '/api/voice/command', { method: 'POST', headers: { cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ voiceSessionId: state.voiceSessionId, generation: start.generation, requestId: randomUUID(), action: 'cancel' }) });
assert.equal(late.status, 409);
const closed = await api('close', { voiceSessionId: state.voiceSessionId }); assert.equal(closed.closed, true);
const result = { unauthenticated: unauth.status, authenticatedPage: page.status, capabilities, task: state, cancellation, staleCancel: late.status, close: closed };
fs.writeFileSync('work/voice-loader-result.json', JSON.stringify(result, null, 2));
console.log(JSON.stringify(result));
