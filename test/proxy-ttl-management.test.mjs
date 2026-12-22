import { test } from "node:test";
import assert from "node:assert/strict";
import ext, { detectRequestType, injectTtl } from "../proxy/extensions/ttl-management.mjs";

// --- Unit tests ---

test("detectRequestType: detects subagent by Agent SDK prefix", () => {
  const system = [{ type: "text", text: "You are a Claude agent, built on Anthropic's Claude Agent SDK. More text here." }];
  assert.equal(detectRequestType(system), "subagent");
});

test("detectRequestType: detects main thread", () => {
  const system = [{ type: "text", text: "You are Claude Code, Anthropic's CLI" }];
  assert.equal(detectRequestType(system), "main");
});

test("detectRequestType: returns main for empty system", () => {
  assert.equal(detectRequestType([]), "main");
  assert.equal(detectRequestType(null), "main");
});

test("injectTtl: adds ttl to existing ephemeral cache_control", () => {
  const block = { type: "text", text: "content", cache_control: { type: "ephemeral" } };
  const result = injectTtl(block, "1h");
  assert.deepEqual(result.cache_control, { type: "ephemeral", ttl: "1h" });
});

test("injectTtl: does not modify block without cache_control", () => {
  const block = { type: "text", text: "content" };
  const result = injectTtl(block, "1h");
  assert.equal(result, block);
});

test("injectTtl: does not overwrite existing ttl", () => {
  const block = { type: "text", text: "content", cache_control: { type: "ephemeral", ttl: "5m" } };
  const result = injectTtl(block, "1h");
  assert.equal(result, block);
});

// --- thinking-block guard (cache-fix #157) ---
// Thinking / redacted_thinking blocks must be returned byte-identical; injecting
// a ttl into a cache_control that landed on one would mutate the block and the
// API rejects with "thinking blocks ... cannot be modified". injectTtl must skip
// them even when they carry an ephemeral cache_control without a ttl.

test("injectTtl: does NOT modify a thinking block with ephemeral cache_control", () => {
  const block = { type: "thinking", thinking: "", signature: "SIG==", cache_control: { type: "ephemeral" } };
  const result = injectTtl(block, "1h");
  assert.equal(result, block, "must return the same block reference, untouched");
  assert.deepEqual(result.cache_control, { type: "ephemeral" }, "no ttl injected");
});

test("injectTtl: does NOT modify a redacted_thinking block with ephemeral cache_control", () => {
  const block = { type: "redacted_thinking", data: "OPAQUE==", cache_control: { type: "ephemeral" } };
  const result = injectTtl(block, "1h");
  assert.equal(result, block);
  assert.deepEqual(result.cache_control, { type: "ephemeral" });
});

test("injectTtl: still injects ttl into a non-thinking block (happy-path regression guard)", () => {
  const block = { type: "text", text: "content", cache_control: { type: "ephemeral" } };
  const result = injectTtl(block, "1h");
  assert.deepEqual(result.cache_control, { type: "ephemeral", ttl: "1h" });
});

// --- Integration test: onRequest ---

test("onRequest: injects TTL on system blocks with existing cache_control", async () => {
  const ctx = {
    body: {
      system: [
        { type: "text", text: "System prompt", cache_control: { type: "ephemeral" } },
      ],
      messages: [],
    },
    headers: {},
    meta: {},
  };

  await ext.onRequest(ctx);
  assert.deepEqual(ctx.body.system[0].cache_control, { type: "ephemeral", ttl: "1h" });
});

test("onRequest: no-op on system blocks without cache_control", async () => {
  const ctx = {
    body: {
      system: [{ type: "text", text: "No markers here" }],
      messages: [],
    },
    headers: {},
    meta: {},
  };

  await ext.onRequest(ctx);
  assert.equal(ctx.body.system[0].cache_control, undefined);
});

