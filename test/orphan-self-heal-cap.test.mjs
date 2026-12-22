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

import { withDeadline } from "./child-deadline.mjs";
import { HOP_ENV, armLineage, cmdOf, freePort, listeners, reapStamped, stamped } from "./proc-helpers.mjs";

const launcherPath = join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "claude-via-proxy.mjs");

// Successors and standbys are detached, so they are reaped by lineage
// (proc-helpers.mjs). armLineage() also installs a synchronous exit-time SIGKILL
// backstop: each case's `finally` below is async and can be skipped by a crash
// before it runs.
const lineage = armLineage("orphan-cap");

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
  while (!(seen = await ok()) && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
  return seen;
}

const proxyKids = (holder) => {
  try {
    return execFileSync("pgrep", ["-P", String(holder.pid)]).toString().trim().split("\n")
      .map(Number).filter((p) => /server\.mjs/.test(cmdOf(p)));
  } catch { return []; }
};

// Waits for the holder's proxy to serve and returns its pid.
async function serving(port, holder) {
  assert.ok(await until(async () => !(await get(port)).startsWith("ERR:"), 15_000),
    "the holder never served, so this measures nothing");
  const [kid] = proxyKids(holder);
  assert.ok(kid > 1, "the holder never spawned a proxy, so this measures nothing");
  return kid;
}

const announced = (stderr) => (stderr.match(/holder died; started a new one/g) || []).length;

// The first announcement is polled for, so a busy host does not read as none. An
// EXTRA one cannot be polled for: the window after it outlasts many 50ms ticks.
async function countAfterKill(holder, stderr) {
  holder.kill("SIGKILL");
  await until(() => announced(stderr()) > 0, 15_000);
  await new Promise((r) => setTimeout(r, 3_000));
  return announced(stderr());
}

// Reaps the whole stamped lineage: the orphan, any successor and any standby, on
// whichever port and whoever their parent is now.
async function sweep(holder) {
  holder.kill("SIGKILL");
  await reapStamped(lineage);
  const left = () => stamped(lineage).filter((p) => Number(p) !== process.pid);
  await until(() => !left().length, 5_000);
  assert.deepEqual(left(), [], "processes of this case outlived its cleanup");
}

async function startHolder(node = process.execPath, extraEnv = {}) {
  const port = await freePort();
  const env = { ...process.env, CACHE_FIX_PROXY_PORT: String(port), CACHE_FIX_FORWARD_PROXY: "on",
                CACHE_FIX_SELF_HEAL_MS: "50", CACHE_FIX_TEST_LINEAGE: lineage, ...extraEnv };
  // Heal ON: no CACHE_FIX_SELF_HEAL in the child's env at all (the default).
  for (const k of [...HOP_ENV, "LISTEN_FDS", "LISTEN_PID", "CACHE_FIX_SELF_HEAL", "CACHE_FIX_WATCH_DEPLOY_MS"])
    delete env[k];
  const holder = spawn(node, [launcherPath, "run-service"], { env, stdio: ["ignore", "pipe", "pipe"] });
  // The orphan's own self-heal message is written to ITS stderr, which is
  // "inherit" from the launcher that spawned it (proxy/server.mjs's
  // spawnWhenReady), so it arrives on this same pipe even after the holder
  // that started the chain is gone.
  let stderr = "";
  holder.stderr.on("data", (d) => { stderr += d; });
  holder.stdout.resume();
  return { port, holder, stderr: () => stderr };
}

it("announces a self-heal respawn at most once per orphan", async () => {
  const { port, holder, stderr } = await startHolder();
  try {
    await serving(port, holder);
    const n = await countAfterKill(holder, stderr);
    assert.equal(n, 1, `expected exactly one self-heal announcement from the orphan, saw ${n}: ` +
      `the self-heal interval keeps firing after the first successor\nstderr:\n${stderr()}`);
  } finally {
    await sweep(holder);
  }
});

// ONE HOLDER DEATH, ONE RESPAWN, EVEN MID-DEPLOY. The deploy watcher SIGTERMs the
// proxy child directly (bin/claude-via-proxy.mjs, not through forward()), so the
// predecessor DRAINS under a live holder. A held request keeps the drain open
// past the 50ms tick. `freeze` SIGSTOPs the holder first, so it never reads the
// release line and never places a successor. Returns the respawns announced.
async function holderDiesMidDeploy({ freeze }) {
  const { port, holder, stderr } = await startHolder();
  let held;
  try {
    const kid = await serving(port, holder);

    // An unfinished request body: accepted, never answered, so the drain stays open.
    held = net.connect({ host: "127.0.0.1", port });
    held.on("error", () => {});
    await withDeadline(new Promise((r) => held.on("connect", r)), 5_000, holder, "the held request never connected");
    held.write("POST /v1/messages HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 1000\r\n\r\n{");
    await new Promise((r) => setTimeout(r, 200));

    if (freeze) holder.kill("SIGSTOP");
    assert.ok(listeners(port).includes(String(kid)), "the proxy never held the listen");
    process.kill(kid, "SIGTERM");   // what the deploy watcher does
    // Neither wait is probed again once seen: the drain is bounded, and each
    // probe spends it.
    if (freeze) {
      // The holder must die AFTER the proxy starts draining under it, and a
      // drain begins by closing the listen.
      const draining = () => !listeners(port).includes(String(kid));
      assert.ok(await until(draining, 4_000), "the proxy never started its drain, so this measures nothing");
    } else {
      const next = () => proxyKids(holder).some((p) => p !== kid);
      assert.ok(await until(next, 15_000), "the holder never started a successor, so this measures nothing");
    }
    return { n: await countAfterKill(holder, stderr), stderr: stderr() };
  } finally {
    held?.destroy();
    await sweep(holder);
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
    await serving(h.port, h.holder);
    renameSync(node, `${node}.away`);
    h.holder.kill("SIGKILL");
    // The third attempt proves two more ticks ran after the first failure.
    const attempts = () => (h.stderr().match(/respawn-attempt/g) || []).length;
    await until(() => attempts() >= 3 || announced(h.stderr()) > 0, 15_000);
    assert.equal(announced(h.stderr()), 0, `announced a successor that was never spawned\nstderr:\n${h.stderr()}`);
    assert.ok(attempts() >= 3, `a failed spawn was not tried again\nstderr:\n${h.stderr()}`);
    const failed = h.stderr().match(/respawn failed: .*ENOENT/g) || [];
    assert.equal(failed.length, 1, `expected the failure reported once over ${attempts()} attempts, ` +
      `saw ${failed.length}\nstderr:\n${h.stderr().slice(-2000)}`);

    renameSync(`${node}.away`, node);
    await until(() => announced(h.stderr()) > 0, 15_000);
    assert.equal(announced(h.stderr()), 1, `no respawn once the spawn could succeed\nstderr:\n${h.stderr().slice(-2000)}`);
  } finally {
    try {
      if (h) await sweep(h.holder);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});
