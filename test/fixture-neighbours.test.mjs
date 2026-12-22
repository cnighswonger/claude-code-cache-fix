// Fixtures a NEIGHBOUR must not be able to turn red. node:test runs files
// concurrently, and each file listens on ephemeral ports of its own, so a number
// one case freed or an address one case opened is reachable by a stranger.
// Covered here: the dead hop's address, the upstream and direct-dial fixtures
// that record only marked traffic, the stdio-EPIPE child, and source guards for
// cases that must dial the dead hop.
import { it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { exitWithin, withDeadline } from "./child-deadline.mjs";
import { DEAD_HOP, directFixture, upstreamFixture } from "./proc-helpers.mjs";

const epipeChild = fileURLToPath(new URL("./fixtures/stdio-epipe-child.mjs", import.meta.url));

// A dead hop a stranger can reach is no longer dead: the walk in proxy-hop-fallback
// finds a listener on the address meant as unreachable and "the same chain is
// still unreachable" fails (measured: a squatter listening there 3 s into the
// case). This case never binds the address, since a listener there is the hazard
// itself. It asserts what keeps strangers off it: the port is below every port a
// bind-to-0 can hand out.
it("the dead hop is a port no neighbour's listen(0) can be given", () => {
  const port = Number(new URL(DEAD_HOP).port);
  assert.ok(port > 0 && port < 1024, `${DEAD_HOP} is a port a neighbour's listen(0) can be handed`);
});

// The relayed-path case asks "did the request reach the upstream?" of a log the
// fixture writes. Counting every ACCEPT answered a different question: ten
// connections from elsewhere to its port read as ten dials by the proxy.
it("an upstream fixture records the request that carries its marker, not every connection", async () => {
  const trace = [];
  const up = upstreamFixture("mark-under-test", trace);
  await new Promise((r) => up.listen(0, "127.0.0.1", r));
  const { port } = up.address();
  try {
    await Promise.all(Array.from({ length: 10 }, () => new Promise((r) => {
      const s = net.connect(port, "127.0.0.1", () => s.end());
      s.on("close", r);
    })));
    assert.deepEqual(trace, [], "connections that sent no request were counted as the proxy's dial");

    // The control: the instrument still sees what it exists to see.
    await new Promise((r) => http.get({ port, host: "127.0.0.1", agent: false, path: "/v1/messages?mark-under-test" },
      (res) => { res.resume(); res.on("end", r); }));
    assert.deepEqual(trace, ["UPSTREAM"], "control: a request carrying the marker was not recorded");
  } finally {
    up.close();
  }
});

// The fail-open case asks "did the proxy dial the target?" of the fixture where a
// direct dial lands. Counting every ACCEPT answered a different question: another
// test file's client reusing that port number read as the proxy's dial (measured:
// ["DIRECT","DIRECT","DIRECT"] for an expected ["DIRECT"] in a full run under load).
// Only a connection whose first bytes are the marker the case's own client sends
// behind its CONNECT, which the proxy writes into the tunnel it dials, is the proxy's.
it("a direct-dial fixture records a connection that opens with its marker, not every connection", async () => {
  const trace = [];
  const direct = directFixture("mark-under-test", trace);
  await new Promise((r) => direct.listen(0, "127.0.0.1", r));
  const { port } = direct.address();
  const dial = (bytes) => new Promise((r) => {
    const s = net.connect(port, "127.0.0.1", () => s.end(bytes));
    s.on("error", () => {});
    s.on("close", r);
  });
  try {
    await Promise.all([...Array.from({ length: 10 }, () => dial()), dial("GET / HTTP/1.1\r\n\r\n")]);
    assert.deepEqual(trace, [], "connections that did not open with the marker were counted as the proxy's dial");

    // The control: a double dial by the proxy still shows as two.
    await Promise.all([dial("mark-under-test"), dial("mark-under-test")]);
    assert.deepEqual(trace, ["DIRECT", "DIRECT"], "control: connections that opened with the marker were not recorded");
  } finally {
    direct.close();
  }
});

// The EPIPE case chose its proxy's port BEFORE the child started: freePort() binds
// a number and closes it, so a neighbour can take it in between, and the
// proxy's self-heal swallows the EADDRINUSE and exits 0 with nothing printed
// ("child exited early, code=0"). The number a neighbour holds is handed to the
// child here, and it must still come up, on a port it took at bind.
it("the stdio-EPIPE child binds a port of its own, so a number a neighbour holds cannot stop it", async () => {
  const squatter = net.createServer();
  await new Promise((r) => squatter.listen(0, "127.0.0.1", r));
  const taken = squatter.address().port;
  const child = spawn(process.execPath, [epipeChild, String(taken)],
    { env: { ...process.env, STDIO_EPIPE_CHILD: "1" }, stdio: ["ignore", "pipe", "ignore"] });
  try {
    const said = await withDeadline(new Promise((res, rej) => {
      child.stdout.once("data", (d) => res(String(d)));
      child.on("close", (c) => rej(new Error(`child exited before it listened, code=${c}`)));
    }), 30_000, child, "the child did not announce a port");
    const port = Number(/^listening (\d+)/.exec(said)?.[1]);
    assert.ok(port > 0 && port !== taken, `the child announced ${JSON.stringify(said)}, not a port of its own`);
  } finally {
    child.kill("SIGKILL");
    squatter.close();
  }
});

// `node --test` collects every .mjs under test/, the EPIPE child included, and runs
// it bare. Bare, its port argument was NaN, which the proxy's self-heal swallowed
// and the file "passed" by exiting; a child that binds a port of its own would
// listen on stdin for ever, which hangs the whole suite (measured: 24 minutes,
// then killed). Run bare, as the collector does, it must do nothing and exit.
it("the stdio-EPIPE child exits at once when node --test collects it as a test file", async () => {
  const child = spawn(process.execPath, [epipeChild], { stdio: ["pipe", "ignore", "ignore"] });
  try {
    await exitWithin(child, 30_000,
      "the bare fixture is still listening (collected by node --test it never ends): it did not exit");
  } finally {
    child.kill("SIGKILL");
  }
});

// "answers 502 when the upstream refuses" needs an upstream that REFUSES. A
// freePort() number is unowned once returned, so a neighbour that takes it turns
// the refusal into a 200. The address is chosen inside the case, so this reads the
// case for the one hop a neighbour cannot be handed.
it("the refusing-upstream case dials the dead hop, not a number freePort() let go", () => {
  const src = readFileSync(new URL("./proxy-server.test.mjs", import.meta.url), "utf8");
  const body = /it\("answers 502 when the upstream refuses[\s\S]*?\} finally/.exec(src)?.[0];
  assert.ok(body, "the 502 case moved, so this no longer guards anything");
  assert.match(body, /CACHE_FIX_PROXY_UPSTREAM = DEAD_HOP;/,
    "the case's upstream is a number freePort() let go, which a neighbour can listen on");
});

// The hop-down handover case needs an address nobody listens on: a freePort()
// number is unowned once returned, so a neighbour that takes it makes "down" a hop
// that accepts and answers nothing.
it("the hop-down handover case dials the dead hop, not a number freePort() let go", () => {
  const src = readFileSync(new URL("./proxy-holder-handover.test.mjs", import.meta.url), "utf8");
  const body = /it\(`carries the address when the holder and its child are both killed[\s\S]*?\} finally/.exec(src)?.[0];
  assert.ok(body, "the hop-down case moved, so this no longer guards anything");
  assert.match(body, /^\s*if \(deadHop\) env\.CACHE_FIX_FALLBACK_PROXIES = DEAD_HOP;/m,
    "the case's down hop is a number freePort() let go, which a neighbour can listen on");
});