test("onRequest: leaves a thinking block untouched but still injects ttl on a sibling text block", async () => {
  // Interleaved-thinking turn where a cache breakpoint landed on the thinking
  // block AND on a sibling text block. The thinking block must come out
  // byte-identical (preserving its signature); the text block gets the ttl.
  const ctx = {
    body: {
      system: [{ type: "text", text: "System prompt" }],
      messages: [
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "", signature: "SIG==", cache_control: { type: "ephemeral" } },
            { type: "text", text: "answer", cache_control: { type: "ephemeral" } },
          ],
        },
      ],
    },
    headers: {},
    meta: { _ttlTier: "1h" },
  };

  await ext.onRequest(ctx);
  const [thinkBlock, textBlock] = ctx.body.messages[0].content;
  assert.deepEqual(thinkBlock.cache_control, { type: "ephemeral" }, "thinking block cache_control unchanged");
  assert.deepEqual(textBlock.cache_control, { type: "ephemeral", ttl: "1h" }, "sibling text block got ttl");
});

// --- Auto-detection consumption tests (directive #12-#17) ---

const SYSTEM_PROMPT = "You are Claude Code, Anthropic's CLI";
const SUBAGENT_PROMPT = "You are a Claude agent, built on Anthropic's Claude Agent SDK.";

async function withEnv(envOverrides, fn) {
  const keys = Object.keys(envOverrides);
  const original = {};
  for (const k of keys) {
    original[k] = process.env[k];
    if (envOverrides[k] === undefined) delete process.env[k];
    else process.env[k] = String(envOverrides[k]);
  }
  // ttl-management reads TTL_MAIN/TTL_SUBAGENT at module load. To honor env
  // overrides per-test we re-import the module. Use a cache-busting suffix.
  const mod = await import("../proxy/extensions/ttl-management.mjs?t=" + Date.now() + Math.random());
  try {
    await fn(mod.default);
  } finally {
    for (const k of keys) {
      if (original[k] === undefined) delete process.env[k];
      else process.env[k] = original[k];
    }
  }
}

function mainCtx(meta = {}) {
  return {
    body: {
      system: [
        { type: "text", text: SYSTEM_PROMPT, cache_control: { type: "ephemeral" } },
      ],
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "hi", cache_control: { type: "ephemeral" } },
          ],
        },
      ],
    },
    headers: {},
    meta,
  };
}

function subagentCtx(meta = {}) {
  return {
    body: {
      system: [
        { type: "text", text: SUBAGENT_PROMPT, cache_control: { type: "ephemeral" } },
      ],
      messages: [],
    },
    headers: {},
    meta,
  };
}

test("ttl-management: _ttlTier='5m' + default env → all blocks get 5m", async () => {
  await withEnv({ CACHE_FIX_TTL_MAIN: undefined, CACHE_FIX_TTL_SUBAGENT: undefined }, async (mod) => {
    const ctx = mainCtx({ _ttlTier: "5m" });
    await mod.onRequest(ctx);
    assert.deepEqual(ctx.body.system[0].cache_control, { type: "ephemeral", ttl: "5m" });
    assert.deepEqual(ctx.body.messages[0].content[0].cache_control, { type: "ephemeral", ttl: "5m" });
  });
});

test("ttl-management: _ttlTier='1h' (or undefined) + default env → all blocks get 1h", async () => {
  await withEnv({ CACHE_FIX_TTL_MAIN: undefined, CACHE_FIX_TTL_SUBAGENT: undefined }, async (mod) => {
    const ctx = mainCtx(); // no _ttlTier set
    await mod.onRequest(ctx);
    assert.deepEqual(ctx.body.system[0].cache_control, { type: "ephemeral", ttl: "1h" });
    assert.deepEqual(ctx.body.messages[0].content[0].cache_control, { type: "ephemeral", ttl: "1h" });
  });
});

test("ttl-management: env CACHE_FIX_TTL_MAIN=5m + _ttlTier='1h' → blocks get 5m (env wins)", async () => {
  await withEnv({ CACHE_FIX_TTL_MAIN: "5m", CACHE_FIX_TTL_SUBAGENT: undefined }, async (mod) => {
    const ctx = mainCtx({ _ttlTier: "1h" });
    await mod.onRequest(ctx);
    assert.deepEqual(ctx.body.system[0].cache_control, { type: "ephemeral", ttl: "5m" });
  });
});

