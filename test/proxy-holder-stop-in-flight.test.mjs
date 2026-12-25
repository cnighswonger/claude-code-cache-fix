import { describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import tls from "node:tls";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { HOP_ENV, cmdOf, listeners, onPort } from "./proc-helpers.mjs";

// A holder killed outright (OOM, kill -9) forwards no signal: its proxy is
// orphaned mid-reply and heals into a new holder.
const launcher = join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "claude-via-proxy.mjs");
const MESSAGES = JSON.stringify({ model: "x", messages: [], stream: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms) => {
  for (const by = Date.now() + ms; Date.now() < by; await sleep(100)) { if (await fn()) return true; }
  return false;
};

// The healed lineage is nobody's child, so it is found by port. Holders first,
// so nothing respawns what is killed after them.
const ports = new Set();
const sweep = (port) => {
  const holds = (p) => /run-service/.test(cmdOf(p));
  for (const p of onPort(port).sort((a, b) => holds(b) - holds(a))) {
    try { process.kill(Number(p), "SIGKILL"); } catch { }
  }
};
process.on("exit", () => ports.forEach(sweep));

// /v1/messages streams until `origin.finish`; anything else answers at once.
async function startOrigin() {
  const origin = http.createServer((q, r) => {
    q.resume();
    if (q.url !== "/v1/messages") return r.end("relayed");
    r.writeHead(200, { "content-type": "text/event-stream" });
    const t = setInterval(() => {
      if (!origin.finish) return r.write("data: more\n\n");
      clearInterval(t);
      r.end("data: end\n\n");
    }, 100);
    r.on("close", () => clearInterval(t));
  });
  await new Promise((r) => origin.listen(0, "127.0.0.1", r));
  return origin;
}

const healthy = (port) => new Promise((r) => {
  http.get({ host: "127.0.0.1", port, path: "/health", agent: false, timeout: 3_000 }, (s) => { s.resume(); r(s.statusCode === 200); })
    .on("error", () => r(false)).on("timeout", function () { this.destroy(); });
});

// The holder is handed its listening socket (fd 3), so the port is never free.
async function boot(origin, extra = {}) {
  const sock = net.createServer();
  await new Promise((r) => sock.listen(0, "127.0.0.1", r));
  const port = sock.address().port;
  ports.add(port);
  const env = { ...process.env, CACHE_FIX_PROXY_PORT: String(port),
                CACHE_FIX_PROXY_UPSTREAM: `http://127.0.0.1:${origin.address().port}` };
  for (const k of [...HOP_ENV, "LISTEN_PID", "CACHE_FIX_HOLD_PORT", "CACHE_FIX_WATCH_DEPLOY_MS",
                   "CACHE_FIX_SELF_HEAL", "CACHE_FIX_DRAIN_MS"]) delete env[k];
  Object.assign(env, { CACHE_FIX_HOLDER_HANDOVER: "1", LISTEN_FDS: "1" }, extra);
  const holder = spawn(process.execPath, [launcher, "run-service"], { env, stdio: ["ignore", "ignore", "pipe", sock._handle.fd] });
  sock.close();
  holder.stderr.resume();
  assert.ok(await until(() => healthy(port), 25_000), "the holder never came up, so nothing was measured");
  const orphan = execFileSync("pgrep", ["-P", String(holder.pid)], { encoding: "utf8" })
    .trim().split("\n").find((p) => /server\.mjs/.test(cmdOf(p)));
  assert.ok(orphan, "no proxy under the holder, so there is nothing to orphan");
  return { holder, port, orphan };
}

// Returns once the orphan has stopped listening and a successor's proxy has not.
async function killHolder({ holder, port, orphan }) {
  holder.kill("SIGKILL");
  assert.ok(await until(() => {
    const now = listeners(port);
    return !now.includes(orphan) && now.some((p) => /server\.mjs/.test(cmdOf(p)));
  }, 25_000), "premise: the orphan never handed over to a successor's proxy");
}

function cleanup(h, origin) {
  origin.closeAllConnections();
  origin.close();
  if (!h) return;
  try { h.holder.kill("SIGKILL"); } catch { }
  h.holder.stderr.destroy();
  sweep(h.port);
}

describe("an orphaned proxy's reply in flight", () => {
  // Past 5 s: that is the budget of a stop somebody waits on, and nobody waits here.
  it("finishes the reply when the holder is SIGKILLed under it", async () => {
    const origin = await startOrigin();
    let h, req;
    try {
      h = await boot(origin);
      let body = "", done = false;
      req = http.request({ host: "127.0.0.1", port: h.port, method: "POST", path: "/v1/messages",
        headers: { "content-type": "application/json" } }, (res) => {
        res.on("data", (d) => { body += d; });
        res.on("close", () => { done = true; });
        res.on("error", () => {});
      });
      req.on("error", () => {});
      req.end(MESSAGES);
      assert.ok(await until(() => body.includes("more"), 15_000), "premise: the reply must be flowing at the kill");

      await killHolder(h);
      await sleep(6_000);
      assert.ok(!done, "the reply was cut while the old proxy drained it");
      origin.finish = true;
      await until(() => done, 15_000);
      assert.match(body, /data: end/, "the reply never reached its end");
    } finally {
      req?.destroy();
      cleanup(h, origin);
    }
  });

  // The drain is long, so a tunnel sends its next request into it.
  it("keeps relaying other paths on a kept tunnel while it drains", async () => {
    const origin = await startOrigin();
    const ca = mkdtempSync(join(tmpdir(), "ccf-drain-ca-"));
    let h, tunnel;
    try {
      h = await boot(origin, { CACHE_FIX_FORWARD_PROXY: "on", CACHE_FIX_CA_DIR: ca });
      const raw = await new Promise((resolve, reject) => {
        http.request({ host: "127.0.0.1", port: h.port, method: "CONNECT", path: `127.0.0.1:${origin.address().port}` })
          .on("connect", (res, socket) => resolve(socket)).on("error", reject).end();
      });
      tunnel = tls.connect({ socket: raw, rejectUnauthorized: false });
      let got = "";
      tunnel.on("data", (d) => { got += d; }).on("error", () => {});
      tunnel.write(`POST /v1/messages HTTP/1.1\r\nHost: x\r\ncontent-type: application/json\r\n` +
                   `content-length: ${MESSAGES.length}\r\n\r\n${MESSAGES}`);
      assert.ok(await until(() => got.includes("more"), 15_000), "premise: the reply must be flowing at the kill");

      await killHolder(h);
      origin.finish = true;
      assert.ok(await until(() => got.endsWith("\r\n0\r\n\r\n"), 15_000),
        `the reply on the tunnel did not finish: ${JSON.stringify(got.slice(-100))}`);
      got = "";
      tunnel.write("GET /api/other HTTP/1.1\r\nHost: x\r\n\r\n");
      await until(() => got.includes("\r\n\r\n"), 10_000);
      assert.equal(got.split("\r\n")[0], "HTTP/1.1 200 OK", "the draining proxy stopped relaying the tunnel's other paths");
    } finally {
      tunnel?.destroy();
      cleanup(h, origin);
      rmSync(ca, { recursive: true, force: true });
    }
  });
});
