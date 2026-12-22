import { resolveSessionId } from "./cache-telemetry.mjs";

const TTL_MAIN = (process.env.CACHE_FIX_TTL_MAIN || "1h").toLowerCase();
const TTL_SUBAGENT = (process.env.CACHE_FIX_TTL_SUBAGENT || "1h").toLowerCase();
// First system line of an Agent SDK request. A headless `claude -p` run carries the second one.
const AGENT_SDK_PREFIXES = [
  "You are a Claude agent, built on Anthropic's Claude Agent SDK.",
  "You are Claude Code, Anthropic's official CLI for Claude, running within the Claude Agent SDK.",
];

function detectRequestType(system) {
  if (!Array.isArray(system)) return "main";
  const isSubagent = system.some(
    (b) => b?.type === "text" && typeof b.text === "string" && AGENT_SDK_PREFIXES.some((p) => b.text.startsWith(p))
  );
  return isSubagent ? "subagent" : "main";
}

// Thinking and redacted_thinking blocks must be returned to the API byte-identical
// to the original model response — the API validates them and rejects any
// modification with "thinking blocks ... cannot be modified" (a 400 on the whole
// request). On Opus 4.7 interleaved thinking, CC can place a cache_control
// breakpoint on a thinking block; injecting a ttl there would mutate the block
// and break the request. Skip them — the marginal TTL benefit on one breakpoint
// is never worth corrupting a thinking turn.
const PROTECTED_BLOCK_TYPES = new Set(["thinking", "redacted_thinking"]);

function injectTtl(block, ttlParam, overwrite) {
  if (block && PROTECTED_BLOCK_TYPES.has(block.type)) return block;
  if (block.cache_control?.type === "ephemeral" && (overwrite || !block.cache_control.ttl)) {
    return { ...block, cache_control: { ...block.cache_control, ttl: ttlParam } };
  }
  return block;
}

// A thread's continue request drops the SDK prefix from its system, so a session's SDK thread is remembered by session id.
// shortcut: cap 1000 ids, least recently remembered or re-read evicted; after eviction or a proxy restart a continue reads "main".
// A main thread shares its session id with side calls, so only a thread uses it, and a create with no SDK prefix forgets it.
const SUBAGENT_SESSIONS = new Set();
const MAX_SUBAGENT_SESSIONS = 1000;

export { detectRequestType, injectTtl };

export default {
  name: "ttl-management",
  description: "Inject correct TTL on cache_control markers based on detected tier",
  order: 500,

  async onRequest(ctx) {
    const { body } = ctx;
    if (!body.system) return;

    // An asked 1h (a 1h marker, or the beta that asks for one) is "main" whoever sends it. With none, an agent
    // (header, or a header-less workflow leg) and an SDK-prefix request are subagents.
    const asked1h = ctx.meta?._ttlExplicit1h || ctx.headers?.["anthropic-beta"]?.includes("extended-cache-ttl-");
    const sdkPrefix = detectRequestType(body.system) === "subagent";
    const agent = ctx.headers?.["x-claude-code-agent-id"] || ctx.meta?._workflowAgentId;
    const sessionId = !agent && body.thread && resolveSessionId(ctx.headers);
    if (sessionId && body.thread.type === "create" && !sdkPrefix) SUBAGENT_SESSIONS.delete(sessionId);
    const requestType = !asked1h && (agent || sdkPrefix || SUBAGENT_SESSIONS.has(sessionId)) ? "subagent" : "main";
    if (sessionId && requestType === "subagent") {
      SUBAGENT_SESSIONS.delete(sessionId); // re-adding moves a known id to the newest
      SUBAGENT_SESSIONS.add(sessionId);
      if (SUBAGENT_SESSIONS.size > MAX_SUBAGENT_SESSIONS) SUBAGENT_SESSIONS.delete(SUBAGENT_SESSIONS.values().next().value);
    }
    const ttlValue = requestType === "subagent" ? TTL_SUBAGENT : TTL_MAIN;

    if (ttlValue === "none") return;

    const detectedTier = ctx.meta?._ttlTier || "1h";
    const ttlParam = ttlValue === "5m" || detectedTier === "5m" ? "5m" : "1h";

    // A message marker takes this ttl even over the client's own, so every role's marker agrees; system keeps an explicit one.
    // The API 400s on a 1h block after a 5m one (system, messages): a marker takes 1h when a 1h block follows it.
    let seen1h = false;
    const fill = (blocks, overwrite) => {
      for (let i = blocks.length - 1; i >= 0; i--) {
        blocks[i] = injectTtl(blocks[i], seen1h ? "1h" : ttlParam, overwrite);
        seen1h ||= blocks[i].cache_control?.ttl === "1h";
      }
    };

    if (Array.isArray(body.messages)) {
      for (let i = body.messages.length - 1; i >= 0; i--) {
        if (Array.isArray(body.messages[i].content)) fill(body.messages[i].content, true);
      }
    }
    if (Array.isArray(body.system)) fill(body.system);
  },
};