test("ttl-management: env CACHE_FIX_TTL_MAIN=none + _ttlTier='5m' → no injection (none suppresses)", async () => {
  await withEnv({ CACHE_FIX_TTL_MAIN: "none", CACHE_FIX_TTL_SUBAGENT: undefined }, async (mod) => {
    const ctx = mainCtx({ _ttlTier: "5m" });
    await mod.onRequest(ctx);
    assert.deepEqual(ctx.body.system[0].cache_control, { type: "ephemeral" });
    assert.deepEqual(ctx.body.messages[0].content[0].cache_control, { type: "ephemeral" });
  });
});

test("ttl-management: subagent env=1h + _ttlTier='5m' → blocks get 5m (auto-upgrade applies to subagent too)", async () => {
  await withEnv({ CACHE_FIX_TTL_MAIN: undefined, CACHE_FIX_TTL_SUBAGENT: "1h" }, async (mod) => {
    const ctx = subagentCtx({ _ttlTier: "5m" });
    await mod.onRequest(ctx);
    assert.deepEqual(ctx.body.system[0].cache_control, { type: "ephemeral", ttl: "5m" });
  });
});

test("ttl-management: existing ttl='5m' marker is not overwritten", async () => {
  await withEnv({ CACHE_FIX_TTL_MAIN: undefined, CACHE_FIX_TTL_SUBAGENT: undefined }, async (mod) => {
    const ctx = {
      body: {
        system: [
          { type: "text", text: SYSTEM_PROMPT, cache_control: { type: "ephemeral", ttl: "5m" } },
        ],
        messages: [],
      },
      headers: {},
      meta: { _ttlTier: "1h" },
    };
    await mod.onRequest(ctx);
    assert.deepEqual(ctx.body.system[0].cache_control, { type: "ephemeral", ttl: "5m" });
  });
});

// --- ordering: a ttl='1h' block must not come after a ttl='5m' block (system -> messages) ---

// Effective ttl of every cache_control block in request order; a bare marker is the API's 5m.
function ttlsInOrder(body) {
  return [...body.system, ...body.messages.flatMap((m) => m.content)]
    .filter((b) => b.cache_control)
    .map((b) => b.cache_control.ttl ?? "5m");
}

function assertNo1hAfter5m(ttls) {
  const first5m = ttls.indexOf("5m");
  assert.ok(first5m === -1 || ttls.lastIndexOf("1h") < first5m, `1h after 5m: ${ttls}`);
}

test("ttl-management: subagent 5m, client 1h on a later thinking block → bare markers before it get 1h", async () => {
  await withEnv({ CACHE_FIX_TTL_MAIN: undefined, CACHE_FIX_TTL_SUBAGENT: "5m" }, async (mod) => {
    const ctx = {
      body: {
        system: [{ type: "text", text: SUBAGENT_PROMPT, cache_control: { type: "ephemeral" } }],
        messages: [
          { role: "user", content: [{ type: "text", text: "hi", cache_control: { type: "ephemeral" } }] },
          { role: "assistant", content: [{ type: "thinking", thinking: "", signature: "SIG==", cache_control: { type: "ephemeral", ttl: "1h" } }] },
        ],
      },
      headers: {},
      meta: {},
    };
    await mod.onRequest(ctx);
    const ttls = ttlsInOrder(ctx.body);
    assert.deepEqual(ttls, ["1h", "1h", "1h"]);
    assertNo1hAfter5m(ttls);
  });
});

test("ttl-management: every message marker takes the agent's ttl, an explicit 1h too; system keeps its own", async () => {
  await withEnv({ CACHE_FIX_TTL_MAIN: undefined, CACHE_FIX_TTL_SUBAGENT: undefined }, async (mod) => {
    const ctx = {
      body: {
        system: [{ type: "text", text: SYSTEM_PROMPT, cache_control: { type: "ephemeral", ttl: "1h" } }],
        messages: [
          { role: "user", content: [{ type: "text", text: "a" }] },
          { role: "assistant", content: [{ type: "text", text: "b", cache_control: { type: "ephemeral", ttl: "1h" } }] },
          { role: "user", content: [{ type: "text", text: "c", cache_control: { type: "ephemeral", ttl: "5m" } }] },
          { role: "user", content: [{ type: "text", text: "d", cache_control: { type: "ephemeral" } }] },
        ],
      },
      headers: {},
      meta: { _ttlTier: "5m" },
    };
    await mod.onRequest(ctx);
    const ttls = ttlsInOrder(ctx.body);
    assert.deepEqual(ttls, ["1h", "5m", "5m", "5m"]);
    assertNo1hAfter5m(ttls);
  });
});

