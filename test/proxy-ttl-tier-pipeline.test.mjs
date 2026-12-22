// Pipeline-level integration tests for the TTL-tier-detect rewire (directive #18-#22).
// Loads the real proxy/extensions/ directory + extensions.json via loadExtensions(),
// then runs runOnRequest() once and asserts on observable end-state.

import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { loadExtensions, runOnRequest } from "../proxy/pipeline.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const EXT_DIR = join(__dirname, "..", "proxy", "extensions");
const EXT_CONFIG = join(__dirname, "..", "proxy", "extensions.json");

const SYSTEM_PROMPT = "You are Claude Code, Anthropic's CLI";

async function withEnv(envOverrides, fn) {
  const keys = Object.keys(envOverrides);
  const original = {};
  for (const k of keys) {
    original[k] = process.env[k];
    if (envOverrides[k] === undefined) delete process.env[k];
    else process.env[k] = String(envOverrides[k]);
  }
  try {
    return await fn();
  } finally {
    for (const k of keys) {
      if (original[k] === undefined) delete process.env[k];
      else process.env[k] = original[k];
    }
  }
}

async function loadAndRun(body, envOverrides = {}, headers = {}) {
  return withEnv(envOverrides, async () => {
    const exts = await loadExtensions(EXT_DIR, EXT_CONFIG);
    const ctx = { body, headers, meta: {} };
    await runOnRequest(ctx, exts);
    return ctx;
  });
}

// --- Test #18: cache-control-normalize regression case ---

test("[pipeline #18] ttl=5m on NON-last user-message block (stripped by normalize, canonical re-applied elsewhere) → still detected, injected as 5m", async () => {
  // Critical geometry: the 5m marker sits on the FIRST block of a user message
  // whose LAST block has no cache_control. cache-control-normalize will:
  //   1. strip the cache_control from the first block,
  //   2. re-apply the canonical { type: "ephemeral" } to the LAST block of the
  //      LAST user message — a different block from where the 5m signal was.
  // Without the rewire, by the time ttl-management ran at order 500 there
  // would be no surviving 5m marker anywhere in body.messages, and detection
  // (if it had been done in ttl-management) would inject 1h. The pre-strip
  // detection at order 75 is what makes this case work.
  const body = {
    system: [
      { type: "text", text: SYSTEM_PROMPT, cache_control: { type: "ephemeral" } },
    ],
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "first block (where 5m lived)", cache_control: { type: "ephemeral", ttl: "5m" } },
          { type: "text", text: "last block (no marker on input)" },
        ],
      },
    ],
  };

  const ctx = await loadAndRun(body);

  // Detection captured the signal pre-strip.
  assert.equal(ctx.meta._ttlTier, "5m");

  // System block injected with 5m.
  assert.deepEqual(ctx.body.system[0].cache_control, { type: "ephemeral", ttl: "5m" });

  // Observable proof normalize ran: the FIRST block (where the input 5m
  // marker was) no longer carries cache_control.
  const onlyMsg = ctx.body.messages[0];
  assert.equal(onlyMsg.content[0].cache_control, undefined,
    "cache-control-normalize should have stripped the 5m marker from the first block");

  // Canonical marker re-applied by normalize lands on the LAST block of the
  // last user message — a different block — and now carries ttl=5m (not 1h).
  const lastBlock = onlyMsg.content[onlyMsg.content.length - 1];
  assert.deepEqual(lastBlock.cache_control, { type: "ephemeral", ttl: "5m" },
    "canonical marker on the last block should carry the auto-detected 5m");

  // Exactly one user-message cache_control survives (the canonical).
  let userMarkers = 0;
  for (const msg of ctx.body.messages) {
    if (msg.role !== "user") continue;
    for (const b of msg.content) if (b.cache_control) userMarkers++;
  }
  assert.equal(userMarkers, 1, "normalize should have collapsed to one canonical user-message marker");
});

// --- Test #19: fresh-session-sort regression case (relocatable block carrying ttl=5m) ---

const SKILLS_BLOCK_TEXT =
  "<system-reminder>\n" +
  "The following skills are available for use with the Skill tool:\n\n" +
  "- skill-foo: does foo\n" +
  "- skill-bar: does bar\n" +
  "</system-reminder>";

