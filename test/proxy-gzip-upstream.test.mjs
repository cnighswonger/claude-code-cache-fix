// Opt-in gzip of the outgoing /v1/messages body (CACHE_FIX_GZIP_UPSTREAM=1),
// applied after the whole pipeline. A real proxy with no extensions forwards
// the collected body as-is, so "what the pipeline forwards" is the client body.
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { gunzipSync } from "node:zlib";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startProxy } from "../proxy/server.mjs";

const BIG = JSON.stringify({ model: "test", messages: [], pad: "x".repeat(6000) });
const SMALL = JSON.stringify({ model: "test", messages: [] });

function post(port, data, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: "127.0.0.1", port, path: "/v1/messages", method: "POST",
        headers: { "content-type": "application/json", ...headers } },
      (res) => { res.resume(); res.on("end", resolve); },
    );
    req.on("error", reject);
    req.end(data);
  });
}

describe("gzip upstream", () => {
  let handle, upstream, extDir, got;

  before(async () => {
    extDir = await mkdtemp(join(tmpdir(), "gzip-upstream-ext-"));
    await writeFile(join(extDir, "extensions.json"), JSON.stringify({}));
    upstream = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        got = { headers: req.headers, body: Buffer.concat(chunks) };
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end("data: [DONE]\n\n");
      });
    });
    await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
    process.env.CACHE_FIX_PROXY_UPSTREAM = `http://127.0.0.1:${upstream.address().port}`;
    handle = await startProxy({ port: 0, watch: false, extensionsDir: extDir, extensionsConfig: join(extDir, "extensions.json") });
  });

  beforeEach(() => { got = null; delete process.env.CACHE_FIX_GZIP_UPSTREAM; });

  after(async () => {
    await handle.close();
    await new Promise((r) => upstream.close(r));
    delete process.env.CACHE_FIX_PROXY_UPSTREAM;
    delete process.env.CACHE_FIX_GZIP_UPSTREAM;
    await rm(extDir, { recursive: true, force: true });
  });

  it("off: body byte-identical, no content-encoding", async () => {
    await post(handle.port, BIG);
    assert.equal(got.body.toString(), BIG);
    assert.equal(got.headers["content-encoding"], undefined);
  });

  it("on: gzip body, content-encoding, content-length equals gzip length", async () => {
    process.env.CACHE_FIX_GZIP_UPSTREAM = "1";
    await post(handle.port, BIG);
    assert.equal(got.headers["content-encoding"], "gzip");
    assert.equal(Number(got.headers["content-length"]), got.body.length);
    assert.ok(got.body.length < BIG.length);
    assert.equal(gunzipSync(got.body).toString(), BIG);
  });

  it("on, body under 4096 bytes: untouched", async () => {
    process.env.CACHE_FIX_GZIP_UPSTREAM = "1";
    await post(handle.port, SMALL);
    assert.equal(got.body.toString(), SMALL);
    assert.equal(got.headers["content-encoding"], undefined);
  });

  it("on, client already sent content-encoding: untouched", async () => {
    process.env.CACHE_FIX_GZIP_UPSTREAM = "1";
    await post(handle.port, BIG, { "content-encoding": "identity" });
    assert.equal(got.body.toString(), BIG);
    assert.equal(got.headers["content-encoding"], "identity");
  });
});