test("ttl-management: subagent 5m with no 1h anywhere → system still gets 5m", async () => {
  await withEnv({ CACHE_FIX_TTL_MAIN: undefined, CACHE_FIX_TTL_SUBAGENT: "5m" }, async (mod) => {
    const ctx = subagentCtx();
    await mod.onRequest(ctx);
    assert.deepEqual(ctx.body.system[0].cache_control, { type: "ephemeral", ttl: "5m" });
  });
});

// --- a subagent's continue request has lost the SDK prefix; the agent-id header carries the class ---

const AGENT_ID = "x-claude-code-agent-id";
const BILLING = "x-anthropic-billing-header: cc_version=2.1.296; cc_entrypoint=cli;";
const bare = { type: "ephemeral" };

const fullCtx = (id) => ({
  body: {
    system: [{ type: "text", text: SUBAGENT_PROMPT, cache_control: bare }],
    messages: [{ role: "user", content: [{ type: "text", text: "go", cache_control: bare }] }],
  },
  headers: id ? { [AGENT_ID]: id } : {},
  meta: {},
});

const continueCtx = (id) => ({
  body: {
    system: [{ type: "text", text: BILLING, cache_control: bare }],
    messages: [
      { role: "user", content: [{ type: "text", text: "go" }] },
      { role: "assistant", content: [{ type: "text", text: "ok", cache_control: bare }] },
    ],
  },
  headers: id ? { [AGENT_ID]: id } : {},
  meta: {},
});

test("ttl-management: a subagent's continue request (no SDK prefix, same agent id) gets the subagent ttl", async () => {
  await withEnv({ CACHE_FIX_TTL_MAIN: undefined, CACHE_FIX_TTL_SUBAGENT: "5m" }, async (mod) => {
    await mod.onRequest(fullCtx("agent-a"));
    const ctx = continueCtx("agent-a");
    await mod.onRequest(ctx);
    const ttls = ttlsInOrder(ctx.body);
    assert.deepEqual(ttls, ["5m", "5m"]);
  });
});

test("ttl-management: a derived workflow id with an explicit 1h keeps the main ttl", async () => {
  await withEnv({ CACHE_FIX_TTL_MAIN: undefined, CACHE_FIX_TTL_SUBAGENT: "5m" }, async (mod) => {
    for (const make of [fullCtx, continueCtx]) {
      const ctx = make(undefined);
      ctx.meta._workflowAgentId = { id: "wf-thread", parentId: null, source: "cache_fix_derived" };
      ctx.meta._ttlExplicit1h = true;
      await mod.onRequest(ctx);
      assert.deepEqual(ttlsInOrder(ctx.body), ["1h", "1h"]);
    }
  });
});

test("ttl-management: an agent id is a subagent by itself; a request with no id and no SDK prefix stays main", async () => {
  await assertSessionTtls([
    ["agent id never seen with the SDK prefix", continueCtx("teammate-b"), "5m"],
    ["no id", continueCtx(undefined), "1h"],
  ]);
});

test("ttl-management: the remembered subagent sessions are bounded, oldest evicted first", async () => {
  await withEnv({ CACHE_FIX_TTL_MAIN: undefined, CACHE_FIX_TTL_SUBAGENT: "5m" }, async (mod) => {
    for (let i = 0; i <= 1000; i++) await mod.onRequest(sessionCtx(fullCtx, "create", false, `session-${i}`));
    const oldest = sessionCtx(continueCtx, "continue", false, "session-0");
    const newest = sessionCtx(continueCtx, "continue", false, "session-1000");
    await mod.onRequest(oldest);
    await mod.onRequest(newest);
    assert.deepEqual(ttlsInOrder(oldest.body), ["1h", "1h"], "oldest session was evicted");
    assert.deepEqual(ttlsInOrder(newest.body), ["5m", "5m"], "newest session is still remembered");
  });
});