test("[pipeline #19] ttl=5m on relocatable <skills> block (stripped by fresh-session-sort) → still detected, injected as 5m", async () => {
  const body = {
    system: [
      { type: "text", text: SYSTEM_PROMPT, cache_control: { type: "ephemeral" } },
    ],
    messages: [
      { role: "user", content: [{ type: "text", text: "first" }] },
      { role: "assistant", content: [{ type: "text", text: "ack" }] },
      {
        role: "user",
        content: [
          { type: "text", text: SKILLS_BLOCK_TEXT, cache_control: { type: "ephemeral", ttl: "5m" } },
          { type: "text", text: "follow-up" },
        ],
      },
    ],
  };

  const ctx = await loadAndRun(body);

  // Detection captured the 5m signal at order 75, before fresh-session-sort
  // (order 250) destructured cache_control off the relocated block.
  assert.equal(ctx.meta._ttlTier, "5m");

  // System-block ttl is 5m.
  assert.deepEqual(ctx.body.system[0].cache_control, { type: "ephemeral", ttl: "5m" });

  // Observable proof fresh-session-sort ran: the relocated <skills> block now
  // sits in the first user message (index 0), and the original copy is gone
  // from the later message.
  const firstUser = ctx.body.messages[0];
  const relocatedSkills = firstUser.content.find((b) =>
    typeof b.text === "string" && b.text.startsWith("<system-reminder>\nThe following skills are available")
  );
  assert.ok(relocatedSkills, "skills block should be relocated to the first user message");

  // Observable proof fresh-session-sort destructured cache_control off the
  // relocated block (per fresh-session-sort.mjs:140/:164 — destructure-and-discard).
  assert.equal(relocatedSkills.cache_control, undefined,
    "relocated skills block should have no cache_control field — proves fresh-session-sort dropped it");

  const laterUser = ctx.body.messages[2];
  const skillsStillThere = laterUser.content.some((b) =>
    typeof b.text === "string" && b.text.startsWith("<system-reminder>\nThe following skills are available")
  );
  assert.ok(!skillsStillThere, "original copy of skills block should be removed from later user message");

  // Canonical normalize marker carries ttl=5m on whichever user message ended
  // up with the canonical placement.
  for (let i = ctx.body.messages.length - 1; i >= 0; i--) {
    const msg = ctx.body.messages[i];
    if (msg.role !== "user" || !Array.isArray(msg.content) || msg.content.length === 0) continue;
    const lastBlock = msg.content[msg.content.length - 1];
    if (lastBlock.cache_control) {
      assert.deepEqual(lastBlock.cache_control, { type: "ephemeral", ttl: "5m" });
      break;
    }
  }
});

// --- Test #20: pure-1h payload (negative case) ---

test("[pipeline #20] no 5m markers anywhere → _ttlTier='1h' and all blocks injected with 1h", async () => {
  const body = {
    system: [
      { type: "text", text: SYSTEM_PROMPT, cache_control: { type: "ephemeral" } },
    ],
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "Hi", cache_control: { type: "ephemeral" } },
        ],
      },
    ],
  };

  const ctx = await loadAndRun(body);

  assert.equal(ctx.meta._ttlTier, "1h");
  assert.deepEqual(ctx.body.system[0].cache_control, { type: "ephemeral", ttl: "1h" });

  const lastMsg = ctx.body.messages[ctx.body.messages.length - 1];
  const lastBlock = lastMsg.content[lastMsg.content.length - 1];
  assert.deepEqual(lastBlock.cache_control, { type: "ephemeral", ttl: "1h" });
});

// --- Test #21: env override precedence — none suppresses ---

test("[pipeline #21] CACHE_FIX_TTL_MAIN=none + detected 5m → detection still fires, no ttl injected", async () => {
  const body = {
    system: [
      { type: "text", text: SYSTEM_PROMPT, cache_control: { type: "ephemeral" } },
    ],
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "x", cache_control: { type: "ephemeral", ttl: "5m" } },
        ],
      },
    ],
  };

  const ctx = await loadAndRun(body, { CACHE_FIX_TTL_MAIN: "none" });

  // Detection still fires.
  assert.equal(ctx.meta._ttlTier, "5m");

  // No ttl field injected by ttl-management — env "none" suppresses.
  // (Note: messages-cache-breakpoint at order 410 may inject its own
  // breakpoint-3 marker carrying ttl=1h independent of ttl-management; that's
  // a separate code path. We assert specifically that ttl-management's
  // injection on the canonical marker did not run.)
  assert.equal(ctx.body.system[0].cache_control.ttl, undefined,
    "ttl-management must not inject on system when env=none");
});

// --- Test #22: lead-flagged auto-upgrade case (env=1h + detected=5m) ---

