// waitForHolder() polls a real readiness signal (probeHealth's /health 200),
// so the ceiling is a worst case, never a fixed timer — but the poll itself
// must be THROTTLED, or a holder that never binds spins the loop against a
// closed port for the whole ceiling instead of leaving it CPU to boot in.
//
// Behavioural, not textual: this drives waitForHolder against a probe that
// never comes up and counts ATTEMPTS over a short ceiling. A 100ms throttle
// over a 1s ceiling makes roughly 10 attempts; an unthrottled spin makes
// thousands in the same window.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { freePort, listeners, waitForHolder } from "./proc-helpers.mjs";

describe("waitForHolder throttles its poll", () => {
  it("does not spin: attempts stay bounded over the ceiling, and it still returns the last ERR", async () => {
    let attempts = 0;
    // A VARYING body, so returning the FIRST probe result and returning the
    // LAST are distinguishable — a constant body cannot test pass-through-of-last.
    const neverUp = async () => { attempts++; return `ERR:${attempts}`; };
    const body = await waitForHolder(0, { ceilingMs: 1_000, probe: neverUp });
    assert.equal(body, `ERR:${attempts}`);
    assert.ok(attempts >= 2 && attempts < 50,
      `expected a throttled poll (2-49 attempts over 1s) — got ${attempts}, so the loop is either ` +
      `spinning unthrottled or not polling at all`);
  });

  it("defaults ceilingMs to 25s, and to 60s for a child that is still alive, neither side", async () => {
    // Mock Date.now() with a fixed step sequence: 0 at "up" computation, then
    // a boundary value at the first loop check — the loop's `Date.now() < up`
    // is strict, so pinning BOTH sides needs two runs: a first check reading
    // 25_000 (the constant itself) must already have given up (any default
    // > 25_000 fires a second probe), and one reading 24_999 must still be
    // polling (any default < 25_000 exits after one). Infinity on every later
    // check, so an arbitrarily wrong default fails fast instead of hanging
    // the loop (and the case) forever.
    const origDateNow = Date.now;
    const probeCallsAt = async (firstCheck, child) => {
      const times = [0, firstCheck, Infinity];
      let n = -1;
      Date.now = () => times[Math.min(++n, times.length - 1)];
      let calls = 0;
      const neverUp = async () => { calls++; return "ERR:refused"; };
      try {
        await waitForHolder(0, { child, probe: neverUp });
      } finally {
        Date.now = origDateNow;
      }
      return calls;
    };
    assert.equal(await probeCallsAt(25_000), 1,
      `at the 25s mark itself the wait must already have given up (1 probe call) — ` +
      `got a second probe, so the default is greater than 25_000`);
    assert.equal(await probeCallsAt(24_999), 2,
      `one ms short of 25s the wait must still be polling (2 probe calls) — ` +
      `got only 1, so the default is less than 25_000`);
    const alive = { exitCode: null, signalCode: null };
    assert.equal(await probeCallsAt(59_999, alive), 2, "with a live child the default is less than 60_000");
    assert.equal(await probeCallsAt(60_000, alive), 1, "with a live child the default is greater than 60_000");
  });
});

describe("waitForHolder with the launcher it spawned", () => {
  it("does not take a stranger's 200 for the child's own", async () => {
    // Another of OURS by its path, so only the pid can tell it from the child.
    const dir = mkdtempSync(join(tmpdir(), "ccf-stranger-"));
    mkdirSync(join(dir, "proxy"));
    const script = join(dir, "proxy", "server.mjs");
    writeFileSync(script,
      `import net from "node:net";\n` +
      `const s = net.createServer().listen(0, "127.0.0.1", () => console.log(s.address().port));\n`);
    const stranger = spawn(process.execPath, [script], { stdio: ["ignore", "pipe", "ignore"] });
    try {
      const port = await new Promise((res, rej) => {
        stranger.stdout.once("data", (d) => res(Number(d)));
        stranger.once("exit", (code, sig) => rej(new Error(`the stranger exited ${code ?? sig} before it was up`)));
      });
      assert.ok(listeners(port).includes(String(stranger.pid)), "premise: listeners() must count the stranger");
      // A live child that is not on the port. The 200 is stubbed: the question
      // is whose it is.
      const child = { pid: process.pid, exitCode: null, signalCode: null };
      const body = await waitForHolder(port, { child, ceilingMs: 0, probe: async () => "ok" });
      assert.match(body, /^ERR:200, but the child was not seen on the port/,
        "a stranger's 200 counted as the child's, or the wait did not say what it saw");
    } finally {
      stranger.kill("SIGKILL");
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("ends on the child's exit, trusting no later 200, with its stderr already read", async () => {
    // A stand-in for an exited child, so no process has to start in time. Its
    // last line arrives after the wait has begun, so it is readable only if the
    // wait held on for the stream to end.
    const child = { exitCode: 3, signalCode: null, stderr: new PassThrough() };
    let err = "";
    child.stderr.on("data", (d) => { err += d; });
    let probes = 0;
    // Only a helper that misses the exit ever reaches this ceiling.
    const wait = waitForHolder(0, { child, ceilingMs: 1_000, probe: async () => (++probes > 1 ? "ok" : "ERR:refused") });
    setImmediate(() => child.stderr.end("cannot bind"));
    assert.match(await wait, /^ERR:child exited.*\b3\b/);
    assert.equal(probes, 1, "the wait polled on after the child's exit");
    assert.equal(err, "cannot bind");
  });
});

describe("freePort", () => {
  it("draws from below every platform's ephemeral range", async () => {
    for (let i = 0; i < 20; i++) {
      const p = await freePort();
      // Linux starts that range at 32768, macOS and Windows at 49152.
      assert.ok(p > 1024 && p < 32_768 && p !== 9801,
        `${p} is a number the kernel may hand to a neighbour's listen(0), or the proxy's default`);
    }
  });
});
