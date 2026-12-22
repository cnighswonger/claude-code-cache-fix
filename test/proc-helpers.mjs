// Process and port helpers shared by every test file that signals a pid or
// needs an unused port.
//
// One copy, because the four hand-rolled ones cost a test whose entire job was
// to keep them in sync: `no test file signals a pid it knows only by port` in
// suite-collection.test.mjs pinned the OURS expression in each file and checked
// there was exactly one lsof call in each. That guard is deleted with this
// module — a shared definition cannot drift, so there is nothing left to police.
// The drift was already starting: `listeners` was byte-identical in three files
// and an arrow function in a fourth, and freePort had three different shapes.

import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";

// NEVER SIGNAL A PID WE KNOW ONLY BY PORT. freePort() binds 0, reads the number
// and CLOSES, so the OS can hand it to a NEIGHBOURING TEST FILE — node:test runs
// files concurrently and several of them listen in-process. Every caller signals
// or counts what listeners() returns, so an unfiltered answer kills another
// runner: measured, and it is CI run 32087202771.
//
// The predicate is the COMMAND LINE, and it was got wrong twice before landing
// here: matching `node` alone claims every node process on the box, and matching
// a bare filename claims a test file that happens to be named for one of ours.
// A path segment of `bin/` or `proxy/` ending in `.mjs` is what only our
// binaries have.
export const OURS = /\/(?:bin|proxy)\/[\w.-]+\.mjs\b/;