test("ttl-management: a session refreshed by a prefix request or a continue is not the first evicted", async () => {
  await withEnv({ CACHE_FIX_TTL_MAIN: undefined, CACHE_FIX_TTL_SUBAGENT: "5m" }, async (mod) => {
    const create = (sid) => mod.onRequest(sessionCtx(fullCtx, "create", false, sid));
    const resume = (sid) => sessionCtx(continueCtx, "continue", false, sid);
    for (const sid of ["by-prefix", "by-continue"]) await create(sid);
    for (let i = 0; i < 998; i++) await create(`before-${i}`);
    await create("by-prefix");
    await mod.onRequest(resume("by-continue"));
    for (let i = 0; i < 998; i++) await create(`after-${i}`);
    for (const sid of ["by-prefix", "by-continue"]) {
      const ctx = resume(sid);
      await mod.onRequest(ctx);
      assert.deepEqual(ttlsInOrder(ctx.body), ["5m", "5m"], sid);
    }
  });
});

// --- Claude Code sends an explicit ttl "1h" per its TTL settings, not per request kind; a request with an
// agent-id header and no explicit 1h is a light subagent whatever its system says ---

const idCtx = (id, explicit1h) => {
  const ctx = continueCtx(id);
  if (explicit1h !== undefined) ctx.meta._ttlExplicit1h = explicit1h;
  return ctx;
};

test("ttl-management: agent-id header, no SDK prefix, no explicit 1h gets the subagent ttl", async () => {
  await withEnv({ CACHE_FIX_TTL_MAIN: undefined, CACHE_FIX_TTL_SUBAGENT: "5m" }, async (mod) => {
    const ctx = idCtx("light-1", false);
    await mod.onRequest(ctx);
    assert.equal(ctx.body.system[0].cache_control.ttl, "5m");
  });
});

test("ttl-management: a workflow leg (no header, synthesized _workflowAgentId) with no explicit 1h gets the subagent ttl", async () => {
  await withEnv({ CACHE_FIX_TTL_MAIN: undefined, CACHE_FIX_TTL_SUBAGENT: "5m" }, async (mod) => {
    const ctx = idCtx(undefined, false);
    ctx.meta._workflowAgentId = { id: "wf-leg", parentId: null, source: "cache_fix_derived" };
    await mod.onRequest(ctx);
    assert.equal(ctx.body.system[0].cache_control.ttl, "5m");
  });
});

test("ttl-management: a light agent is classed per request; its next explicit-1h request keeps the main ttl", async () => {
  await withEnv({ CACHE_FIX_TTL_MAIN: undefined, CACHE_FIX_TTL_SUBAGENT: "5m" }, async (mod) => {
    for (const [explicit1h, want] of [[false, "5m"], [true, "1h"]]) {
      const ctx = idCtx("light-3", explicit1h);
      await mod.onRequest(ctx);
      assert.deepEqual(ttlsInOrder(ctx.body), [want, want], `explicit1h=${explicit1h}`);
    }
  });
});

test("ttl-management: agent-id header with an explicit 1h keeps the main ttl", async () => {
  await withEnv({ CACHE_FIX_TTL_MAIN: undefined, CACHE_FIX_TTL_SUBAGENT: "5m" }, async (mod) => {
    const ctx = idCtx("lead-1", true);
    await mod.onRequest(ctx);
    assert.deepEqual(ttlsInOrder(ctx.body), ["1h", "1h"]);
  });
});

test("ttl-management: no agent-id header and no explicit 1h (a -p first turn) keeps the main ttl; detect absent too", async () => {
  await withEnv({ CACHE_FIX_TTL_MAIN: undefined, CACHE_FIX_TTL_SUBAGENT: "5m" }, async (mod) => {
    for (const ctx of [idCtx(undefined, false), idCtx(undefined)]) {
      await mod.onRequest(ctx);
      assert.deepEqual(ttlsInOrder(ctx.body), ["1h", "1h"]);
    }
  });
});

// --- with no agent id, the main thread shares its session id with whatever else its session sends ---

const sessionCtx = (make, threadType, explicit1h = false, sessionId = "shared") => {
  const ctx = make(undefined);
  ctx.headers = { "x-claude-code-session-id": sessionId };
  ctx.meta._ttlExplicit1h = explicit1h;
  if (threadType) ctx.body.thread = { type: threadType };
  return ctx;
};

