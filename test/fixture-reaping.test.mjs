// A FIXTURE THAT STOPPED LISTENING IS STILL A FIXTURE.
//
// Every held-port/handover case sweeps its ports through listeners(), which is
// `lsof -sTCP:LISTEN`. That finds a process only while it HOLDS THE LISTEN — and
// the standby's whole job is to hand the listen on and keep carrying the
// address. After a handover it is a live process that no sweep can see.
//
// Measured on this box, one orphan of each kind side by side:
//   pid=2404217 ppid=1 port=45855  lsof-sees-it=0   bin/gap-relay.mjs
//   pid=2406768 ppid=1 port=41031  lsof-sees-it=1   bin/gap-relay.mjs
// The invisible ones accumulate: ten at once, the oldest 788 s, across files and
// runs. They hold ports and CPU, and the next file's readiness assertions time
// out on them — which is the shape every "node 20 flake" on this PR has had.
//
// So cleanup must identify a fixture by something that survives handing the
// listen on. The port it was GIVEN is in its environment and stays there.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { cmdOf, listeners, lsofListeners, ours } from "./proc-helpers.mjs";

// Resolves to the first line a child prints, so no case sleeps to wait for it.
const firstLine = (kid) => new Promise((resolve, reject) => {
  kid.stdout.once("data", (d) => resolve(String(d).trim()));
  kid.once("exit", (code) => reject(new Error(`child exited ${code} before it listened`)));
});


describe("fixture reaping", () => {
  it("probes listeners and command lines without a subprocess where /proc exists",
     { skip: !existsSync("/proc/net/tcp") && "no /proc on this host" }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "ccf-probe-"));
    mkdirSync(join(dir, "bin"), { recursive: true });
    // Two listening processes: one whose path matches OURS, one that does not.
    const server = `require("node:net").createServer().listen(0, "127.0.0.1", ` +
      `function () { console.log(this.address().port); });`;
    const script = join(dir, "bin", "listener.mjs");
    writeFileSync(script,
      `import { createRequire } from "node:module";\n` +
      `const require = createRequire(import.meta.url);\n${server}\n`);
    const stdio = ["ignore", "pipe", "ignore"];
    const kid = spawn(process.execPath, [script], { stdio });
    const stranger = spawn(process.execPath, ["-e", server], { stdio });
    const path = process.env.PATH;
    try {
      const [port, theirs] = (await Promise.all([firstLine(kid), firstLine(stranger)])).map(Number);
      const free = await new Promise((r) => {
        const s = net.createServer();
        s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); });
      });

      // An empty directory as PATH: neither lsof nor ps can be started.
      process.env.PATH = dir;
      const got = listeners(port);
      const cmd = cmdOf(kid.pid);
      const none = listeners(free);
      const foreign = listeners(theirs);
      process.env.PATH = path;

      assert.deepEqual(got, [String(kid.pid)]);
      assert.equal(cmd, `${process.execPath} ${script}`);
      assert.deepEqual(none, []);
      assert.deepEqual(foreign, [], "a listener that does not match OURS was returned");
      assert.deepEqual(lsofListeners(port), got);
      assert.deepEqual(lsofListeners(free), []);
    } finally {
      process.env.PATH = path;
      kid.kill("SIGKILL");
      stranger.kill("SIGKILL");
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("finds a fixture that is no longer listening", async () => {
    assert.equal(typeof ours, "function",
      "proc-helpers exports no ours() — cleanup can still only see listeners, and a " +
      "standby that handed its listen on survives every sweep");

    // A stand-in that LIVES, carries the marker, and never listens: the end
    // state of a standby after it hands the listen on. gap-relay itself cannot
    // play this part — without CACHE_FIX_STANDBY_PARENT it refuses and exits 1,
    // which is the behaviour round 2 of the review verified, so a fixture built
    // on it is dead before the sweep runs (measured: alive=false).
    //
    // Under bin/*.mjs because OURS is a path predicate: a port number is not
    // ownership, and the sweep must keep refusing anything that is not ours.
    const dir = mkdtempSync(join(tmpdir(), "ccf-reap-"));
    mkdirSync(join(dir, "bin"), { recursive: true });
    const script = join(dir, "bin", "standin.mjs");
    writeFileSync(script, "setTimeout(() => {}, 20000);\n");

    const port = await new Promise((r) => {
      const s = net.createServer();
      s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); });
    });
    const env = { ...process.env, CACHE_FIX_HELD_PORT: String(port) };
    const kid = spawn(process.execPath, [script], { env, stdio: ["ignore", "ignore", "ignore"] });
    try {
      await new Promise((r) => setTimeout(r, 600));
      // PREMISE: it is alive, or "the sweep did not find it" is trivially true.
      assert.doesNotThrow(() => process.kill(kid.pid, 0),
        "the stand-in died before the sweep ran, so this case measures nothing");

      // PREMISE: the existing sweep really is blind to it, or this case would
      // pass against a listeners() that already covered the gap.
      assert.deepEqual(listeners(port), [],
        "listeners() found a process that is not listening — re-read this case, its premise is gone");

      assert.ok(ours(port).includes(String(kid.pid)),
        `ours(${port}) did not find pid ${kid.pid}, a live fixture carrying that port ` +
        `in its environment. Cleanup keyed on the listen leaves these behind, and they ` +
        `are what later files' readiness assertions time out on`);
    } finally {
      try { kid.kill("SIGKILL"); } catch { }
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