test("[pipeline #22] CACHE_FIX_TTL_MAIN=1h + detected 5m → blocks injected with 5m (auto-upgrade)", async () => {
  const body = {
    system: [
      { type: "text", text: SYSTEM_PROMPT, cache_control: { type: "ephemeral" } },
    ],
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "Hi" },
          { type: "text", text: "follow-up", cache_control: { type: "ephemeral", ttl: "5m" } },
        ],
      },
    ],
  };

  const ctx = await loadAndRun(body, { CACHE_FIX_TTL_MAIN: "1h" });

  assert.equal(ctx.meta._ttlTier, "5m");
  assert.deepEqual(ctx.body.system[0].cache_control, { type: "ephemeral", ttl: "5m" });

  const lastMsg = ctx.body.messages[ctx.body.messages.length - 1];
  const lastBlock = lastMsg.content[lastMsg.content.length - 1];
  assert.deepEqual(lastBlock.cache_control, { type: "ephemeral", ttl: "5m" },
    "auto-detection must upgrade explicit 1h-env to 5m when payload shows 5m markers");
});

// --- an asked 1h (a 1h marker or the extended-cache-ttl beta) decides first, over the agent id and the SDK line;
// an agent request that asks none is a subagent ---

const bareBody = () => ({
  system: [{ type: "text", text: "You are Claude Code, Anthropic's official CLI for Claude.", cache_control: { type: "ephemeral" } }],
  messages: [{ role: "user", content: [{ type: "text", text: "Run the step", cache_control: { type: "ephemeral" } }] }],
});
const AGENT = { "x-claude-code-agent-id": "pipeline-light" };

test("[pipeline #23] main's explicit 1h on a user-message marker (stripped by normalize) → message marker stays 1h", async () => {
  const body = {
    system: [{ type: "text", text: SYSTEM_PROMPT, cache_control: { type: "ephemeral", ttl: "1h" } }],
    messages: [{
      role: "user",
      content: [
        { type: "text", text: "older turn", cache_control: { type: "ephemeral", ttl: "1h" } },
        { type: "text", text: "latest turn" },
      ],
    }],
  };
  const ctx = await loadAndRun(body, { CACHE_FIX_TTL_SUBAGENT: "5m" }, AGENT);
  assert.equal(ctx.meta._ttlExplicit1h, true);
  assert.equal(ctx.body.messages[0].content[0].cache_control, undefined, "normalize stripped the original marker");
  assert.deepEqual(ctx.body.messages[0].content[1].cache_control, { type: "ephemeral", ttl: "1h" });
});

test("[pipeline #24] agent-id header, no ttl anywhere → subagent ttl", async () => {
  const ctx = await loadAndRun(bareBody(), { CACHE_FIX_TTL_SUBAGENT: "5m" }, AGENT);
  assert.equal(ctx.meta._ttlExplicit1h, false);
  assert.deepEqual(ctx.body.system[0].cache_control, { type: "ephemeral", ttl: "5m" });
  assert.deepEqual(ctx.body.messages[0].content[0].cache_control, { type: "ephemeral", ttl: "5m" });
});

test("[pipeline #25] no agent-id header, no ttl anywhere → main ttl", async () => {
  const ctx = await loadAndRun(bareBody(), { CACHE_FIX_TTL_SUBAGENT: "5m" });
  assert.deepEqual(ctx.body.system[0].cache_control, { type: "ephemeral", ttl: "1h" });
  assert.deepEqual(ctx.body.messages[0].content[0].cache_control, { type: "ephemeral", ttl: "1h" });
});

test("[pipeline #27] no agent-id header, SDK prefix, no ttl anywhere → subagent ttl", async () => {
  const body = bareBody();
  body.system[0].text = "You are a Claude agent, built on Anthropic's Claude Agent SDK.";
  const ctx = await loadAndRun(body, { CACHE_FIX_TTL_SUBAGENT: "5m" });
  assert.deepEqual(ctx.body.system[0].cache_control, { type: "ephemeral", ttl: "5m" });
  assert.deepEqual(ctx.body.messages[0].content[0].cache_control, { type: "ephemeral", ttl: "5m" });
});

test("[pipeline #28] a session with no agent id keeps its create's ttl on its continue; another session keeps main", async () => {
  const sdk = bareBody();
  sdk.system[0].text = "You are a Claude agent, built on Anthropic's Claude Agent SDK.";
  const session = (id) => ({ "x-claude-code-session-id": id });
  await withEnv({ CACHE_FIX_TTL_SUBAGENT: "5m" }, async () => {
    const exts = await loadExtensions(EXT_DIR, EXT_CONFIG);
    for (const [name, body, headers, want] of [
      ["create", { ...sdk, thread: { type: "create" } }, session("headless-bare"), "5m"],
      ["continue", { ...bareBody(), thread: { type: "continue" } }, session("headless-bare"), "5m"],
      ["another session", { ...bareBody(), thread: { type: "continue" } }, session("headless-other"), "1h"],
    ]) {
      await runOnRequest({ body, headers, meta: {} }, exts);
      assert.equal(body.system[0].cache_control.ttl, want, name);
      assert.equal(body.messages[0].content[0].cache_control.ttl, want, name);
    }
  });
});

