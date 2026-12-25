import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { HOP_ENV, cmdOf, onPort } from "./proc-helpers.mjs";

// A holder started the way a handover starts one (listening socket on fd 3),
// which then retires the dead holder's standby relay.
const launcher = join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "claude-via-proxy.mjs");
const scratch = mkdtempSync(join(tmpdir(), "holder-adopt-"));
const sleeper = join(scratch, "sleeper.mjs");
writeFileSync(sleeper, "setInterval(() => {}, 1e6);\n");
after(() => rmSync(scratch, { recursive: true, force: true }));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// An abort skips reap() in a case's `finally`, so this signals what this file
// spawned and sweeps its ports: the standby and proxy are nobody's child.
const spawned = [], ports = new Set();
const track = (p) => { spawned.push(p); return p; };
process.on("exit", () => {
  for (const p of spawned) if (p.exitCode === null && p.signalCode === null) { try { p.kill("SIGKILL"); } catch { } }
  for (const port of ports) for (const p of onPort(port)) { try { process.kill(Number(p), "SIGKILL"); } catch { } }
});

// `script` is a symlink to the launcher, so the scan reads that command line.
// `alongside` are stand-ins holding the same socket under their own.
async function adopt(script, { env: extra = {}, alongside = [] } = {}) {
  const link = (from, to) => { mkdirSync(dirname(to), { recursive: true }); symlinkSync(from, to); return to; };
  const sock = net.createServer();
  await new Promise((r) => sock.listen(0, "127.0.0.1", r));
  const port = sock.address().port, fd = sock._handle.fd;
  ports.add(port);
  const env = { ...process.env, ...extra };
  for (const k of [...HOP_ENV, "LISTEN_PID", "CACHE_FIX_HOLD_PORT", "CACHE_FIX_WATCH_DEPLOY_MS"]) delete env[k];
  Object.assign(env, { CACHE_FIX_PROXY_PORT: String(port), CACHE_FIX_HOLDER_HANDOVER: "1",
                       LISTEN_FDS: "1", CACHE_FIX_SELF_HEAL: "off",
                       // A loaded box outruns the 2 s default.
                       CACHE_FIX_PROBE_TIMEOUT_MS: "20000" });
  const others = alongside.map((p) => track(spawn(process.execPath, [link(sleeper, p)], { stdio: ["ignore", "ignore", "ignore", fd] })));
  const holder = track(spawn(process.execPath, [link(launcher, script), "run-service"], { env, stdio: ["ignore", "ignore", "ignore", fd] }));
  sock.close();   // the holder keeps the listening socket; this copy must not accept
  return { holder, port, others };
}

// Holder first, so nothing respawns what is reaped after it.
async function reap({ holder, port, others }) {
  for (const p of [holder, ...others]) { try { p.kill("SIGKILL"); } catch { } }
  for (let i = 0; i < 3; i++) {
    const left = onPort(port);
    if (!left.length) break;
    for (const p of left) { try { process.kill(Number(p), "SIGKILL"); } catch { } }
    await sleep(300);
  }
  ports.delete(port);   // freed: the exit hook sweeps only ports whose case aborted before here
}

const health = (port) => new Promise((r) => {
  http.get({ host: "127.0.0.1", port, path: "/health", agent: false, timeout: 3_000 }, (s) => { s.resume(); r(s.statusCode); })
    .on("error", () => r(0)).on("timeout", function () { this.destroy(); });
});

// "" when the proxy answers and the holder is still there a second later: one
// that signals itself still lets its proxy answer once.
async function serving({ holder, port }) {
  const gone = () => holder.exitCode !== null || holder.signalCode;
  for (const by = Date.now() + 15_000; !gone() && Date.now() < by && await health(port) !== 200;) await sleep(100);
  if (!gone()) await sleep(1_000);
  if (gone()) return `the holder exited (${holder.exitCode ?? holder.signalCode})`;
  return await health(port) === 200 ? "" : "the proxy is not answering";
}

// The gap-relay children of <pid>: the standby a holder places at adoption.
const standbysOf = (pid) => {
  try {
    return execFileSync("pgrep", ["-P", String(pid)], { encoding: "utf8" }).trim().split("\n")
      .filter((p) => /\/bin\/gap-relay\.mjs\b/.test(cmdOf(p)));
  } catch { return []; }
};

