import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Readable, Writable } from "node:stream";
import { streamResponse, createTelemetryRecord } from "../proxy/stream.mjs";

function sseChunks(events) {
  return events.map((e) => `data: ${JSON.stringify(e)}\n\n`);
}

function mockUpstream(chunks) {
  return Readable.from(chunks.map((c) => Buffer.from(c)));
}

function mockClientRes() {
  const written = [];
  let ended = false;
  const res = new Writable({
    write(chunk, _enc, cb) {
      written.push(chunk);
      cb();
    },
    final(cb) {
      ended = true;
      cb();
    },
  });
  res.writeHead = () => {};
  return { res, written: () => Buffer.concat(written).toString(), ended: () => ended };
}

async function captureStderr(fn) {
  const orig = process.stderr.write;
  const lines = [];
  process.stderr.write = (s) => { lines.push(String(s)); return true; };
  try {
    await fn();
  } finally {
    process.stderr.write = orig;
  }
  return lines;
}

const CUT = (id, bytes, cause) =>
  new RegExp(`^\\[\\d{4}-\\d\\d-\\d\\dT[\\d:.]+Z\\] \\[cache-fix\\] stream ended before message_stop: request-id=${id} bytes=${bytes} cause=${cause}\\n$`);

describe("stream.mjs", () => {
  it("extracts telemetry from message_start", async () => {
    const telemetry = createTelemetryRecord();
    const events = [
      {
        type: "message_start",
        message: {
          model: "claude-sonnet-4-20250514",
          usage: { input_tokens: 100, cache_read_input_tokens: 80, cache_creation_input_tokens: 20 },
        },
      },
    ];
    const upstream = mockUpstream(sseChunks(events));
    const client = mockClientRes();
    await streamResponse(upstream, client.res, telemetry);
    assert.equal(telemetry.model, "claude-sonnet-4-20250514");
    assert.equal(telemetry.inputTokens, 100);
    assert.equal(telemetry.cacheRead, 80);
    assert.equal(telemetry.cacheCreation, 20);
  });

  it("extracts telemetry from message_delta", async () => {
    const telemetry = createTelemetryRecord();
    const events = [
      { type: "message_start", message: { model: "test", usage: { input_tokens: 10 } } },
      { type: "message_delta", usage: { output_tokens: 50 }, delta: { stop_reason: "end_turn" } },
    ];
    const upstream = mockUpstream(sseChunks(events));
    const client = mockClientRes();
    await streamResponse(upstream, client.res, telemetry);
    assert.equal(telemetry.outputTokens, 50);
    assert.equal(telemetry.stopReason, "end_turn");
  });

  it("forwards all bytes to client", async () => {
    const raw = "data: {\"type\":\"content_block_delta\"}\n\ndata: [DONE]\n\n";
    const upstream = mockUpstream([raw]);
    const client = mockClientRes();
    const telemetry = createTelemetryRecord();
    await streamResponse(upstream, client.res, telemetry);
    assert.equal(client.written(), raw);
    assert.ok(client.ended());
  });

  it("handles chunks split across SSE boundaries", async () => {
    const telemetry = createTelemetryRecord();
    const part1 = 'data: {"type":"message_start","message":{"model":"test","usa';
    const part2 = 'ge":{"input_tokens":42}}}\n\n';
    const upstream = mockUpstream([part1, part2]);
    const client = mockClientRes();
    await streamResponse(upstream, client.res, telemetry);
    assert.equal(telemetry.inputTokens, 42);
  });

  it("preserves requestedModel when set before streaming", async () => {
    const telemetry = createTelemetryRecord();
    telemetry.requestedModel = "claude-sonnet-4-20250514";
    const events = [
      { type: "message_start", message: { model: "claude-sonnet-4-20250514", usage: { input_tokens: 10 } } },
    ];
    const upstream = mockUpstream(sseChunks(events));
    const client = mockClientRes();
    await streamResponse(upstream, client.res, telemetry);
    assert.equal(telemetry.requestedModel, "claude-sonnet-4-20250514");
    assert.equal(telemetry.model, "claude-sonnet-4-20250514");
  });

  it("handles backpressure via drain", async () => {
    const telemetry = createTelemetryRecord();
    let drainCalled = false;
    const upstream = mockUpstream(["data: {\"type\":\"ping\"}\n\n"]);
    const res = new Writable({
      write(chunk, _enc, cb) {
        cb();
      },
      final(cb) { cb(); },
    });
    // Simulate backpressure by overriding write to return false once
    const origWrite = res.write.bind(res);
    let firstWrite = true;
    res.write = (chunk) => {
      if (firstWrite) {
        firstWrite = false;
        process.nextTick(() => {
          drainCalled = true;
          res.emit("drain");
        });
        return false;
      }
      return origWrite(chunk);
    };
    await streamResponse(upstream, res, telemetry);
    assert.ok(drainCalled);
  });

  it("logs one line when upstream ends without message_stop", async () => {
    const chunks = sseChunks([
      { type: "message_start", message: { model: "test", usage: { input_tokens: 1 } } },
      { type: "content_block_delta", delta: { type: "text_delta", text: "h\u00e9llo" } },
    ]);
    const bytes = chunks.reduce((n, c) => n + Buffer.byteLength(c), 0);
    const lines = await captureStderr(() =>
      streamResponse(mockUpstream(chunks), mockClientRes().res, createTelemetryRecord(), [], {}, { "request-id": "req_abc" }));
    assert.equal(lines.length, 1);
    assert.match(lines[0], CUT("req_abc", bytes, "EOF"));
  });

  it("logs the error code, then still rejects, when upstream errors mid-body", async () => {
    const chunk = sseChunks([{ type: "message_start", message: { model: "test" } }])[0];
    const upstream = Readable.from((async function* () {
      yield Buffer.from(chunk);
      throw Object.assign(new Error("reset"), { code: "ECONNRESET" });
    })());
    const lines = await captureStderr(() =>
      assert.rejects(streamResponse(upstream, mockClientRes().res, createTelemetryRecord(), [], {}, { "request-id": "req_abc" }), { code: "ECONNRESET" }));
    assert.equal(lines.length, 1);
    assert.match(lines[0], CUT("req_abc", Buffer.byteLength(chunk), "ECONNRESET"));
  });

  // server.mjs destroys clientRes WITH the upstream error (its upstreamRes 'error'
  // listener) before this catch runs; a client hang-up destroys it with none.
  // Only the second is "client-closed".
  for (const [name, destroyWith, cause] of [
    ["the client hung up (destroyed with no error)", undefined, "client-closed"],
    ["the server's error listener destroyed the client with the upstream error", Object.assign(new Error("reset"), { code: "ECONNRESET" }), "ECONNRESET"],
  ]) {
    it(`labels the line ${cause}, and still rejects, when ${name}`, async () => {
      const client = mockClientRes();
      client.res.on("error", () => {});
      const upstream = Readable.from((async function* () {
        client.res.destroy(destroyWith);
        throw Object.assign(new Error("reset"), { code: "ECONNRESET" });
      })());
      const lines = await captureStderr(() =>
        assert.rejects(streamResponse(upstream, client.res, createTelemetryRecord(), [], {}, { "request-id": "req_abc" }), { code: "ECONNRESET" }));
      assert.equal(lines.length, 1);
      assert.match(lines[0], CUT("req_abc", 0, cause));
    });
  }

  it("counts UTF-8 bytes, not characters, when upstream yields string chunks", async () => {
    const chunk = sseChunks([{ type: "content_block_delta", delta: { type: "text_delta", text: "héllo" } }])[0];
    const lines = await captureStderr(() =>
      streamResponse(Readable.from([chunk]), mockClientRes().res, createTelemetryRecord(), [], {}, { "request-id": "req_abc" }));
    assert.equal(lines.length, 1);
    assert.match(lines[0], CUT("req_abc", Buffer.byteLength(chunk), "EOF"));
  });

  it("logs nothing when the stream ends in message_stop", async () => {
    const chunks = sseChunks([
      { type: "message_start", message: { model: "test" } },
      { type: "message_stop" },
    ]);
    const lines = await captureStderr(() =>
      streamResponse(mockUpstream(chunks), mockClientRes().res, createTelemetryRecord(), [], {}, { "request-id": "req_abc" }));
    assert.deepEqual(lines, []);
  });
});
