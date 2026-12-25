// Preloaded with `node --require` by self-heal-spawn.test.mjs: reports the
// self-heal's `run-service` spawn on stderr and returns a stub, so no holder is
// started. With SPY_SUCCESSOR, that script is run in the holder's place, with
// the spawn's own options. With SPY_BUSY, a SIGWINCH keeps JS busy until the holder is gone, so a
// signal sent meanwhile is still unread when the timers that came due run.
const cp = require("node:child_process");
const real = cp.spawn;
cp.spawn = (cmd, args, opts) => {
  if (!/claude-via-proxy\.mjs$/.test(String(args?.[0]))) return real(cmd, args, opts);
  process.stderr.write(`SPAWN ${JSON.stringify({
    stdio: opts.stdio, handover: opts.env.CACHE_FIX_HOLDER_HANDOVER, fds: opts.env.LISTEN_FDS })}\n`);
  if (process.env.SPY_SUCCESSOR) return real(cmd, [process.env.SPY_SUCCESSOR], opts);
  return { unref() {} };
};
// The proxy imports `spawn` by name, which is a snapshot until this refreshes it.
require("node:module").syncBuiltinESMExports();
if (process.env.SPY_BUSY) process.on("SIGWINCH", () => {
  require("node:fs").writeSync(2, "BUSY\n");
  const nap = new Int32Array(new SharedArrayBuffer(4));
  // At least 200 ms, so the heal tick is due when the loop wakes.
  for (const t0 = Date.now(), now = () => Date.now() - t0;
       (String(process.ppid) === process.env.CACHE_FIX_HELD_BY || now() < 200) && now() < 30_000;) Atomics.wait(nap, 0, 0, 5);
});
