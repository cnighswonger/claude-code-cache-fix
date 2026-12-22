// A proxy whose holder is SIGKILLed starts a replacement holder. It must start
// one: a tick that keeps firing starts another on every interval, and the
// surplus holders and their standby relays pile up long after every session has
// gone. A predecessor still draining under a holder that already placed a
// successor must start none, because that successor heals for itself. A spawn
// that failed started nothing, so the next tick must try again.
//
// The signal is the announcement count: an extra successor may not live long
// enough to be counted as a process. CACHE_FIX_SELF_HEAL_MS shortens the tick
// so that a tick left running fires many times inside the window.
import { it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { HOP_ENV, cmdOf, freePort, listeners, onPort } from "./proc-helpers.mjs";

const launcherPath = join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "claude-via-proxy.mjs");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const get = (port) => new Promise((res) => {
  // 200 OR IT IS NOT THE PROXY. A standby relay carrying this address answers
  // /health with a 503 and a JSON body of its own, and readiness on any body
  // lets a loop finish against the relay instead of the real holder.
  const r = http.get({ host: "127.0.0.1", port, path: "/health" }, (q) => {
    let b = ""; q.on("data", (d) => (b += d));
    q.on("end", () => res(q.statusCode === 200 ? b : `ERR:${q.statusCode} ${b.slice(0, 160)}`));
  });
  // `timeout:` in the options only EMITS 'timeout'; it does not destroy the
  // request, so a standby holding an un-armed listen (completes the connect,
  // never answers) leaves this promise unsettled forever.
  r.setTimeout(3_000, () => { r.destroy(); res("ERR:HUNG"); });
  r.on("error", (e) => res(`ERR:${e.code}`));
});

// Returns what the last poll saw, so a caller need not probe again.
async function until(ok, ms) {
  const end = Date.now() + ms;
  let seen;
  while (!(seen = await ok()) && Date.now() < end) await sleep(50);
  return seen;
}

// Heal is ON: CACHE_FIX_SELF_HEAL is absent from the environment, the default.
async function startHolder(node = process.execPath, extraEnv = {}) {
  const port = await freePort();
  const env = { ...process.env, CACHE_FIX_PROXY_PORT: String(port), CACHE_FIX_FORWARD_PROXY: "on",
                CACHE_FIX_SELF_HEAL_MS: "50", ...extraEnv };
  for (const k of [...HOP_ENV, "LISTEN_FDS", "LISTEN_PID", "CACHE_FIX_SELF_HEAL", "CACHE_FIX_WATCH_DEPLOY_MS"])
    delete env[k];
  const holder = spawn(node, [launcherPath, "run-service"], { env, stdio: ["ignore", "pipe", "pipe"] });
  // The orphan inherits this pipe as its stderr, so what it announces still
  // arrives after the holder is gone.
  let stderr = "";
  holder.stderr.on("data", (d) => { stderr += d; });
  holder.stdout.resume();
  return {
    port,
    holder,
    proxyKids() {
      try {
        return execFileSync("pgrep", ["-P", String(holder.pid)]).toString().trim().split("\n")
          .map(Number).filter((p) => /server\.mjs/.test(cmdOf(p)));
      } catch { return []; }
    },
    stderr: () => stderr,
    announcements: () => (stderr.match(/holder died; started a new one/g) || []).length,
  };
}

// Everything carrying this port's marker: the orphan, any successor and any
// standby, whoever their parent is now. SIGHUP is the release a standby stands
// down on; it is repeated because a process can appear behind the first pass.
async function sweep({ port, holder }) {
  holder.kill("SIGKILL");
  for (let i = 0; i < 6 && onPort(port).length; i++) {
    for (const p of onPort(port)) { try { process.kill(Number(p), "SIGHUP"); } catch {} }
    await sleep(700);
  }
  for (const p of onPort(port)) { try { process.kill(Number(p), "SIGKILL"); } catch {} }
  await until(() => !onPort(port).length, 5_000);
  assert.deepEqual(onPort(port), [], "processes of this case outlived its cleanup");
}

async function serving(h) {
  await until(async () => !(await get(h.port)).startsWith("ERR:"), 15_000);
  const [kid] = h.proxyKids();
  assert.ok(kid > 1, "the holder never spawned a proxy, so this measures nothing");
  return kid;
}

// The count is read a fixed time after the kill, because an EXTRA announcement
// cannot be polled for: the window has to outlast several 50ms ticks.
async function countAfterKill(h) {
  h.holder.kill("SIGKILL");
  await until(() => h.announcements() > 0, 15_000);
  await sleep(3_000);
  return h.announcements();
}

