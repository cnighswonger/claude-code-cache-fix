import { describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { HOP_ENV, OURS, cmdOf, onPort } from "./proc-helpers.mjs";

// What an orphaned proxy asks for when it heals, read off the spawn itself
// (test/fixtures/spawn-spy.cjs). The holder is a throwaway parent of this file's
// own, killed to orphan the proxy under it.
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const HOLDER = `const c = require("child_process").spawn(process.execPath, [process.env.SPY_SERVER], {
  stdio: ["ignore", "inherit", "inherit", 3],
  env: { ...process.env, CACHE_FIX_HELD_BY: String(process.pid) } });
console.log("kid " + c.pid); setInterval(() => {}, 1e6);`;

const until = async (f, ms = 15_000) => {
  for (const by = Date.now() + ms; !f() && Date.now() < by;) await new Promise((r) => setTimeout(r, 25));
  return f();
};

// Starts the proxy under a holder, optionally with a stop in flight, kills the
// holder, and returns every SPAWN the orphan reported in the half second after.
// `deploy`: a reloading holder signals its proxy and exits at once, so the proxy
// is held busy across both and wakes with the heal tick due and the signal unread.
// `then` runs against the healed orphan, `successor` as the holder it started.
// `slowBoot`, a scratch directory, holds the boot open until the holder is
// killed and the orphan has healed.
async function heal({ stopped, deploy, successor, slowBoot, then }) {
  const sock = net.createServer();
  await new Promise((r) => sock.listen(0, "127.0.0.1", r));
  const open = [];
  const upstream = net.createServer((s) => open.push(s));   // accepts, never replies
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  const gate = slowBoot && join(slowBoot, "gate");
  if (slowBoot) writeFileSync(join(slowBoot, "slow.mjs"), `import { existsSync } from "node:fs";
process.stderr.write("BOOTING\\n");
while (!existsSync(${JSON.stringify(gate)})) await new Promise((r) => setTimeout(r, 10));`);
  const env = { ...process.env, SPY_SERVER: join(root, "proxy", "server.mjs"),
    NODE_OPTIONS: `--require ${join(root, "test", "fixtures", "spawn-spy.cjs")}`,
    CACHE_FIX_PROXY_PORT: "0", CACHE_FIX_HELD_PORT: String(sock.address().port), LISTEN_FDS: "1",
    CACHE_FIX_SELF_HEAL_MS: "50", CACHE_FIX_PROXY_UPSTREAM: `http://127.0.0.1:${upstream.address().port}`,
    ...(deploy && { SPY_BUSY: "1" }), ...(successor && { SPY_SUCCESSOR: successor }),
    ...(slowBoot && { CACHE_FIX_EXTENSIONS_DIR: slowBoot }) };
  for (const k of [...HOP_ENV, "LISTEN_PID", "CACHE_FIX_SELF_HEAL"]) delete env[k];
  const holder = spawn(process.execPath, ["-e", HOLDER], { env, stdio: ["ignore", "pipe", "pipe", sock._handle.fd] });
  sock.close();   // the proxy and holder keep the listening socket; this copy must not accept
  let out = "", err = "", req, kid = 0;
  holder.stdout.on("data", (d) => { out += d; });
  holder.stderr.on("data", (d) => { err += d; });
  try {
    assert.ok(await until(() => slowBoot ? /^BOOTING/m.test(err) : /proxy listening on/.test(out)),
      `the proxy never came up: ${out}${err}`);
    kid = Number(/kid (\d+)/.exec(out)[1]);
    if (stopped) {
      req = http.request({ host: "127.0.0.1", port: env.CACHE_FIX_HELD_PORT, method: "POST", path: "/v1/messages",
        headers: { "content-type": "application/json" } });
      req.on("error", () => {});
      req.end(JSON.stringify({ model: "x", messages: [], stream: true }));
      assert.ok(await until(() => open.length), "premise: the request must be in flight at the stop");
      process.kill(kid, "SIGTERM");
      assert.ok(await until(() => /releasing the listening socket/.test(out)), "premise: the proxy must have unbound");
    }
    if (deploy) {
      process.kill(kid, "SIGWINCH");
      assert.ok(await until(() => /^BUSY/m.test(err)), `premise: the proxy never went busy: ${err}`);
      process.kill(kid, "SIGHUP");
      holder.kill("SIGKILL");
      assert.ok(await until(() => /releasing the listening socket/.test(out)), `premise: SIGHUP never landed: ${out}${err}`);
    } else {
      holder.kill("SIGKILL");
      assert.ok(await until(() => /^SPAWN /m.test(err)), `the orphan never healed: ${err}`);
      // At once: a request sent at the heal waits one second for its answer.
      if (slowBoot) writeFileSync(gate, "");
    }
    await new Promise((r) => setTimeout(r, 500));
    await then?.({ kid, port: Number(env.CACHE_FIX_HELD_PORT), out: () => out, err: () => err });
    return [...err.matchAll(/^SPAWN (.*)$/gm)].map((m) => JSON.parse(m[1]));
  } finally {
    try { req?.destroy(); } catch { }
    try { holder.kill("SIGKILL"); } catch { }
    // Only while still ours: a gone pid can be reused.
    if (kid > 1 && OURS.test(cmdOf(kid))) { try { process.kill(kid, "SIGKILL"); } catch { } }
    // What the orphan started is nobody's child, so it is found by port.
    for (const p of onPort(Number(env.CACHE_FIX_HELD_PORT))) { try { process.kill(Number(p), "SIGKILL"); } catch { } }
    for (const s of open) s.destroy();
    upstream.close();
  }
}

// A successor proxy that holds the socket from exec and accepts only when told:
// on the first SIGUSR2 it answers as a gap relay does, on the second as a
// degraded proxy. Its path is what makes it read as a proxy in the process table.
const STANDIN = `import http from "node:http";
let body;
process.on("SIGUSR2", () => {
  const first = !body;
  body = JSON.stringify(first ? { carrying: "gap-relay" } : { status: "degraded" });
  if (first) http.createServer((q, r) => { r.writeHead(503, { connection: "close" }); r.end(body); })
    .listen({ fd: 3 }, () => process.stderr.write("LISTENING\\n"));
});
setInterval(() => {}, 1e6);
process.stderr.write("STANDIN " + process.pid + "\\n");`;

// The status of a /health on a new connection, 0 when nobody answered.
const ask = (port) => new Promise((r) => {
  http.get({ host: "127.0.0.1", port, path: "/health", agent: false, timeout: 3_000 }, (s) => { s.resume(); r(s.statusCode); })
    .on("error", () => r(0)).on("timeout", function () { this.destroy(); });
});

describe("an orphaned proxy's self-heal spawn", () => {
  it("adopts its own listening socket, once", async () => {
    const spawns = await heal({ stopped: false });
    assert.equal(spawns.length, 1, `one orphan spawned ${spawns.length} holders`);
    assert.deepEqual([spawns[0].stdio[3], spawns[0].handover, spawns[0].fds], [3, "1", "1"],
      "the heal did not hand the live socket down as an adoption");
  });

  it("does not adopt a socket it has already unbound", async () => {
    const spawns = await heal({ stopped: true });
    assert.equal(spawns.length, 1, `one orphan spawned ${spawns.length} holders`);
    assert.equal(spawns[0].stdio.length, 3, "the heal passed fd 3 on after the proxy had closed it");
    assert.equal(spawns[0].handover, undefined, "the heal claimed a handover with no socket to hand over");
  });

  it("keeps accepting until another proxy answers the port", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "ccf-standin-"));
    mkdirSync(join(scratch, "proxy"));
    const successor = join(scratch, "proxy", "server.mjs");
    writeFileSync(successor, STANDIN);
    const left = /releasing the listening socket/;
    try {
      await heal({ successor, then: async ({ port, out, err }) => {
        assert.ok(await until(() => /^STANDIN \d+/m.test(err())), `the successor never ran: ${err()}`);
        const standin = Number(/^STANDIN (\d+)/m.exec(err())[1]);
        for (let i = 0; i < 5; i++) {
          assert.equal(await ask(port), 200, "nobody answered the port while the successor was not listening");
          await new Promise((r) => setTimeout(r, 200));
        }
        process.kill(standin, "SIGUSR2");
        assert.ok(await until(() => /^LISTENING/m.test(err())), `premise: the successor never listened: ${err()}`);
        await new Promise((r) => setTimeout(r, 1_500));
        assert.doesNotMatch(out(), left, "a gap relay's 503 read as a successor");
        process.kill(standin, "SIGUSR2");
        assert.ok(await until(() => left.test(out()), 10_000), "the orphan never saw the successor answer");
      } });
    } finally { rmSync(scratch, { recursive: true, force: true }); }
  });

  // The new holder places its own proxy on the socket.
  it("starts no second proxy when stopped after its heal", async () => {
    await heal({ then: async ({ kid, out }) => {
      process.kill(kid, "SIGTERM");
      assert.ok(await until(() => /releasing the listening socket/.test(out())), "premise: the orphan never stopped");
      assert.doesNotMatch(out(), /handed off/, "the orphan started a proxy beside the new holder's");
    } });
  });

  // Nobody else has answered yet, so it has nothing to leave for.
  it("does not leave on its own answer when the holder dies during its boot", async () => {
    const slowBoot = mkdtempSync(join(tmpdir(), "ccf-slow-boot-"));
    try {
      await heal({ slowBoot, then: async ({ port, out, err }) => {
        assert.ok(await until(() => /proxy listening on/.test(out())), `the boot never finished: ${err()}`);
        await new Promise((r) => setTimeout(r, 1_500));
        assert.doesNotMatch(out(), /releasing the listening socket/, "the orphan took its own answer for a successor's");
        assert.equal(await ask(port), 200, "nobody answered the port");
      } });
    } finally { rmSync(slowBoot, { recursive: true, force: true }); }
  });

  // The deploy's SIGHUP hands the socket to a live successor: a heal here
  // would leave two holders.
  it("does not heal while a deploy's SIGHUP is still unread", async () => {
    const spawns = await heal({ deploy: true });
    assert.deepEqual(spawns, [], `the orphan spawned ${spawns.length} holder(s) with a deploy's release pending`);
  });
});
