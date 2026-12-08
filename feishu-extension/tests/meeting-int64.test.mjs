import assert from 'node:assert/strict';
import test from 'node:test';
import protobuf from 'protobufjs';
import { createMeetingRealtimeCodec, loadMeetingRealtimeProtocol } from '../src/meeting-realtime.mjs';

// Build the server int64 independently, so an imprecise encoder cannot make
// an equally imprecise decoder appear to round-trip correctly.
const varint = value => {
  let remaining = BigInt(value);
  const bytes = [];
  while (remaining >= 128n) {
    bytes.push(Number(remaining & 127n) | 128);
    remaining >>= 7n;
  }
  bytes.push(Number(remaining));
  return Buffer.from(bytes);
};

test('meeting session ID preserves raw 64-bit values when optional Long detection fails', async () => {
  protobuf.util.Long = null;
  protobuf.configure();
  const protocol = await loadMeetingRealtimeProtocol();
  const codec = createMeetingRealtimeCodec(protocol);
  for (const id of ['7688007704527244580', '7688037056874908626', '9223372036854775807']) {
    const type = Buffer.from('session.created');
    const payload = Buffer.concat([Buffer.from([10, type.length]), type, Buffer.from([24]), varint(id)]);
    const incoming = protocol.Frame.encode({
      SeqID: 1, LogID: 0, service: 33555721, method: 1,
      payloadEncoding: 'binary', payloadType: 'application/x-protobuf',
      payload, frameType: 0,
    }).finish();
    const event = codec.decodeServerEvent(incoming);
    assert.equal(event.sessionId, id);
    const frame = protocol.Frame.decode(codec.encodeClientEvent({
      type: 'audio.upstream.append', sessionId: event.sessionId,
      audioUpstreamAppend: { delta: Buffer.alloc(960) },
    }));
    const reader = protobuf.Reader.create(frame.payload);
    let actualBytes;
    while (reader.pos < reader.len) {
      const tag = reader.uint32();
      const start = reader.pos;
      reader.skipType(tag & 7);
      if (tag === 24) actualBytes = Buffer.from(reader.buf.subarray(start, reader.pos));
    }
    assert.deepEqual(actualBytes, varint(id));
  }
});
