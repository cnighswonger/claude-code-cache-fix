// The launcher leaks one `cache-fix-proxy-<port>.sha256` per proxy start and
// nothing removed them. These tests lift the shipped reaper out of the launcher
// and run it, the way proxy-held-port.test.mjs lifts holderPidOn: every slice is
// asserted, so a rename fails the test instead of quietly testing nothing.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { execFileSync, spawn } from "node:child_process";
import { HOP_ENV, freePort, onPort } from "./proc-helpers.mjs";

const LAUNCHER = fileURLToPath(new URL("../bin/claude-via-proxy.mjs", import.meta.url));
const SRC = readFileSync(LAUNCHER, "utf-8");

// Brace-counted, not regex: a lazy match stops at an inner block's close and
// yields a fragment that fails as a SyntaxError rather than a named assertion.
function lift(decl) {
  const start = SRC.indexOf(decl);
  assert.ok(start >= 0, `${decl} is gone from the launcher — this test guards nothing`);
  let depth = 0, end = -1;
  for (let i = SRC.indexOf("{", start); i < SRC.length; i++) {
    if (SRC[i] === "{") depth++;
    else if (SRC[i] === "}" && --depth === 0) { end = i + 1; break; }
  }
  assert.ok(end > start, `could not lift ${decl} whole — this test guards nothing`);
  return SRC.slice(start, end);
}

// tmpdir() is rebound to the scratch dir, so the real temp directory is never
// touched. Every callee comes with it.
function runReaper(dir, statFn = statSync) {
  return new Function("readdirSync", "statSync", "rmSync", "join", "tmpdir", "net", "bindAddr",
    `const RECORD_PREFIX = ${JSON.stringify(recordConst("RECORD_PREFIX"))};\n` +
    `const RECORD_SUFFIX = ${JSON.stringify(recordConst("RECORD_SUFFIX"))};\n` +
    // Verbatim, not a copy of the number: the inner catch swallows a
    // ReferenceError, so a constant this harness forgets to inject makes the
    // reaper collect NOTHING while every case still reports what it expected.
    `const REAP_AGE_MS = ${ageGate()};\n` +
    `${lift("function portFree(")}\n` +
    `${lift("async function reapFingerprintRecords()")}\nreturn reapFingerprintRecords();`
  )(readdirSync, statFn, rmSync, join, () => dir, net, () => "127.0.0.1");
}

// Once per launcher process, not once per spawn, and not behind
// publishFingerprint's early return.
test("the reap is driven by the supervisor, and off its startup path", () => {
  const hold = lift("function holdPort(");
  assert.ok(hold.includes("reapFingerprintRecords"),
            "holdPort does not reap — the records are never collected");
  assert.ok(!lift("function publishFingerprint(").includes("reapFingerprintRecords"),
            "publishFingerprint reaps, so it is skipped whenever publishing fails and " +
            "repeated on every respawn");
  assert.match(hold, /setTimeout\(reapFingerprintRecords, 0\)\.unref\(\)/,
               "the reap runs inline on the supervisor's startup path; a tmpdir scan " +
               "there delays the bind and destabilises the held-port suite");
  // Deferring alone does not stop it blocking: nothing the loop awaits reaches
  // the poll phase, so without a periodic yield the scan holds the event loop
  // between the bind and the first accept. Measured at 300 records: a
  // setImmediate queued first fires 13 ms into a 28 ms scan with the yield, and
  // not at all without it, at no cost to the total.
  assert.match(lift("async function reapFingerprintRecords()"), /await new Promise\(setImmediate\)/,
               "the scan never yields, so it holds the event loop for its whole pass");
});