// The command line of a pid, or "" if it is gone. Every case has to tell a
// holder from a proxy from a standby relay, and they are only distinguishable
// by what they are running.
export const cmdOf = (pid) => {
  try { return execFileSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8" }); }
  catch { return ""; }
};

// Whoever is LISTENING on a port, by port rather than by parentage. The
// self-heal spawns a DETACHED successor, so it is nobody's child and `pgrep -P`
// cannot see it — the only durable handle on it is the address it took.
//
// Filtered HERE and not at the call sites, because it already existed at some of
// them and the rest never got it.
export function listeners(port) {
  try {
    return execFileSync("lsof", ["-nP", "-t", `-iTCP@127.0.0.1:${port}`, "-sTCP:LISTEN"],
                        { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
      .trim().split("\n").filter(Boolean)
      .filter((p) => OURS.test(cmdOf(p)));
  } catch { return []; }
}

// EVERY FIXTURE ON A PORT, LISTENING OR NOT.
//
// listeners() is `lsof -sTCP:LISTEN`, so it finds a process only while it HOLDS
// THE LISTEN. The standby's whole job is to hand the listen on and keep carrying
// the address, so after a handover it is a live process no sweep can see.
// Measured, two orphans side by side:
//   pid=2404217 ppid=1 port=45855  lsof-sees-it=0   bin/gap-relay.mjs
//   pid=2406768 ppid=1 port=41031  lsof-sees-it=1   bin/gap-relay.mjs
// The invisible ones accumulate — ten at once here, the oldest 788 s, across
// files and runs — and they hold ports and CPU that the NEXT file's readiness
// assertions then time out on. Every "node 20 flake" on this branch has had that
// shape, including a runner found at 414 s with zero CPU, wedged rather than slow.
//
// THE PORT A FIXTURE WAS GIVEN IS IN ITS ENVIRONMENT AND STAYS THERE. That is
// the identifier that survives handing the listen on. Both markers are read
// because the trio does not agree on one: measured on a live trio,
//   claude-via-proxy.mjs  CACHE_FIX_PROXY_PORT=<port>   (no HELD_PORT)
//   gap-relay.mjs         both
//   proxy/server.mjs      CACHE_FIX_HELD_PORT=<port>, PROXY_PORT=0
//
// Still filtered by OURS, for the same reason listeners() is: a port number is
// not ownership, and freePort() hands the same number to neighbouring files.
export function ours(port) {
  const want = new RegExp(`CACHE_FIX_(?:HELD|PROXY)_PORT=${Number(port)}(?:\\s|$)`);
  const out = [];
  try {
    // Linux: /proc is authoritative and needs no shell-out.
    for (const pid of readdirSync("/proc")) {
      if (!/^\d+$/.test(pid)) continue;
      let env = "";
      try { env = readFileSync(`/proc/${pid}/environ`, "utf8").replace(/\0/g, " "); } catch { continue; }
      if (want.test(env) && OURS.test(cmdOf(pid))) out.push(pid);
    }
    return out;
  } catch { /* no /proc: ask ps below */ }
  try {
    // macOS: `ps -wwE` prints the environment after the command. Verified there.
    const rows = execFileSync("ps", ["-wwEo", "pid=,command="],
                              { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    for (const line of rows.split("\n")) {
      const m = /^\s*(\d+)\s+(.*)$/.exec(line);
      if (m && want.test(m[2]) && OURS.test(m[2])) out.push(m[1]);
    }
  } catch { /* no ps either: the caller falls back to listeners() */ }
  return out;
}

// A port nobody is listening on RIGHT NOW. It is released before the caller
// uses it — see the OURS note above for what that costs and how it is bounded.
export async function freePort() {
  const s = net.createServer();
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const p = s.address().port;
  await new Promise((r) => s.close(r));
  return p;
}

// EVERY variable that can give a child an outbound hop, in one list because six
// fixtures scrub it and a per-fixture copy is how one gets missed. It was: five
// of them dropped the four *_PROXY names and none dropped the two CACHE_FIX
// ones, which the relay reads FIRST (bin/gap-relay.mjs) — so a maintainer behind
// a corp proxy ran the suite, the relay carried to it, and its host:port went
// into the 503 body that a failure message now prints. This repo is public and
// that is the hostname-port class its hygiene rule bans.
export const HOP_ENV = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy",
                        "ALL_PROXY", "all_proxy",
                        "CACHE_FIX_UPSTREAM_PROXY", "CACHE_FIX_REQUIRE_HOP",
                        "CACHE_FIX_FALLBACK_PROXIES"];

// THE CLEANUP SET: everything on this port, listening or not. listeners() alone
// misses a standby that has handed its listen on — measured, ten such orphans at
// once, the oldest 788 s, accumulating across files and runs until a later
// file's readiness assertion times out on the CPU and ports they hold. See
// ours() for the mechanism and the two markers it reads.
export const onPort = (port) => [...new Set([...listeners(port), ...ours(port)])];

// A HOP THAT STAYS DEAD. A freePort() number is only free until the next asker,
// and a neighbouring file asks constantly, so a case that walks a chain for 2.5 s
// can find a listener on the address it meant as unreachable. Port 1 is not a
// number a neighbour can ask for: freePort() and every other bind to 0 draw from
// the ephemeral range (32768 up on Linux, 49152 on macOS and Windows), and
// nothing in this suite binds a fixed low port. Nothing listens
// there either, so a probe is refused at once (5 ms measured), as a closed
// ephemeral port was. (Measured: a case whose dead hop was bound hung where an
// unoccupied one finishes in about four seconds.)
export const DEAD_HOP = "http://127.0.0.1:1";

export const hit = (port) => http.get({ host: "127.0.0.1", port, path: "/health", agent: false });
// "ok", "ERR:<status> <body>", an error code, or "HUNG" once `ms` pass in silence.
export const verdict = (r, ms) => new Promise((res) => {
  r.on("response", (q) => {
    let b = ""; q.on("data", (d) => (b += d));
    q.on("end", () => res(q.statusCode === 200 ? "ok" : `ERR:${q.statusCode} ${b.slice(0, 160)}`));
  });
  // Timers run before the poll phase, so after a runner stall a reply that is
  // already on the socket would read as HUNG. One turn lets it be delivered first.
  r.setTimeout(ms, () => setImmediate(() => { r.destroy(); res("HUNG"); }));
  r.on("error", (e) => res(e.code || "ERR"));
});

// Polls find() every 50 ms until it answers non-null; throws `timedOut` one whole
// sleep after the budget. The deadline is read BEFORE each sleep: a sleep a runner
// stall outlasts ends in the timers phase, ahead of the poll phase that delivers
// what the stall left in the pipe, so reading it after would throw on a stamp
// already there.
export async function pollFor(find, budgetMs, timedOut) {
  const by = Date.now() + budgetMs;
  let expired = false;
  for (;;) {
    const hit = find();
    if (hit != null) return hit;
    if (expired) throw new Error(timedOut);
    expired = Date.now() > by;
    await new Promise((r) => setTimeout(r, 50));
  }
}

// How many "cannot start <ms>" stamps a stand-in logged before `from + windowMs`,
// by ITS clock. A count taken off the stream when the runner gets to it says how
// much the runner had drained, and a runner stalled by a neighbour's synchronous
// lsof drains late or not at all. So wait until a stamp past the window exists
// (everything before it has been delivered) and count only inside it. A stamp
// counts once its newline has arrived: a chunk boundary can cut one short, and
// a cut-off number reads as a smaller one.
export function triesWithin(stderr, from, windowMs, budgetMs = 8_000) {
  const end = from + windowMs;
  return pollFor(() => {
    const stamps = [...stderr().matchAll(/cannot start (\d+)\n/g)].map((m) => Number(m[1]));
    return stamps.some((t) => t >= end) ? stamps.filter((t) => t < end).length : null;
  }, budgetMs, `no try was logged after the ${windowMs}ms window within ${budgetMs}ms: the stand-in stopped respawning`);
}
