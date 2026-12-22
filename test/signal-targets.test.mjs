// What a test run may signal. node:test runs files concurrently, each file picks
// ephemeral ports of its own, and a number one case let go can later be a
// neighbour's, so a pid found on a port is not ours for that.
import { it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs, { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { withDeadline } from "./child-deadline.mjs";
import { byEnv, onPort, orphanTargets, ours, sweepTargets } from "./proc-helpers.mjs";

// byEnv() as it runs where there is no /proc, on any host: /proc reads as absent and
// `ps` is a stub that, like BSD ps, lists a process with no terminal only under `x`.
// Its one row is a detached proxy of this runner. Nothing is spawned or signalled.
const withoutProc = (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ccf-ps-"));
  // The filler takes the listing past execFileSync's 1 MiB default, as a real `x`
  // listing with every environment in it can.
  writeFileSync(join(dir, "rows"), `1 ${"-".repeat(2 ** 21)}\n` +
    `4242 node proxy/server.mjs CACHE_FIX_PROXY_PORT=0 CACHE_FIX_HELD_PORT=5555 CACHE_FIX_TEST_LINEAGE=sweep-${process.pid}\n`);
  writeFileSync(join(dir, "ps"), `#!/bin/sh\ncase "$1" in *x*) cat '${join(dir, "rows")}';; esac\n`, { mode: 0o755 });
  const path = process.env.PATH;
  process.env.PATH = `${dir}:${path}`;
  const mock = t.mock.method(fs, "readdirSync", () => { throw new Error("no /proc"); });
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
    process.env.PATH = path;
    rmSync(dir, { recursive: true, force: true });
  });
};

it("without /proc, a process with no terminal is still found on its port", (t) => {
  withoutProc(t);
  assert.deepEqual(ours(5555), ["4242"]);
});

// Port 0 asks for any free port, so a proxy told that is on no port a test registered.
it("port 0 selects nothing", (t) => {
  withoutProc(t);
  assert.deepEqual(ours(0), ["4242"], "the stand-in does not carry port 0, so this measures nothing");
  assert.deepEqual(onPort(0), []);
  assert.deepEqual(sweepTargets([0]), []);
});

// A file's after() sweep SIGHUPs whatever sweepTargets() names on the ports it
// registered, and a number it let go can later be a NEIGHBOUR's: that launcher
// listens there and matches OURS. Selected here and signalled by nobody: our own
// child, an orphan that carries this runner's lineage tag (the leaked successor
// the sweep exists for), and the two strangers, a neighbour's live launcher and a
// parentless process of nobody's lineage. ppid 1 alone cannot tell the second
// stranger from the orphan: init adopts both.
it("the sweeps select our own child and our orphan on a registered port, never a stranger's, and a case's only its own", { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "ccf-sweep-"));
  mkdirSync(join(dir, "bin"));
  const holder = join(dir, "bin", "holder.mjs");
  writeFileSync(holder, `import net from "node:net";
const s = net.createServer(() => {});
s.listen(0, "127.0.0.1", () => process.stdout.write(s.address().port + " " + process.pid + "\\n"));
s.unref();
setTimeout(() => {}, 60_000);
`);
  const run = `${JSON.stringify(process.execPath)} ${JSON.stringify(holder)}`;
  const pids = [];
  const tagged = (tag) => ({ ...process.env, CACHE_FIX_TEST_LINEAGE: tag });
  const up = (cmd, args, env = process.env) => {
    const child = spawn(cmd, args, { env, stdio: ["ignore", "pipe", "ignore"] });
    return withDeadline(new Promise((res) => child.stdout.once("data", (d) => {
      const [port, pid] = String(d).split(" ").map(Number);
      pids.push(pid);
      res({ port, pid });
    })), 10_000, child, "the stand-in never announced its port");
  };
  try {
    const mine = await up(process.execPath, [holder]);
    const stranger = await up("sh", ["-c", `${run}; true`], tagged(`sweep-${process.pid + 1}`));
    const orphan = await up("sh", ["-c", `${run} &`]);
    const foreign = await up("sh", ["-c", `${run} &`], tagged(undefined));
    // A sibling case's live tree: a tagged launcher (our child) over its proxy, and one level deeper.
    const nested = await up("sh", ["-c", `${run}; true`]);
    const deep = await up("sh", ["-c", `sh -c '${run}; true'; true`]);
    const got = new Set(sweepTargets([mine.port, stranger.port, orphan.port, foreign.port]).map(Number));
    assert.deepEqual(got, new Set([mine.pid, orphan.pid]),
      `selected ${[...got]}; own child ${mine.pid} and our orphan ${orphan.pid} belong to the sweep, ` +
      `neither the neighbour's ${stranger.pid} nor the untagged orphan ${foreign.pid} does`);
    // The per-case cleanup runs while sibling cases are live: a sibling's launcher is a
    // child of this runner that carries the tag, and its proxy sits under it. Only the
    // orphan, whose parent is outside this lineage, is taken.
    const per = orphanTargets([mine.port, orphan.port, nested.port, deep.port]).map(Number);
    assert.deepEqual(per, [orphan.pid],
      `per-case cleanup selected ${per}; live ${mine.pid}, ${nested.pid} and ${deep.pid} are a sibling case's launcher and its descendants`);
    // A CASE'S OWN SWEEP IS KEYED BY ITS CASE MARKER: every case of one file shares the
    // runner's lineage, so a sibling's launcher, live or detached, is inside it. Only
    // this case's own are taken, its orphan and its live child alike: not a sibling's live
    // child, not a sibling's detached successor (70 starts with 7), not another runner's
    // case 7, not our own child that carries no case marker.
    const cased = (n) => ({ ...process.env, CACHE_FIX_TEST_CASE: String(n) });
    const own = await up("sh", ["-c", `${run} &`], cased(7));
    const liveOwn = await up(process.execPath, [holder], cased(7));
    const sibling = await up(process.execPath, [holder], cased(8));
    const successor = await up("sh", ["-c", `${run} &`], cased(70));
    const other = await up("sh", ["-c", `${run} &`], { ...cased(7), CACHE_FIX_TEST_LINEAGE: `sweep-${process.pid + 1}` });
    const keyed = new Set(sweepTargets([own.port, liveOwn.port, sibling.port, successor.port, other.port, mine.port], 7).map(Number));
    assert.deepEqual(keyed, new Set([own.pid, liveOwn.pid]),
      `case 7 selected ${[...keyed]}; only its own orphan ${own.pid} and live child ${liveOwn.pid} belong to it, not the sibling's child ${sibling.pid}, ` +
      `its detached successor ${successor.pid}, another runner's case 7 ${other.pid}, or the unmarked ${mine.pid}`);
    // AND THE ENVIRON IS READ ONLY FOR THE PIDS ASKED ABOUT. Scanning every process
    // costs one ps per tagged OURS process on the box, and the tag is on all of this
    // runner's launchers: measured, that starved the cases running beside a sweep.
    assert.deepEqual(byEnv(/CACHE_FIX_TEST_LINEAGE=/, [String(mine.pid)]), [String(mine.pid)],
      "byEnv answered for pids it was not asked about, so every sweep pays for the whole box");
  } finally {
    for (const p of pids) try { process.kill(p, "SIGKILL"); } catch { }
    rmSync(dir, { recursive: true, force: true });
  }
});

