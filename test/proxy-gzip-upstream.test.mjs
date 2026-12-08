// Opt-in gzip of the outgoing /v1/messages body (CACHE_FIX_UPSTREAM_GZIP=1),
// applied after the whole pipeline. The proxy here loads one mutator extension
// that rewrites the body only when the client sends x-mutate; otherwise the
// pipeline forwards the client body as-is.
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

function post(port, data, headers = {}, path = "/v1/messages") {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: "127.0.0.1", port, path, method: "POST",
        headers: { "content-type": "application/json", ...headers } },
      (res) => { res.resume(); res.on("end", resolve); },
    );
    req.on("error", reject);
    req.end(data);
  });
}

function getJson(port, path) {
  return new Promise((resolve, reject) => {
    http.get({ hostname: "127.0.0.1", port, path }, (res) => {
      const c = [];
      res.on("data", (d) => c.push(d));
      res.on("end", () => resolve(JSON.parse(Buffer.concat(c).toString())));
    }).on("error", reject);
  });
}

describe("gzip upstream", () => {
  let handle, upstream, extDir, got;

  before(async () => {
    extDir = await mkdtemp(join(tmpdir(), "gzip-upstream-ext-"));
    await writeFile(join(extDir, "extensions.json"), JSON.stringify({}));
    // Pipeline probe: rewrites the body only when the client sends x-mutate.
    await writeFile(join(extDir, "mutator.mjs"), `export default {
      name: "mutator", order: 100,
      async onRequest(ctx) {
        if (ctx.headers["x-slow"]) await new Promise((r) => setTimeout(r, 200));
        if (ctx.headers["x-mutate"] && ctx.body) ctx.body.pad = "y".repeat(6000);
      },
    };`);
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

  beforeEach(() => { got = null; delete process.env.CACHE_FIX_UPSTREAM_GZIP; });

  after(async () => {
    await handle.close();
    await new Promise((r) => upstream.close(r));
    delete process.env.CACHE_FIX_PROXY_UPSTREAM;
    delete process.env.CACHE_FIX_UPSTREAM_GZIP;
    await rm(extDir, { recursive: true, force: true });
  });

  it("off: body byte-identical, no content-encoding", async () => {
    await post(handle.port, BIG);
    assert.equal(got.body.toString(), BIG);
    assert.equal(got.headers["content-encoding"], undefined);
  });

  it("on: gzip body, content-encoding, content-length equals gzip length", async () => {
    process.env.CACHE_FIX_UPSTREAM_GZIP = "1";
    await post(handle.port, BIG);
    assert.equal(got.headers["content-encoding"], "gzip");
    assert.equal(Number(got.headers["content-length"]), got.body.length);
    assert.ok(got.body.length < BIG.length);
    assert.equal(gunzipSync(got.body).toString(), BIG);
  });

  it("on, body under 4096 bytes: untouched", async () => {
    process.env.CACHE_FIX_UPSTREAM_GZIP = "1";
    await post(handle.port, SMALL);
    assert.equal(got.body.toString(), SMALL);
    assert.equal(got.headers["content-encoding"], undefined);
  });

  it("on, client already sent content-encoding: untouched", async () => {
    process.env.CACHE_FIX_UPSTREAM_GZIP = "1";
    await post(handle.port, BIG, { "content-encoding": "identity" });
    assert.equal(got.body.toString(), BIG);
    assert.equal(got.headers["content-encoding"], "identity");
  });

  it("on, /v1/messages?beta=true (query string) is gzipped", async () => {
    process.env.CACHE_FIX_UPSTREAM_GZIP = "1";
    await post(handle.port, BIG, {}, "/v1/messages?beta=true");
    assert.equal(got.headers["content-encoding"], "gzip");
  });

  it("on, /v1/messages/count_tokens: untouched", async () => {
    process.env.CACHE_FIX_UPSTREAM_GZIP = "1";
    await post(handle.port, BIG, {}, "/v1/messages/count_tokens");
    assert.equal(got.body.toString(), BIG);
    assert.equal(got.headers["content-encoding"], undefined);
  });

  it("on: gzip runs after the pipeline (gunzipped body is the extension's change)", async () => {
    process.env.CACHE_FIX_UPSTREAM_GZIP = "1";
    await post(handle.port, BIG, { "x-mutate": "1" });
    const changed = JSON.stringify({ model: "test", messages: [], pad: "y".repeat(6000) });
    assert.equal(got.headers["content-encoding"], "gzip");
    assert.equal(gunzipSync(got.body).toString(), changed);
  });

  it("/health counts forwards: requests, raw bytes, wire bytes (on and off)", async () => {
    const stats = async () => (await getJson(handle.port, "/health")).upstream_bytes;
    const a = await stats();
    await post(handle.port, BIG);
    const b = await stats();
    assert.equal(b.requests - a.requests, 1);
    assert.equal(b.raw_bytes - a.raw_bytes, BIG.length);
    assert.equal(b.wire_bytes - a.wire_bytes, BIG.length);
    process.env.CACHE_FIX_UPSTREAM_GZIP = "1";
    await post(handle.port, BIG);
    const c = await stats();
    assert.equal(c.requests - b.requests, 1);
    assert.equal(c.raw_bytes - b.raw_bytes, BIG.length);
    assert.equal(c.wire_bytes - b.wire_bytes, got.body.length);
    assert.ok(got.body.length < BIG.length);
  });

  it("/health does not count a forward that failed (upstream refused)", async () => {
    const dead = http.createServer();
    await new Promise((r) => dead.listen(0, "127.0.0.1", r));
    const deadPort = dead.address().port;
    await new Promise((r) => dead.close(r));
    const live = process.env.CACHE_FIX_PROXY_UPSTREAM;
    const stats = async () => (await getJson(handle.port, "/health")).upstream_bytes;
    const a = await stats();
    process.env.CACHE_FIX_PROXY_UPSTREAM = `http://127.0.0.1:${deadPort}`;
    try { await post(handle.port, BIG); } finally { process.env.CACHE_FIX_PROXY_UPSTREAM = live; }
    assert.deepEqual(await stats(), a);
  });

  it("on, client hangs up before the gzip step: nothing is forwarded", async () => {
    process.env.CACHE_FIX_UPSTREAM_GZIP = "1";
    const req = http.request({ hostname: "127.0.0.1", port: handle.port, path: "/v1/messages", method: "POST",
      headers: { "content-type": "application/json", "x-slow": "1" } });
    req.on("error", () => {});
    req.end(BIG);
    await new Promise((r) => setTimeout(r, 50));
    req.destroy();
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(got, null);
  });

  it("/health publishes the gzip gate values", async () => {
    process.env.CACHE_FIX_UPSTREAM_GZIP = "1";
    process.env.CACHE_FIX_UPSTREAM_GZIP_LEVEL = "3";
    const h2 = await startProxy({ port: 0, watch: false, extensionsDir: extDir, extensionsConfig: join(extDir, "extensions.json") });
    try {
      const h = await getJson(h2.port, "/health");
      assert.equal(h.gates.CACHE_FIX_UPSTREAM_GZIP, "1");
      assert.equal(h.gates.CACHE_FIX_UPSTREAM_GZIP_LEVEL, "3");
    } finally {
      await h2.close();
      delete process.env.CACHE_FIX_UPSTREAM_GZIP_LEVEL;
    }
  });
});
