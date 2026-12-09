// A gzip request body (Claude Code with CLAUDE_CODE_GZIP_REQUEST_BODIES=1) must
// get the full request pipeline and leave gzip-encoded; undecodable input is
// forwarded untouched.
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { gzipSync, gunzipSync } from "node:zlib";
import { startProxy } from "../proxy/server.mjs";

function send(port, data, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: "127.0.0.1", port, path: "/v1/messages", method: "POST", headers: { "content-type": "application/json", ...headers } },
      (res) => { res.resume(); res.on("end", resolve); },
    );
    req.on("error", reject);
    req.end(data);
  });
}

describe("gzip request body", () => {
  let handle, upstream, last, errLines;
  const origError = console.error;
  // Unsorted tools: sort-stabilization reorders them, so equality with the plain path proves the pipeline ran.
  const input = { model: "test", messages: [], tools: [{ name: "zeta" }, { name: "alpha" }] };
  const plainBytes = Buffer.from(JSON.stringify(input));

  before(async () => {
    upstream = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        last = { headers: req.headers, body: Buffer.concat(chunks) };
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end("data: [DONE]\n\n");
      });
    });
    await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
    process.env.CACHE_FIX_PROXY_UPSTREAM = `http://127.0.0.1:${upstream.address().port}`;
    handle = await startProxy({ port: 0, watch: false });
    errLines = [];
    console.error = (...a) => { errLines.push(a.join(" ")); };
  });

  after(async () => {
    console.error = origError;
    await handle.close();
    await new Promise((r) => upstream.close(r));
    delete process.env.CACHE_FIX_PROXY_UPSTREAM;
  });

  it("plain input: upstream gets the pipeline's plain output", async () => {
    await send(handle.port, plainBytes);
    const plainOut = last.body;
    assert.notDeepEqual(JSON.parse(plainOut), input, "fixture must be changed by the shipped extensions");
    assert.equal(last.headers["content-encoding"], undefined);
    assert.equal(plainOut.toString(), JSON.stringify(JSON.parse(plainOut)));
  });

  it("gzip input: pipeline applied, re-encoded as gzip with a correct content-length", async () => {
    await send(handle.port, plainBytes);
    const plainOut = last.body;
    await send(handle.port, gzipSync(plainBytes), { "content-encoding": "gzip" });
    assert.equal(last.headers["content-encoding"], "gzip");
    assert.equal(Number(last.headers["content-length"]), last.body.length);
    assert.deepEqual(gunzipSync(last.body), plainOut);
  });

  it("corrupt gzip input: forwarded byte for byte, with a log line", async () => {
    const corrupt = Buffer.concat([Buffer.from([0x1f, 0x8b, 0x08, 0x00]), Buffer.from("not a gzip stream")]);
    errLines.length = 0;
    await send(handle.port, corrupt, { "content-encoding": "gzip" });
    assert.deepEqual(last.body, corrupt);
    assert.equal(last.headers["content-encoding"], "gzip");
    assert.ok(errLines.some((l) => l.includes("[PROXY]") && l.includes("gzip")), `got ${JSON.stringify(errLines)}`);
  });
});