// Every other signal site reads its targets from the same place, so the row above
// covers them only if they all go through sweepTargets(): a pid taken from onPort,
// ours() or listeners() in any test file signals a neighbour's live launcher once the
// OS recycles the number. Static, because each site selects inline. Every process.kill
// is walked back through the nearest earlier binding of each name it reads (a loop
// variable, a parent read with ps) and must not arrive at any of those calls.
// Straight-line only: a name re-bound on a branch is followed through its last
// binding alone.
const fromPort = (src, expr, at) =>
  /\b(?:listeners|onPorts?|ours)\(/.test(expr) ||
  [...expr.matchAll(/(?<![.\w])[A-Za-z_]\w*/g)].some(([name]) => {
    const last = [...src.slice(0, at).matchAll(new RegExp(`\\b${name}(?: = | of )([^;{]*)`, "g"))].pop();
    return last !== undefined && fromPort(src, last[1], last.index);
  });

it("no test file takes signal targets straight from onPort, ours() or listeners(), only through sweepTargets", () => {
  // The walk has to know every lookup that selects by port number alone.
  for (const lookup of ["listeners", "onPort", "ours"]) {
    const loop = `for (const p of ${lookup}(port)) `;
    assert.ok(fromPort(loop, "p", loop.length), `a signal fed from ${lookup}(port) passes this guard`);
  }
  const dir = fileURLToPath(new URL(".", import.meta.url));
  const bad = [];
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".test.mjs") && f !== "signal-targets.test.mjs")) {
    const src = readFileSync(join(dir, f), "utf8").replace(/^[ \t]*\/\/.*$/gm, "");
    for (const k of src.matchAll(/process\.kill\((?!\))([^,;]*)/g)) {
      const before = src.slice(0, k.index);
      if (fromPort(src, before.split(/[;{}]/).pop() + k[1], k.index)) bad.push(`${f}:${before.split("\n").length}`);
    }
  }
  assert.deepEqual(bad, [], `these signal a pid selected on a port without the lineage filter: ${bad}`);
});

// The helper protects only the per-case cleanups that select through it. proxy-server's
// takes orphans; proxy-held-port's cases run side by side in one runner, so each signals
// only what carries its own case tag (the file's after() sweeps every port it handed out).
it("the per-case cleanup sweeps select through orphanTargets, or through their case tag", () => {
  const server = readFileSync(new URL("./proxy-server.test.mjs", import.meta.url), "utf8");
  const reload = /it\("a successor serves the inherited socket while the old process is still streaming[\s\S]*?\n  \}\);/.exec(server)?.[0];
  assert.ok(reload, "the reload case that sweeps its orphans moved, so this no longer guards anything");
  assert.match(reload, /const owners = orphanTargets\(/,
    "proxy-server: its per-case cleanup selects with sweepTargets(), which also signals our own live children");
  const src = readFileSync(new URL("./proxy-held-port.test.mjs", import.meta.url), "utf8").replace(/^[ \t]*\/\/.*$/gm, "");
  const bad = [...src.matchAll(/\b(?:sweepTargets|orphanTargets)\(([^)]*)\)/g)]
    .filter(([, args]) => args !== "usedPorts" && args !== "[port], caseId")
    .map((m) => `:${src.slice(0, m.index).split("\n").length}`);
  assert.deepEqual(bad, [], `proxy-held-port sweeps with no case tag, so they can signal a sibling case's launcher: ${bad}`);
});