async function assertSessionTtls(steps) {
  await withEnv({ CACHE_FIX_TTL_MAIN: undefined, CACHE_FIX_TTL_SUBAGENT: "5m" }, async (mod) => {
    for (const [name, ctx, want] of steps) {
      await mod.onRequest(ctx);
      assert.deepEqual(ttlsInOrder(ctx.body), [want, want], name);
    }
  });
}

test("ttl-management: an interactive session (explicit 1h) stays 1h after a prefix request with no agent id", async () => {
  await assertSessionTtls([
    ["side call", sessionCtx(fullCtx, "create"), "5m"],
    ["main", sessionCtx(continueCtx, "continue", true), "1h"],
  ]);
});

test("ttl-management: a side call with no thread does not turn its session's headless main thread into a subagent", async () => {
  await assertSessionTtls([
    ["main create", sessionCtx(continueCtx, "create"), "1h"],
    ["side call", sessionCtx(fullCtx), "5m"],
    ["main continue", sessionCtx(continueCtx, "continue"), "1h"],
  ]);
});

test("ttl-management: an agent id stays a subagent on a later create without the SDK prefix", async () => {
  const create = (make) => {
    const ctx = make("agent-a");
    ctx.body.thread = { type: "create" };
    return ctx;
  };
  await assertSessionTtls([
    ["prefix create", create(fullCtx), "5m"],
    ["create without prefix", create(continueCtx), "5m"],
  ]);
});

test("ttl-management: a create without the SDK prefix starts a main thread in a session that had a subagent thread", async () => {
  await assertSessionTtls([
    ["prefix create", sessionCtx(fullCtx, "create"), "5m"],
    ["main create", sessionCtx(continueCtx, "create"), "1h"],
    ["main continue", sessionCtx(continueCtx, "continue"), "1h"],
  ]);
});

// --- an asked 1h (a 1h marker, or the beta that asks for one) decides first; with none, an SDK session or agent is a subagent ---

const STEP_PROMPT = "You are Claude Code, Anthropic's official CLI for Claude, running within the Claude Agent SDK.";
const INTERACTIVE_PROMPT = "You are Claude Code, Anthropic's official CLI for Claude.";

const withPrompt = (ctx, text) => {
  ctx.body.system[0].text = text;
  return ctx;
};
const asks1h = (ctx) => {
  ctx.meta._ttlExplicit1h = true;
  return ctx;
};
const withBeta = (ctx) => {
  ctx.headers["anthropic-beta"] = "oauth-2025-04-20,extended-cache-ttl-2025-04-11";
  return ctx;
};

test("ttl-management: a bare SDK session under the Claude Code first line keeps the subagent ttl; a bare interactive request does not", async () => {
  await assertSessionTtls([
    ["create", withPrompt(sessionCtx(fullCtx, "create"), STEP_PROMPT), "5m"],
    ["continue", sessionCtx(continueCtx, "continue"), "5m"],
    ["interactive", withPrompt(fullCtx(), INTERACTIVE_PROMPT), "1h"],
  ]);
});

test("ttl-management: an agent's request that asks 1h keeps it, under the SDK first line and after a bare one", async () => {
  await assertSessionTtls([
    ["create", asks1h(fullCtx("asks-1h")), "1h"],
    ["continue", asks1h(continueCtx("asks-1h")), "1h"],
    ["bare", fullCtx("asks-1h"), "5m"],
    ["asks 1h after the bare one", asks1h(continueCtx("asks-1h")), "1h"],
  ]);
});

test("ttl-management: a bare request with the 1h beta header gets the main ttl and is not remembered", async () => {
  await assertSessionTtls([
    ["agent, SDK line", withBeta(fullCtx("beta-agent")), "1h"],
    ["agent, Claude Code SDK line", withBeta(withPrompt(fullCtx("beta-agent"), STEP_PROMPT)), "1h"],
    ["no agent, Claude Code SDK line", withBeta(withPrompt(fullCtx(), STEP_PROMPT)), "1h"],
    ["no agent, SDK line create", withBeta(sessionCtx(fullCtx, "create")), "1h"],
    ["continue without it", sessionCtx(continueCtx, "continue"), "1h"],
  ]);
});