// AGE ALONE MAKES SEVEN DAYS A DEADLINE, NOT A MARGIN. Nothing republishes a
// record, so a holder that neither respawns nor is redeployed for a week has an
// over-age record while fully live, and the next launcher to start would delete
// it: runningOurCode() then answers null and takeOver() exits 0 announcing a
// deploy that has not taken effect. A listening port is the discriminator age
// cannot be.
test("a record whose port still has a listener is kept however old it is", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ccf-fpreap-live-"));
  const srv = net.createServer();
  try {
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    const port = srv.address().port;
    const live = join(dir, `cache-fix-proxy-${port}.sha256`);
    // Derived, not fixed: a fixed port sits inside the ephemeral range, so a
    // sibling file's launcher can hold it for a whole run and portFree() then
    // answers false for a record this case expects reaped.
    const deadPort = await freePort();
    const dead = join(dir, `cache-fix-proxy-${deadPort}.sha256`);
    for (const p of [live, dead]) writeFileSync(p, "x");
    const old = Date.now() / 1000 - 30 * 86400;
    for (const p of [live, dead]) utimesSync(p, old, old);

    await runReaper(dir);

    const left = readdirSync(dir);
    assert.ok(left.includes(`cache-fix-proxy-${port}.sha256`),
              `the reaper deleted a live holder's record: ${left}`);
    assert.ok(!left.includes(`cache-fix-proxy-${deadPort}.sha256`),
              `a record for a port nothing listens on survived: ${left}`);
  } finally {
    srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// Port 0 is the value `port` carries before freePort() assigns it, and the
// finally below sweeps whatever onPort() returns. The marker ours() reads is
// CACHE_FIX_PROXY_PORT, which a proxy child legitimately carries as 0 when it
// inherits the holder's listening fd -- so a throw above the assignment aims
// the sweep at the operator's live proxy. Measured on this host: 7 processes,
// one of them the deployed ~/.local/share/cache-fix-fork/proxy/server.mjs.
test("onPort(0) selects nothing, and still selects on a real port", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ccf-onport0-"));
  const kids = [];
  try {
    mkdirSync(join(dir, "bin"));
    const stub = join(dir, "bin", "stub.mjs");
    writeFileSync(stub, "setInterval(() => {}, 1e9);\n");
    const real = await freePort();
    const spawnStub = (portValue) => {
      const env = { ...process.env, CACHE_FIX_PROXY_PORT: String(portValue) };
      for (const k of HOP_ENV) delete env[k];
      const c = spawn(process.execPath, [stub], { env, stdio: "ignore" });
      kids.push(c);
      return c;
    };
    const zero = spawnStub(0);
    const named = spawnStub(real);
    for (const c of [zero, named]) await new Promise((r) => setTimeout(r, 50));

    // THE CONTROL. Without it an empty onPort(0) proves nothing: a host with no
    // proxy at all answers [] either way.
    assert.ok(onPort(real).includes(String(named.pid)),
      `the instrument cannot see a stub on its own port ${real} -- the case below is vacuous`);

    assert.ok(!onPort(0).includes(String(zero.pid)),
      "onPort(0) selected a process carrying CACHE_FIX_PROXY_PORT=0; the sweep would SIGKILL the live proxy");
  } finally {
    for (const c of kids) { try { c.kill("SIGKILL"); } catch { /* gone */ } }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a record republished during the port probe is not reaped", async () => {
  // stat -> age check -> AWAIT portFree() -> rm. Another launcher publishes by
  // renaming `<record>.<pid>` over the record, and that await is wide enough to
  // land inside: the unlink then takes a decision made about a file that is no
  // longer there. Losing a FRESH record is not cosmetic -- runningOurCode()
  // answers null for the port, holderVerdict() reads unknown as an incumbent of
  // ours, and takeOver() exits 0 announcing a deploy that has not taken effect.
  const dir = mkdtempSync(join(tmpdir(), "ccf-fpreap-race-"));
  try {
    const port = await freePort();
    const rec = join(dir, `cache-fix-proxy-${port}.sha256`);
    writeFileSync(rec, "stale");
    const old = Date.now() / 1000 - 30 * 86400;
    utimesSync(rec, old, old);

    let republished = false;
    const racingStat = (target, ...rest) => {
      const st = statSync(target, ...rest);
      if (!republished && String(target) === rec) {
        republished = true;
        const tmp = `${rec}.99999`;
        writeFileSync(tmp, "fresh");
        renameSync(tmp, rec);
      }
      return st;                       // the STALE stat the reaper decided on
    };
    await runReaper(dir, racingStat);

    assert.ok(republished, "premise: the injected publish never fired");
    assert.ok(existsSync(rec),
              "the reaper unlinked a record republished during the port probe");
    assert.equal(readFileSync(rec, "utf8"), "fresh",
                 "a record survived, but it is not the republished one");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// THE TESTS ABOVE ALL RUN LIFTED SOURCE, SO NONE OF THEM CAN SEE WHETHER THE
// LAUNCHER EVER CALLS IT. Commenting the call out leaves every one of them green.
// This one spawns the real thing.
//
// RED HAS TO MEAN THE LAUNCHER DOES NOT REAP. Every port here comes from
// freePort(), which releases it, so another process can hold it; and a busy host
// can spend longer than the reap bound just starting node. So the bound starts at
// the launcher's own record (written once it has bound), any one of several
// stale records counts, and a launcher that exits before binding is started
// again on another port.
test("a launcher that binds reaps on the way up", { timeout: 150_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "ccf-fpreap-e2e-"));
  const record = (p) => join(dir, `cache-fix-proxy-${p}.sha256`);
  const gone = (c) => c.exitCode !== null || c.signalCode !== null;
  const tick = () => new Promise((r) => setTimeout(r, 200));
  // Asked by the test itself: the launcher's portFree() is part of what is on trial.
  const bindable = (p) => new Promise((res) => {
    const s = net.createServer();
    s.once("error", () => res(false));
    s.listen(p, "127.0.0.1", () => s.close(() => res(true)));
  });
  const stale = [], ports = [], kids = [];
  try {
    const old = Date.now() / 1000 - 30 * 86400;
    while (stale.length < 3) {
      const p = await freePort();
      if (stale.includes(p)) continue;
      stale.push(p);
      writeFileSync(record(p), "x");
      utimesSync(record(p), old, old);
    }

    // CLAUDE_CONFIG_DIR with TMPDIR, or the launcher mints its CA in the
    // operator's real ~/.claude and republishes ca-trust.d/ccf.pem — the
    // rendezvous file every sibling component reads — from under a live proxy.
    // CACHE_FIX_FORWARD_PROXY is what asks for that publish, and the reap does
    // not need a CA at all.
    const env = { ...process.env, TMPDIR: dir, CLAUDE_CONFIG_DIR: dir, CACHE_FIX_SELF_HEAL: "off" };
    for (const k of HOP_ENV) delete env[k];

    let child, port;
    const upBy = Date.now() + 90_000;
    for (let start = 1; start <= 3; start++) {
      do port = await freePort(); while (stale.includes(port) || ports.includes(port));
      ports.push(port);
      child = spawn(process.execPath, [LAUNCHER, "run-service"],
                    { env: { ...env, CACHE_FIX_PROXY_PORT: String(port) }, stdio: ["ignore", "ignore", "pipe"] });
      kids.push(child);
      const c = child;
      c.tail = "";
      c.stderr?.on("data", (d) => { c.tail = (c.tail + d).slice(-2000); });
      while (!existsSync(record(port)) && !gone(child) && Date.now() < upBy) await tick();
      if (existsSync(record(port)) || !gone(child)) break;
    }

    const written = existsSync(record(port));
    const reaped = () => stale.some((p) => !existsSync(record(p)));
    const reapBy = Date.now() + 25_000;
    while (written && !reaped() && !gone(child) && Date.now() < reapBy) await tick();

    if (written && reaped()) return;
    const free = await Promise.all(stale.map(bindable));
    const verdict = written && !gone(child) && free.includes(true)
      ? "the launcher bound its port and never reaped: the call is unreachable"
      : "no reap was seen";
    assert.fail(`${verdict}\nown record ${written ? "written" : "not written"}, ` +
      `exitCode=${child.exitCode} signal=${child.signalCode}, starts=${ports.length}, stale ports: ` +
      `${stale.map((p, i) => `${p} ${free[i] ? "free" : "taken"}`).join(", ")}\n` +
      `launcher stderr ends: ${child.tail}`);
  } finally {
    // THE HOLDER IS NOT THE ONLY PROCESS THIS STARTED. run-service spawns a
    // DETACHED standby gap-relay that only stands down for a claimant's SIGHUP,
    // so killing the launcher reparents it to init still holding the port —
    // measured, one per run. Holders first, then whatever is left on their ports,
    // the order proxy-held-port's own sweep documents. The stderr pipe is closed
    // because a survivor that inherited it would keep this file from exiting.
    for (const c of kids) { c.kill("SIGKILL"); c.stderr?.destroy(); }
    // A PORT IS NOT OWNERSHIP: a start that gave one up left it to whoever holds
    // it. Only what this case started carries `dir`: each launcher gets it as
    // TMPDIR, and its children inherit that.
    const startedHere = (pid) => {
      try {
        return (existsSync("/proc") ? readFileSync(`/proc/${pid}/environ`, "utf8")
          : execFileSync("ps", ["-wwEo", "command=", "-p", pid], { encoding: "utf8" })).includes(dir);
      } catch { return false; } // gone, or not ours to read
    };
    for (const port of ports) {
      for (const p of onPort(port).filter(startedHere)) {
        try { process.kill(Number(p), "SIGKILL"); } catch { /* gone */ }
      }
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

// THE CEILING IS INVISIBLE FROM THE DIRECTORY. Without it listen() throws
// ERR_SOCKET_BAD_PORT, the reaper's inner catch keeps the record, and a fixture
// asserting "the record survived" passes either way — measured, that case stayed
// green with the guard deleted. Asked of the predicate the two differ: answer
// false, or reject.
test("portFree answers false outside the port range, rather than throwing", async () => {
  const portFree = new Function("net", "bindAddr",
    `${lift("function portFree(")}\nreturn portFree;`)(net, () => "127.0.0.1");
  assert.equal(await portFree("70000"), false, "a port above 65535 reached listen()");
  assert.equal(await portFree("0"), false, "port 0 reached listen(), which takes a random port");
  assert.equal(await portFree("-1"), false);
});

test("a stale record is removed, and anything a live holder may still own is kept", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ccf-fpreap-"));
  try {
    const stalePort = await freePort();
    const stale = join(dir, `cache-fix-proxy-${stalePort}.sha256`);
    // Fixed numbers, below any port freePort() returns, so they cannot collide
    // with the derived one above. None of the 900x names reaches portFree, so
    // only the name has to be distinct.
    const fresh = join(dir, "cache-fix-proxy-9002.sha256");
    // A holder that merely lives long: nothing republishes, so its mtime is its
    // launch time and a short gate would reap a live proxy's own record.
    const longLived = join(dir, "cache-fix-proxy-9003.sha256");
    // Just inside the gate: pins the number, not merely its sign.
    const nearGate = join(dir, "cache-fix-proxy-9005.sha256");
    // A concurrent launcher's in-flight write. publishFingerprint writes
    // `<record>.<pid>` and renames; that name carries RECORD_PREFIX, so only the
    // suffix check stands between this reaper and someone else's pending rename.
    // Left FRESH, because that is the only state a pending rename is ever in.
    const inflight = join(dir, "cache-fix-proxy-9006.sha256.99999");
    // The same name over the gate. A rename pends for microseconds, so at eight
    // days it is a crashed publish -- and the suffix test skips it forever, so
    // nothing in this file or any other ever collects it.
    const abandoned = join(dir, "cache-fix-proxy-9007.sha256.99998");
    // Ends in .sha256 on purpose: with any other suffix endsWith() alone saves
    // it and an empty prefix would pass.
    const alien = join(dir, "cache-fix-ca-scratch-keepme.sha256");
    // Over-age, so it DOES reach portFree: a name with no port in it is not this
    // reaper's to judge, and asking the kernel to bind NaN throws rather than
    // answering.
    const unparsed = join(dir, "cache-fix-proxy-healthcheck.sha256");
    // The range edges, both over-age so they DO reach portFree. Port 0 is a name
    // older launcher versions demonstrably wrote, and it is the worst one to get
    // wrong: listen(0) binds a random free port and always succeeds, so without
    // the floor the probe would call every port-0 record collectable.
    const zero = join(dir, "cache-fix-proxy-0.sha256");
    for (const p of [stale, fresh, longLived, nearGate, alien, inflight, abandoned, unparsed, zero]) writeFileSync(p, "x");
    const age = (p, days) => utimesSync(p, Date.now() / 1000 - days * 86400, Date.now() / 1000 - days * 86400);
    age(stale, 8); age(longLived, 3); age(nearGate, 6); age(alien, 8); age(abandoned, 8); age(unparsed, 8);
    age(zero, 8);

    await runReaper(dir);

    const left = readdirSync(dir).sort();
    assert.ok(!left.includes(`cache-fix-proxy-${stalePort}.sha256`), `the stale record survived: ${left}`);
    assert.ok(left.includes("cache-fix-proxy-9002.sha256"), `the fresh record was removed: ${left}`);
    assert.ok(left.includes("cache-fix-proxy-9003.sha256"),
              `a 3-day-old record was reaped: a holder up that long loses its own record — ${left}`);
    assert.ok(left.includes("cache-fix-proxy-9005.sha256"),
              `a 6-day-old record was reaped: the gate is shorter than 7 days — ${left}`);
    assert.ok(left.includes("cache-fix-proxy-9006.sha256.99999"),
              `the reaper took a concurrent launcher's pending write — ${left}`);
    assert.ok(!left.includes("cache-fix-proxy-9007.sha256.99998"),
              `an eight-day-old <record>.<pid> survived: no reaper anywhere collects it — ${left}`);
    assert.ok(left.includes("cache-fix-ca-scratch-keepme.sha256"),
              `the reaper took a name that is not its own: ${left}`);
    assert.ok(left.includes("cache-fix-proxy-healthcheck.sha256"),
              `the reaper judged a name it cannot parse a port out of: ${left}`);
    assert.ok(left.includes("cache-fix-proxy-0.sha256"),
              `port 0 was probed: listen(0) takes a random port and always succeeds — ${left}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// BOTH HALVES OF THE NAME, from the launcher's own constants. A hardcoded copy
// here drifts silently the other way: the reaper would match nothing and collect
// nothing, with every case in this file still green.
function ageGate() {
  const m = SRC.match(/const REAP_AGE_MS = ([^;]+);/);
  assert.ok(m, "REAP_AGE_MS is gone — the two reapers can drift to different gates");
  assert.match(lift("async function reapFingerprintRecords()"), /REAP_AGE_MS/,
               "the reaper no longer reads the shared gate");
  return m[1];
}

function recordConst(name) {
  const m = SRC.match(new RegExp(`const ${name} = "([^"]+)";`));
  assert.ok(m, `${name} is gone — the writer and the reaper can drift apart again`);
  assert.ok(lift("function fingerprintPath(").includes(name),
            `fingerprintPath no longer builds the name from ${name}`);
  return m[1];
}