it("announces a self-heal respawn at most once per orphan", async () => {
  const h = await startHolder();
  try {
    await serving(h);
    const n = await countAfterKill(h);
    assert.equal(n, 1, `expected exactly one self-heal announcement from the orphan, saw ${n}: ` +
      `the self-heal interval keeps firing after the first successor\nstderr:\n${h.stderr()}`);
  } finally {
    await sweep(h);
  }
});

// The deploy watcher SIGTERMs the proxy child directly, so the predecessor
// DRAINS under a live holder. A held request keeps the drain open across many
// ticks. `freeze` SIGSTOPs the holder first, so it never reads the release line
// and never places a successor. Returns the respawns announced.
async function holderDiesMidDeploy({ freeze }) {
  const h = await startHolder();
  let held;
  try {
    const kid = await serving(h);

    // An unfinished request body: accepted, never answered, so the drain stays open.
    held = net.connect({ host: "127.0.0.1", port: h.port });
    held.on("error", () => {});
    await new Promise((r) => held.on("connect", r));
    held.write("POST /v1/messages HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 1000\r\n\r\n{");
    await sleep(200);

    if (freeze) h.holder.kill("SIGSTOP");
    assert.ok(listeners(h.port).includes(String(kid)), "the proxy never held the listen");
    process.kill(kid, "SIGTERM");   // what the deploy watcher does
    // Neither wait is probed again once seen: the drain is bounded, and each
    // probe spends it.
    if (freeze) {
      // The holder must die AFTER the proxy starts draining under it, and a
      // drain begins by closing the listen.
      const draining = () => !listeners(h.port).includes(String(kid));
      assert.ok(await until(draining, 4_000), "the proxy never started its drain, so this measures nothing");
    } else {
      const next = () => h.proxyKids().some((p) => p !== kid);
      assert.ok(await until(next, 15_000), "the holder never started a successor, so this measures nothing");
    }
    return { n: await countAfterKill(h), stderr: h.stderr() };
  } finally {
    held?.destroy();
    await sweep(h);
  }
}

it("announces one self-heal respawn when the holder dies with a successor up", async () => {
  const { n, stderr } = await holderDiesMidDeploy({ freeze: false });
  assert.equal(n, 1, `expected one announcement (the successor's), saw ${n}: the draining ` +
    `predecessor also resurrected a holder\nstderr:\n${stderr}`);
});

it("still heals when the holder dies with no successor placed yet", async () => {
  const { n, stderr } = await holderDiesMidDeploy({ freeze: true });
  assert.equal(n, 1, `expected the draining predecessor, the only orphan, to heal; saw ${n}\nstderr:\n${stderr}`);
});

// The orphan spawns its own execPath, so a private copy of node, moved away, is
// a spawn that fails the way fd or process exhaustion does: no throw, a child
// with no pid and an 'error' event. It leaves nothing to count from outside, so
// a preload marks each attempt on the orphan's own stderr, ahead of its error.
const MARK_ATTEMPTS = `const { ChildProcess } = require("node:child_process");
const spawn = ChildProcess.prototype.spawn;
ChildProcess.prototype.spawn = function (options) {
  if (options.args.includes("run-service")) process.stderr.write("respawn-attempt\\n");
  return spawn.call(this, options);
};
`;

it("tries again when the respawn fails to spawn", async () => {
  const dir = mkdtempSync(join(tmpdir(), "heal-spawn-"));
  const node = join(dir, "node");
  const mark = join(dir, "mark.cjs");
  let h;
  try {
    copyFileSync(process.execPath, node);
    writeFileSync(mark, MARK_ATTEMPTS);
    h = await startHolder(node, {
      NODE_OPTIONS: `${process.env.NODE_OPTIONS || ""} --require ${JSON.stringify(mark)}`,
    });
    await serving(h);
    renameSync(node, `${node}.away`);
    h.holder.kill("SIGKILL");
    // The third attempt proves two more ticks ran after the first failure.
    const attempts = () => (h.stderr().match(/respawn-attempt/g) || []).length;
    await until(() => attempts() >= 3 || h.announcements() > 0, 15_000);
    assert.equal(h.announcements(), 0, `announced a successor that was never spawned\nstderr:\n${h.stderr()}`);
    assert.ok(attempts() >= 3, `a failed spawn was not tried again\nstderr:\n${h.stderr()}`);
    const failed = h.stderr().match(/respawn failed: .*ENOENT/g) || [];
    assert.equal(failed.length, 1, `expected the failure reported once over ${attempts()} attempts, ` +
      `saw ${failed.length}\nstderr:\n${h.stderr().slice(-2000)}`);

    renameSync(`${node}.away`, node);
    await until(() => h.announcements() > 0, 15_000);
    assert.equal(h.announcements(), 1, `no respawn once the spawn could succeed\nstderr:\n${h.stderr().slice(-2000)}`);
  } finally {
    try {
      if (h) await sweep(h);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});