describe("a holder adopting a dead holder's socket", () => {
  // Spared: the holder itself (run as a relay-named script), its own standby, a
  // proxy under a "gap-relay" install path and a script that only starts so.
  it("retires a stale relay and nothing else", async () => {
    const h = await adopt(join(scratch, "self", "bin", "gap-relay.mjs"),
      { alongside: [join(scratch, "stale", "bin", "gap-relay.mjs"), join(scratch, "gap-relay", "proxy", "server.mjs"),
                    join(scratch, "decoy", "bin", "gap-relay.mjs.bak")] });
    const [stale, bystander, decoy] = h.others;
    try {
      assert.equal(await serving(h), "", "the holder signalled itself");
      for (const by = Date.now() + 10_000; !stale.signalCode && Date.now() < by;) await sleep(50);
      assert.equal(stale.signalCode, "SIGHUP", "the stale standby was not retired");
      assert.equal(bystander.signalCode ?? bystander.exitCode, null, "a proxy under a gap-relay install path was signalled");
      assert.equal(decoy.signalCode ?? decoy.exitCode, null, "a script whose name only starts with gap-relay.mjs was signalled");
      // The signals went out in one loop, so a standby they reached is dying by now.
      await sleep(300);
      assert.equal(standbysOf(h.holder.pid).length, 1, "the holder retired the standby it had just placed");
    } finally { await reap(h); }
  });

  // Connections that arrive during the scan queue with nobody accepting.
  it("scans for the stale standby only after the proxy is started", async () => {
    const bin = join(scratch, "shim");
    mkdirSync(bin);
    writeFileSync(join(bin, "lsof"),
      `#!/bin/sh\npgrep -P "$PPID" -f server.mjs | wc -l >> "${join(scratch, "lsof.log")}"\nexit 1\n`);
    chmodSync(join(bin, "lsof"), 0o755);
    const h = await adopt(join(scratch, "order", "bin", "claude-via-proxy.mjs"), { env: { PATH: `${bin}:${process.env.PATH}` } });
    try {
      assert.equal(await serving(h), "");
      assert.equal(readFileSync(join(scratch, "lsof.log"), "utf8").trim().split("\n")[0].trim(), "1",
        "the scan ran before the holder had started its proxy");
    } finally { await reap(h); }
  });

  // A released port may already carry the successor's standby.
  it("signals no relay once released, though the look is still owed", async () => {
    const bin = join(scratch, "owed");
    mkdirSync(bin);
    const lsof = execFileSync("sh", ["-c", "command -v lsof"], { encoding: "utf8" }).trim();
    // The first look stays open until `go`, so the retries are timed from there and
    // not from the boot. Every look fails until the release is done.
    writeFileSync(join(bin, "lsof"),
      `#!/bin/sh\n[ -e "${bin}/released" ] && exec "${lsof}" "$@"\n[ -e "${bin}/go" ] && exit 2\n` +
      `: > "${bin}/looking"\nuntil [ -e "${bin}/go" ]; do sleep 0.05; done\nexit 2\n`, { mode: 0o755 });
    // A reply in flight holds the released proxy, and so the holder, for 5 s.
    const open = [];
    const upstream = net.createServer((s) => open.push(s));
    await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
    const h = await adopt(join(scratch, "rel", "bin", "claude-via-proxy.mjs"),
      { env: { PATH: `${bin}:${process.env.PATH}`, CACHE_FIX_PROXY_UPSTREAM: `http://127.0.0.1:${upstream.address().port}`,
               CACHE_FIX_PROBE_TIMEOUT_MS: "60000" },
        alongside: [join(scratch, "next", "bin", "gap-relay.mjs")] });
    const [relay] = h.others;
    const until = async (f) => { for (const by = Date.now() + 15_000; !f() && Date.now() < by;) await sleep(50); return f(); };
    let req;
    try {
      assert.equal(await serving(h), "");
      assert.ok(await until(() => existsSync(join(bin, "looking"))), "premise: the first look never ran");
      req = http.request({ host: "127.0.0.1", port: h.port, method: "POST", path: "/v1/messages",
        headers: { "content-type": "application/json" } });
      req.on("error", () => {});
      req.end(JSON.stringify({ model: "x", messages: [], stream: true }));
      assert.ok(await until(() => open.length), "premise: the request must be in flight at the release");
      // Sent while the look blocks the holder, so it is read before any retry.
      h.holder.kill("SIGHUP");
      writeFileSync(join(bin, "go"), "");
      const first = Date.now();
      assert.ok(await until(() => !standbysOf(h.holder.pid).length), "premise: the holder never released");
      writeFileSync(join(bin, "released"), "");
      const freed = Date.now();
      assert.ok(await until(() => h.holder.exitCode !== null || h.holder.signalCode), "premise: the holder never left");
      // Looks are due 1, 3 and 7 s after the first; a late release misses them all.
      const left = Date.now() - 500;
      assert.ok([1, 3, 7].some((s) => first + s * 1_000 > freed && first + s * 1_000 < left),
        "premise: no repeated look fell while the released holder stayed");
      await sleep(300);
      assert.equal(relay.signalCode ?? relay.exitCode, null, "a released holder signalled a relay on the port");
    } finally {
      req?.destroy();
      for (const s of open) s.destroy();
      upstream.close();
      await reap(h);
    }
  });

  it("looks again when the look failed", async () => {
    const bin = join(scratch, "flaky");
    mkdirSync(bin);
    const lsof = execFileSync("sh", ["-c", "command -v lsof"], { encoding: "utf8" }).trim();
    writeFileSync(join(bin, "lsof"),
      `#!/bin/sh\n[ -e "${bin}/failed" ] || { : > "${bin}/failed"; exit 2; }\nexec "${lsof}" "$@"\n`, { mode: 0o755 });
    const h = await adopt(join(scratch, "again", "bin", "claude-via-proxy.mjs"),
      { env: { PATH: `${bin}:${process.env.PATH}` }, alongside: [join(scratch, "left", "bin", "gap-relay.mjs")] });
    try {
      assert.equal(await serving(h), "");
      for (const by = Date.now() + 10_000; !h.others[0].signalCode && Date.now() < by;) await sleep(50);
      assert.equal(h.others[0].signalCode, "SIGHUP", "one failed look left the stale standby for good");
    } finally { await reap(h); }
  });
});
