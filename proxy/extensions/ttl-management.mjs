import { resolveSessionId } from "./cache-telemetry.mjs";

const TTL_MAIN = (process.env.CACHE_FIX_TTL_MAIN || "1h").toLowerCase();
const TTL_SUBAGENT = (process.env.CACHE_FIX_TTL_SUBAGENT || "1h").toLowerCase();
const AGENT_SDK_PREFIX = "You are a Claude agent, built on Anthropic's Claude Agent SDK.";

function detectRequestType(system) {
  if (!Array.isArray(system)) return "main";
  const isSubagent = system.some(
    (b) => b?.type === "text" && typeof b.text === "string" && b.text.startsWith(AGENT_SDK_PREFIX)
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

// A thread's continue request drops the SDK prefix from its system, so a subagent's class is remembered by agent id,
// else derived workflow id, else session id. A derived id needs its marker in the system prompt, so a real continue of such a leg has none.
// shortcut: capped at 1000 ids, the least recently remembered or re-read evicted first; an evicted id's continue reads "main".
// A main thread shares its session id with side calls, so only a thread uses it, and a create with no SDK prefix forgets it.
const SUBAGENT_IDS = new Set();
const MAX_SUBAGENT_IDS = 1000;

export { detectRequestType, injectTtl };

export default {
  name: "ttl-management",
  description: "Inject correct TTL on cache_control markers based on detected tier",
  order: 500,

  async onRequest(ctx) {
    const { body } = ctx;
    if (!body.system) return;

    let requestType = detectRequestType(body.system);
    const sdkPrefix = requestType === "subagent";
    const agentId = ctx.headers?.["x-claude-code-agent-id"];
    const hasAgent = agentId || ctx.meta?._workflowAgentId;
    const id = agentId || ctx.meta?._workflowAgentId?.id || (body.thread && resolveSessionId(ctx.headers));
    if (!hasAgent && body.thread?.type === "create" && requestType === "main") SUBAGENT_IDS.delete(id);
    if (SUBAGENT_IDS.has(id)) requestType = "subagent";
    // Explicit 1h follows the TTL settings, not the request kind: an agent request (header, or a header-less workflow leg) that names none is a light subagent.
    if (hasAgent && ctx.meta?._ttlExplicit1h === false) requestType = "subagent";
    // With no agent, an explicit 1h is an SDK client's main session: only its thread create carries the SDK prefix.
    if (!hasAgent && ctx.meta?._ttlExplicit1h) requestType = "main";
    // Only an SDK-prefix request starts the memory: a light agent is classed on each request. delete() moves a known id to the newest.
    if (id && requestType === "subagent" && (SUBAGENT_IDS.delete(id) || sdkPrefix)) {
      SUBAGENT_IDS.add(id);
      if (SUBAGENT_IDS.size > MAX_SUBAGENT_IDS) SUBAGENT_IDS.delete(SUBAGENT_IDS.values().next().value);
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