// --- one message ttl per agent, whatever role carries the client's marker ---

test("[pipeline #26] every message marker takes the agent's ttl, a system-role one too", async () => {
  const sdk = "You are a Claude agent, built on Anthropic's Claude Agent SDK.";
  const cc = () => ({ type: "ephemeral" });
  const msg = (role, text, cache_control = cc()) => ({ role, content: [{ type: "text", text, cache_control }] });
  const asks1h = () => msg("system", "hook", { type: "ephemeral", ttl: "1h" });
  const rows = [
    // [name, headers, system text, trailing messages, extra body, ttl of every message marker]
    ["create, user", AGENT, sdk, [msg("user", "a")], { thread: { id: "t1" } }, "5m"],
    ["create, system role", AGENT, sdk, [msg("system", "hook")], { thread: { id: "t1" } }, "5m"],
    // With no SDK prefix, the agent id alone makes this one a subagent.
    ["continue, system role", AGENT, "billing", [msg("system", "hook")], { thread: { id: "t1" } }, "5m"],
    ["no thread, user then system role", AGENT, sdk, [msg("user", "a"), msg("system", "hook")], {}, "5m"],
    ["main thread, system role", {}, SYSTEM_PROMPT, [msg("system", "hook")], {}, "1h"],
    // No agent id and an explicit 1h: the main session of an SDK client, whose create alone carries the prefix.
    ["headless create", { "x-claude-code-session-id": "headless-1h" }, sdk, [asks1h()], { thread: { id: "t2" } }, "1h"],
    ["headless continue", { "x-claude-code-session-id": "headless-1h" }, "billing", [asks1h()], { thread: { id: "t2" } }, "1h"],
  ];
  await withEnv({ CACHE_FIX_TTL_SUBAGENT: "5m" }, async () => {
    const exts = await loadExtensions(EXT_DIR, EXT_CONFIG);
    for (const [name, headers, system, tail, extra, want] of rows) {
      const body = {
        ...extra,
        system: [{ type: "text", text: system, cache_control: cc() }],
        messages: [{ role: "user", content: [{ type: "text", text: "go" }] }, { role: "assistant", content: [{ type: "text", text: "ok" }] }, ...tail],
      };
      await runOnRequest({ body, headers, meta: {} }, exts);
      const markers = (blocks) => blocks.filter((b) => b.cache_control).map((b) => b.cache_control.ttl ?? "5m");
      const inMessages = body.messages.flatMap((m) => markers(m.content));
      assert.equal(body.messages.at(-1).content.at(-1).cache_control?.ttl, want, name);
      assert.deepEqual(inMessages, inMessages.map(() => want), name);
      const all = [...markers(body.system), ...inMessages];
      assert.ok(!all.includes("5m") || all.lastIndexOf("1h") < all.indexOf("5m"), `${name}: 5m before 1h: ${all}`);
    }
  });
});

test("[pipeline #29] a bare SDK session takes the subagent ttl and an agent that asks 1h keeps it, create and continue", async () => {
  const step = "You are Claude Code, Anthropic's official CLI for Claude, running within the Claude Agent SDK.";
  const sdk = "You are a Claude agent, built on Anthropic's Claude Agent SDK.";
  const cc = (ttl) => ({ type: "ephemeral", ...(ttl && { ttl }) });
  const body = (type, system, ttl) => ({
    thread: { type },
    system: [{ type: "text", text: system, cache_control: cc(ttl) }],
    messages: [{ role: "user", content: [{ type: "text", text: "Run the step", cache_control: cc(ttl) }] }],
  });
  const session = { "x-claude-code-session-id": "bare-step" };
  await withEnv({ CACHE_FIX_TTL_SUBAGENT: "5m" }, async () => {
    const exts = await loadExtensions(EXT_DIR, EXT_CONFIG);
    for (const [name, sent, headers, want] of [
      ["bare create", body("create", step), session, "5m"],
      ["bare continue", body("continue", "billing"), session, "5m"],
      ["asks 1h create", body("create", sdk, "1h"), AGENT, "1h"],
      ["asks 1h continue", body("continue", "billing", "1h"), AGENT, "1h"],
    ]) {
      await runOnRequest({ body: sent, headers, meta: {} }, exts);
      assert.equal(sent.system[0].cache_control.ttl, want, name);
      assert.equal(sent.messages[0].content.at(-1).cache_control.ttl, want, name);
    }
  });
});
