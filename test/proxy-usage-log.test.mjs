import { mock, test } from "node:test";
import assert from "node:assert/strict";
import fsp, { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";

import ext, {
  generateSid,
  hashOrgId,
  extractMessageStartFields,
  extractMessageDeltaFields,
  extractRequestId,
  parseQuotaHeaders,
  assembleRecord,
  computeDelta,
  writeRecord,
  _resetDeltaStateForTest,
} from "../proxy/extensions/usage-log.mjs";

// A value in the caller's environment would turn the prune on under every test here.
delete process.env.CACHE_FIX_USAGE_LOG_RETENTION_DAYS;

async function newTmp() {
  return mkdtemp(join(tmpdir(), "usage-log-test-"));
}

async function freshExt() {
  const mod = await import(`../proxy/extensions/usage-log.mjs?t=${Date.now()}`);
  mod._resetDeltaStateForTest();
  return mod;
}

function mkHeaders(overrides = {}) {
  return {
    "anthropic-ratelimit-unified-5h-utilization": "0.5",
    "anthropic-ratelimit-unified-7d-utilization": "0.3",
    "anthropic-ratelimit-unified-5h-reset": "1700000000",
    "anthropic-ratelimit-unified-7d-reset": "1700100000",
    "anthropic-ratelimit-unified-status": "allowed",
    "anthropic-ratelimit-unified-overage-status": "allowed",
    "anthropic-ratelimit-unified-claim": "five_hour",
    "anthropic-ratelimit-unified-fallback-percentage": "0.5",
    ...overrides,
  };
}

function mkMessageStart(overrides = {}) {
  return {
    type: "message_start",
    message: {
      model: "claude-opus-4-7",
      usage: {
        input_tokens: 100,
        cache_creation_input_tokens: 50,
        cache_read_input_tokens: 1000,
        speed: "standard",
        service_tier: "standard",
        cache_creation: { ephemeral_1h_input_tokens: 50, ephemeral_5m_input_tokens: 0 },
        server_tool_use: { web_search_requests: 0 },
        ...overrides.usage,
      },
      ...overrides.message,
    },
  };
}

// --- 1. Schema match ---

test("1. assembled record matches MeterRowSchema v:1 exactly", () => {
  const start = extractMessageStartFields(mkMessageStart());
  const delta = { output_tokens: 200 };
  const quota = parseQuotaHeaders(mkHeaders());
  const record = assembleRecord({
    start,
    delta,
    quota,
    sid: "abcdef01",
    prevQ5h: null,
    prevQ7d: null,
    now: new Date("2026-04-25T10:00:00Z"),
  });

  // v MUST be the literal number 1
  assert.equal(record.v, 1);

  // Required fields present
  for (const f of [
    "v", "ts", "sid", "model", "speed", "service_tier",
    "input_tokens", "output_tokens", "cache_creation_input_tokens",
    "cache_read_input_tokens", "ephemeral_1h_input_tokens",
    "ephemeral_5m_input_tokens", "web_search_requests",
    "q5h", "q7d", "q5h_reset", "q7d_reset",
    "qstatus", "qoverage", "qclaim", "qfallback_pct",
    "cache_hit_rate", "q5h_delta", "q7d_delta",
  ]) {
    assert.ok(f in record, `expected required field ${f}`);
  }

  // Type/regex constraints (subset)
  assert.match(record.sid, /^[0-9a-f]{8}$/);
  assert.match(record.model, /^[a-z0-9._-]+$/);
  assert.match(record.qstatus, /^[a-z_]*$/);
  assert.equal(typeof record.cache_hit_rate, "number");
  assert.ok(record.cache_hit_rate >= 0 && record.cache_hit_rate <= 1);
  assert.equal(typeof record.q5h, "number");
  assert.ok(record.q5h >= 0 && record.q5h <= 2);
});

// --- 2. Optional fields omitted when absent ---

test("2. optional fields absent when source data missing", () => {
  const start = extractMessageStartFields(mkMessageStart());
  const quota = parseQuotaHeaders({}); // no quota headers at all
  const record = assembleRecord({
    start,
    delta: { output_tokens: 100 },
    quota,
    sid: "abcdef01",
  });
  // org_id, qoverage_util, qrepresentative_claim, overage_disabled_reason,
  // requested_model, model_mismatch — none should be present.
  assert.equal("org_id" in record, false);
  assert.equal("qoverage_util" in record, false);
  assert.equal("qrepresentative_claim" in record, false);
  assert.equal("overage_disabled_reason" in record, false);
  assert.equal("requested_model" in record, false);
  assert.equal("model_mismatch" in record, false);
});

// --- 3. Required-with-default zero when source absent ---

test("3. web_search_requests / ephemeral split default to 0 when source absent", () => {
  // Construct a minimal message_start manually so cache_creation and
  // server_tool_use are truly absent (mkMessageStart's spread-merge would
  // preserve the defaults).
  const event = {
    type: "message_start",
    message: {
      model: "claude-opus-4-7",
      usage: {
        input_tokens: 100,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
        speed: "standard",
        service_tier: "standard",
        // No cache_creation, no server_tool_use.
      },
    },
  };
  const start = extractMessageStartFields(event);
  const record = assembleRecord({
    start,
    delta: { output_tokens: 50 },
    quota: parseQuotaHeaders({}),
    sid: "abcdef01",
  });
  assert.equal(record.web_search_requests, 0);
  assert.equal(record.ephemeral_1h_input_tokens, 0);
  assert.equal(record.ephemeral_5m_input_tokens, 0);
});

// --- 4. message_start state capture ---

test("4. message_start populates ctx.meta._usageLog with full start fields", async () => {
  const mod = await freshExt();
  const ctx = {
    meta: {},
    event: mkMessageStart(),
    telemetry: {},
    responseHeaders: mkHeaders(),
  };
  await mod.default.onStreamEvent(ctx);
  assert.ok(ctx.meta._usageLog, "expected _usageLog to be set");
  assert.ok(ctx.meta._usageLog.start, "expected start fields");
  assert.equal(ctx.meta._usageLog.start.model, "claude-opus-4-7");
  assert.equal(ctx.meta._usageLog.start.speed, "standard");
  assert.equal(ctx.meta._usageLog.start.service_tier, "standard");
  assert.equal(ctx.meta._usageLog.start.input_tokens, 100);
  assert.equal(ctx.meta._usageLog.start.cache_creation_input_tokens, 50);
  assert.equal(ctx.meta._usageLog.start.cache_read_input_tokens, 1000);
  assert.equal(ctx.meta._usageLog.start.ephemeral_1h_input_tokens, 50);
});

// --- 5. message_delta finalization ---

test("5. message_delta reads ctx.meta._usageLog and emits final record", async () => {
  const mod = await freshExt();
  const dir = await newTmp();
  const path = join(dir, "usage.jsonl");
  process.env.CACHE_FIX_USAGE_LOG = path;
  try {
    const ctx = {
      meta: {},
      event: mkMessageStart(),
      telemetry: { requestedModel: "claude-opus-4-7" },
      responseHeaders: mkHeaders(),
    };
    await mod.default.onStreamEvent(ctx);
    ctx.event = { type: "message_delta", usage: { output_tokens: 200 } };
    await mod.default.onStreamEvent(ctx);
    const text = await readFile(path, "utf8");
    const record = JSON.parse(text.trim());
    assert.equal(record.v, 1);
    assert.equal(record.output_tokens, 200);
    assert.equal(record.model, "claude-opus-4-7");
    assert.equal(record.requested_model, "claude-opus-4-7");
    assert.equal(record.model_mismatch, undefined, "no mismatch when models match");
  } finally {
    delete process.env.CACHE_FIX_USAGE_LOG;
    await rm(dir, { recursive: true, force: true });
  }
});

// --- 6. Delta computation ---

test("6. q5h_delta computed correctly from previous reading", () => {
  assert.equal(computeDelta(0.6, 0.5), 0.1.toFixed ? 0.6 - 0.5 : null);
  // strict numeric check (allow tiny float drift)
  const d = computeDelta(0.6, 0.5);
  assert.ok(Math.abs(d - 0.1) < 1e-9);
});

// --- 7. First-call deltas zero ---

test("7. first call after module load → deltas are 0", () => {
  assert.equal(computeDelta(0.5, null), 0);
  assert.equal(computeDelta(0.5, undefined), 0);
});

// --- 8. Session ID stability ---

test("8. multiple calls within process see the same sid", async () => {
  const mod = await freshExt();
  const dir = await newTmp();
  const path = join(dir, "usage.jsonl");
  process.env.CACHE_FIX_USAGE_LOG = path;
  try {
    for (let i = 0; i < 3; i++) {
      const ctx = {
        meta: {},
        event: mkMessageStart(),
        telemetry: {},
        responseHeaders: mkHeaders(),
      };
      await mod.default.onStreamEvent(ctx);
      ctx.event = { type: "message_delta", usage: { output_tokens: 50 } };
      await mod.default.onStreamEvent(ctx);
    }
    const text = await readFile(path, "utf8");
    const lines = text.split("\n").filter(Boolean);
    const sids = new Set(lines.map((l) => JSON.parse(l).sid));
    assert.equal(sids.size, 1, "all records in one process should share the same sid");
  } finally {
    delete process.env.CACHE_FIX_USAGE_LOG;
    await rm(dir, { recursive: true, force: true });
  }
});

// --- 9. Session ID format ---

test("9. generateSid matches /^[0-9a-f]{8}$/", () => {
  for (let i = 0; i < 50; i++) {
    const sid = generateSid();
    assert.match(sid, /^[0-9a-f]{8}$/, `sid ${sid} must be 8 lowercase hex chars`);
  }
});

// --- 10. Cache hit rate ---

test("10. cache_hit_rate computed correctly; zero when total is zero", () => {
  // 80 read out of 100 total → 0.8
  const r1 = assembleRecord({
    start: { input_tokens: 10, cache_creation_input_tokens: 10, cache_read_input_tokens: 80 },
    delta: { output_tokens: 5 },
    quota: parseQuotaHeaders({}),
    sid: "abcdef01",
  });
  assert.ok(Math.abs(r1.cache_hit_rate - 0.8) < 1e-9);

  // total 0 → 0
  const r2 = assembleRecord({
    start: { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
    delta: { output_tokens: 0 },
    quota: parseQuotaHeaders({}),
    sid: "abcdef01",
  });
  assert.equal(r2.cache_hit_rate, 0);
});

// --- 11. org_id hashing bit-exact match with claude-meter ---

test("11. org_id hashing matches sha256(raw).digest('hex').slice(0, 16) bit-exactly", () => {
  const raw = "acct-abc123-deadbeef";
  const expected = createHash("sha256").update(raw).digest("hex").slice(0, 16);
  assert.equal(hashOrgId(raw), expected);
  // Hashed value MUST NOT be the original
  assert.notEqual(hashOrgId(raw), raw);
  // Length is exactly 16 hex chars
  assert.match(hashOrgId(raw), /^[a-f0-9]{16}$/);
});

test("11b. assembled record stores hashed org_id, never raw", () => {
  const raw = "acct-secret-do-not-leak-XYZ";
  const headers = mkHeaders({ "anthropic-organization-id": raw });
  const record = assembleRecord({
    start: extractMessageStartFields(mkMessageStart()),
    delta: { output_tokens: 100 },
    quota: parseQuotaHeaders(headers),
    sid: "abcdef01",
  });
  assert.equal(record.org_id, hashOrgId(raw));
  // Raw value MUST NOT appear anywhere in the record
  assert.equal(JSON.stringify(record).includes(raw), false, "raw org_id must not leak into record");
});

// --- 12. Schema version ---

test("12. every record has v: 1 (literally the number 1)", () => {
  const record = assembleRecord({
    start: extractMessageStartFields(mkMessageStart()),
    delta: { output_tokens: 100 },
    quota: parseQuotaHeaders(mkHeaders()),
    sid: "abcdef01",
  });
  assert.equal(record.v, 1);
  // Must be number, not string
  assert.equal(typeof record.v, "number");
});

// --- 13. peak_hour absent ---

test("13. peak_hour is NOT in the emitted record", () => {
  const record = assembleRecord({
    start: extractMessageStartFields(mkMessageStart()),
    delta: { output_tokens: 100 },
    quota: parseQuotaHeaders(mkHeaders()),
    sid: "abcdef01",
  });
  assert.equal("peak_hour" in record, false, "peak_hour must not be in MeterRowSchema records");
});

// --- 14. Disabled extension (no per-call file mutation) ---

test("14. when extension is disabled (no message_start observed), nothing is emitted", async () => {
  const mod = await freshExt();
  const dir = await newTmp();
  const path = join(dir, "usage.jsonl");
  process.env.CACHE_FIX_USAGE_LOG = path;
  try {
    // Send only message_delta with no preceding message_start.
    const ctx = {
      meta: {},
      event: { type: "message_delta", usage: { output_tokens: 50 } },
      telemetry: {},
      responseHeaders: mkHeaders(),
    };
    await mod.default.onStreamEvent(ctx);
    let exists = false;
    try { await readFile(path, "utf8"); exists = true; } catch {}
    assert.equal(exists, false, "no file should be written when no start state was captured");
  } finally {
    delete process.env.CACHE_FIX_USAGE_LOG;
    await rm(dir, { recursive: true, force: true });
  }
});

// --- 15. Concurrency: 50 parallel writes ---

test("15. 50 parallel appendFile writes produce 50 well-formed JSON lines", async () => {
  const dir = await newTmp();
  const path = join(dir, "usage.jsonl");
  try {
    const records = Array.from({ length: 50 }, (_, i) => ({
      v: 1,
      ts: `2026-04-25T10:00:${String(i).padStart(2, "0")}Z`,
      sid: "abcdef01",
      model: "claude-opus-4-7",
      seq: i,
    }));
    await Promise.all(records.map((r) => writeRecord(r, path)));
    const text = await readFile(path, "utf8");
    const lines = text.split("\n").filter(Boolean);
    assert.equal(lines.length, 50, `expected 50 lines, got ${lines.length}`);
    for (const line of lines) {
      JSON.parse(line);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// --- 16. Header absence resilience ---

test("16. record assembled with safe defaults when every quota header is absent", () => {
  const record = assembleRecord({
    start: extractMessageStartFields(mkMessageStart()),
    delta: { output_tokens: 50 },
    quota: parseQuotaHeaders({}),
    sid: "abcdef01",
  });
  assert.equal(record.q5h, 0);
  assert.equal(record.q7d, 0);
  assert.equal(record.q5h_reset, 0);
  assert.equal(record.q7d_reset, 0);
  assert.equal(record.qstatus, "");
  assert.equal(record.qoverage, "");
  assert.equal(record.qclaim, "");
  assert.equal(record.qfallback_pct, 0);
});

// --- Bonus tests ---

test("requested_model + model_mismatch when they differ", () => {
  const record = assembleRecord({
    start: extractMessageStartFields(mkMessageStart({ message: { model: "claude-opus-4-6" } })),
    delta: { output_tokens: 100 },
    quota: parseQuotaHeaders({}),
    sid: "abcdef01",
    requestedModel: "claude-opus-4-7",
  });
  assert.equal(record.requested_model, "claude-opus-4-7");
  assert.equal(record.model, "claude-opus-4-6");
  assert.equal(record.model_mismatch, true);
});

test("requested_model + no model_mismatch when they match", () => {
  const record = assembleRecord({
    start: extractMessageStartFields(mkMessageStart()),
    delta: { output_tokens: 100 },
    quota: parseQuotaHeaders({}),
    sid: "abcdef01",
    requestedModel: "claude-opus-4-7",
  });
  assert.equal(record.requested_model, "claude-opus-4-7");
  assert.equal("model_mismatch" in record, false);
});

test("optional qoverage_util present when header has it", () => {
  const record = assembleRecord({
    start: extractMessageStartFields(mkMessageStart()),
    delta: { output_tokens: 100 },
    quota: parseQuotaHeaders(mkHeaders({ "anthropic-ratelimit-unified-overage-utilization": "0.42" })),
    sid: "abcdef01",
  });
  assert.equal(record.qoverage_util, 0.42);
});

test("end-to-end: two responses → second has non-zero deltas", async () => {
  const mod = await freshExt();
  const dir = await newTmp();
  const path = join(dir, "usage.jsonl");
  process.env.CACHE_FIX_USAGE_LOG = path;
  try {
    // Response 1 — q5h=0.5
    let ctx = {
      meta: {},
      event: mkMessageStart(),
      telemetry: {},
      responseHeaders: mkHeaders({ "anthropic-ratelimit-unified-5h-utilization": "0.5" }),
    };
    await mod.default.onStreamEvent(ctx);
    ctx.event = { type: "message_delta", usage: { output_tokens: 100 } };
    await mod.default.onStreamEvent(ctx);

    // Response 2 — q5h=0.6
    ctx = {
      meta: {},
      event: mkMessageStart(),
      telemetry: {},
      responseHeaders: mkHeaders({ "anthropic-ratelimit-unified-5h-utilization": "0.6" }),
    };
    await mod.default.onStreamEvent(ctx);
    ctx.event = { type: "message_delta", usage: { output_tokens: 100 } };
    await mod.default.onStreamEvent(ctx);

    const lines = (await readFile(path, "utf8")).split("\n").filter(Boolean);
    assert.equal(lines.length, 2);
    const r1 = JSON.parse(lines[0]);
    const r2 = JSON.parse(lines[1]);
    assert.equal(r1.q5h_delta, 0, "first record has zero delta");
    assert.ok(Math.abs(r2.q5h_delta - 0.1) < 1e-9, "second record has 0.1 delta");
  } finally {
    delete process.env.CACHE_FIX_USAGE_LOG;
    await rm(dir, { recursive: true, force: true });
  }
});

// --- request_id field (directive: proxy-usage-log-request-id) ---
//
// Schema: request_id?: string, max 64 chars.
// v4.2.0 flipped the default from off to on. The env-var
// CACHE_FIX_USAGE_LOG_REQID=off is now a kill-switch (omits the field)
// for operators stuck on a pre-meter-v0.7.0 install. Any other value
// (including unset) emits the field when the header is present.
// Four-cell matrix (gate × header) + three negative-content cases for the
// max(64) tripwire per Codex round-1 directive review.

// Sync gate wrapper for assembleRecord-only tests. Restores env in finally
// AFTER fn() returns synchronously. Do NOT use with async fn — see
// withReqIdGateAsync below.
function withReqIdGate(value, fn) {
  const prior = process.env.CACHE_FIX_USAGE_LOG_REQID;
  if (value === undefined) delete process.env.CACHE_FIX_USAGE_LOG_REQID;
  else process.env.CACHE_FIX_USAGE_LOG_REQID = value;
  try {
    return fn();
  } finally {
    if (prior === undefined) delete process.env.CACHE_FIX_USAGE_LOG_REQID;
    else process.env.CACHE_FIX_USAGE_LOG_REQID = prior;
  }
}

// Async gate wrapper — awaits fn() so the env stays set across the full
// async lifecycle. Without `await`, the sync `try/finally` restored env
// before any awaited inner work ran assembleRecord, silently dropping the
// gate. Bug surfaced in the e2e gate-on test on first run; this is the fix.
async function withReqIdGateAsync(value, fn) {
  const prior = process.env.CACHE_FIX_USAGE_LOG_REQID;
  if (value === undefined) delete process.env.CACHE_FIX_USAGE_LOG_REQID;
  else process.env.CACHE_FIX_USAGE_LOG_REQID = value;
  try {
    return await fn();
  } finally {
    if (prior === undefined) delete process.env.CACHE_FIX_USAGE_LOG_REQID;
    else process.env.CACHE_FIX_USAGE_LOG_REQID = prior;
  }
}

function recordWith(requestId, gate) {
  return withReqIdGate(gate, () =>
    assembleRecord({
      start: extractMessageStartFields(mkMessageStart()),
      delta: { output_tokens: 100 },
      quota: parseQuotaHeaders(mkHeaders()),
      sid: "abcdef01",
      requestId,
    }),
  );
}

// --- extractRequestId helper guards ---

test("extractRequestId: valid string passes through", () => {
  const reqId = "req_011CbQL6e8qVERUXKwYqUMMi";
  assert.equal(extractRequestId({ "request-id": reqId }), reqId);
});

test("extractRequestId: 64-char string passes (boundary)", () => {
  const reqId = "a".repeat(64);
  assert.equal(extractRequestId({ "request-id": reqId }), reqId);
});

test("extractRequestId: 65-char string returns undefined (max(64) tripwire)", () => {
  assert.equal(extractRequestId({ "request-id": "a".repeat(65) }), undefined);
});

test("extractRequestId: empty string returns undefined", () => {
  assert.equal(extractRequestId({ "request-id": "" }), undefined);
});

test("extractRequestId: missing header returns undefined", () => {
  assert.equal(extractRequestId({}), undefined);
});

test("extractRequestId: non-string value returns undefined (defensive)", () => {
  assert.equal(extractRequestId({ "request-id": 123 }), undefined);
  assert.equal(extractRequestId({ "request-id": null }), undefined);
  assert.equal(extractRequestId({ "request-id": ["x"] }), undefined);
});

test("extractRequestId: missing headers object returns undefined", () => {
  assert.equal(extractRequestId(null), undefined);
  assert.equal(extractRequestId(undefined), undefined);
});

// --- four-cell gate × header matrix ---

test("request_id: gate unset (v4.2.0 default-on) + header present → field emitted", () => {
  const r = recordWith("req_011CbQL6e8qVERUXKwYqUMMi", undefined);
  assert.equal(r.request_id, "req_011CbQL6e8qVERUXKwYqUMMi");
});

test("request_id: gate on (explicit) + header present → field emitted", () => {
  const r = recordWith("req_011CbQL6e8qVERUXKwYqUMMi", "on");
  assert.equal(r.request_id, "req_011CbQL6e8qVERUXKwYqUMMi");
});

test("request_id: gate unset + header absent → field omitted (optional)", () => {
  const r = recordWith(undefined, undefined);
  assert.ok(!("request_id" in r), "request_id must be absent, not undefined-valued");
});

test("request_id: gate=off (kill-switch) + header present → field NEVER emitted", () => {
  const r = recordWith("req_011CbQL6e8qVERUXKwYqUMMi", "off");
  assert.ok(!("request_id" in r), "explicit off must suppress the field even when header is present");
});

test("request_id: gate=off + header absent → field NEVER emitted", () => {
  const r = recordWith(undefined, "off");
  assert.ok(!("request_id" in r));
});

// --- negative-content tripwires for max(64) at the assembleRecord seam ---
// extractRequestId already filters these out before reaching assembleRecord,
// but we exercise the assembleRecord boundary too so the gate is the
// last line of defense if anyone refactors and bypasses the extractor.

test("request_id: gate on + caller passes empty string → field omitted", () => {
  const r = recordWith("", "on");
  assert.ok(!("request_id" in r));
});

test("request_id: gate on + caller passes 65-char string → field omitted", () => {
  // Belt-and-braces: assembleRecord enforces the max(64) constraint too,
  // so a refactor that bypasses extractRequestId still cannot emit a row
  // that would fail claude-meter's strict-object validation.
  const r = recordWith("a".repeat(65), "on");
  assert.ok(!("request_id" in r));
});

test("request_id: gate on + 64-char string (boundary) → field emitted", () => {
  const r = recordWith("a".repeat(64), "on");
  assert.equal(r.request_id, "a".repeat(64));
});

test("request_id: gate on + non-string caller value → field omitted", () => {
  for (const bad of [123, null, undefined, ["x"], { x: 1 }, true]) {
    const r = recordWith(bad, "on");
    assert.ok(!("request_id" in r), `non-string ${typeof bad} must not emit`);
  }
});

// --- gate runtime-readable ---

test("request_id: gate is read per-call (image-strip pattern)", () => {
  // v4.2.0: default is on; only =off suppresses. Flip between on/off in
  // the same process to prove the gate isn't cached at module load.
  const reqId = "req_test_runtime";
  const r1 = recordWith(reqId, "on");
  assert.equal(r1.request_id, reqId);
  const r2 = recordWith(reqId, "off");
  assert.ok(!("request_id" in r2));
  const r3 = recordWith(reqId, undefined); // default-on
  assert.equal(r3.request_id, reqId);
});

// --- end-to-end: gate + header → field on disk ---

test("request_id end-to-end: gate on + header → field present in jsonl row", async () => {
  await withReqIdGateAsync("on", async () => {
    const mod = await freshExt();
    const dir = await newTmp();
    const path = join(dir, "usage.jsonl");
    process.env.CACHE_FIX_USAGE_LOG = path;
    try {
      const reqId = "req_011CbQL6e8qVERUXKwYqUMMi";
      const ctx = {
        meta: {},
        event: mkMessageStart(),
        telemetry: {},
        responseHeaders: mkHeaders({ "request-id": reqId }),
      };
      await mod.default.onStreamEvent(ctx);
      ctx.event = { type: "message_delta", usage: { output_tokens: 100 } };
      await mod.default.onStreamEvent(ctx);

      const lines = (await readFile(path, "utf8")).split("\n").filter(Boolean);
      assert.equal(lines.length, 1);
      const row = JSON.parse(lines[0]);
      assert.equal(row.request_id, reqId);
    } finally {
      delete process.env.CACHE_FIX_USAGE_LOG;
      await rm(dir, { recursive: true, force: true });
    }
  });
});

test("request_id end-to-end: gate=off (v4.2.0 kill-switch) + header → field absent in jsonl row", async () => {
  await withReqIdGateAsync("off", async () => {
    const mod = await freshExt();
    const dir = await newTmp();
    const path = join(dir, "usage.jsonl");
    process.env.CACHE_FIX_USAGE_LOG = path;
    try {
      const ctx = {
        meta: {},
        event: mkMessageStart(),
        telemetry: {},
        responseHeaders: mkHeaders({ "request-id": "req_should_not_appear" }),
      };
      await mod.default.onStreamEvent(ctx);
      ctx.event = { type: "message_delta", usage: { output_tokens: 100 } };
      await mod.default.onStreamEvent(ctx);

      const lines = (await readFile(path, "utf8")).split("\n").filter(Boolean);
      assert.equal(lines.length, 1);
      const row = JSON.parse(lines[0]);
      assert.ok(!("request_id" in row));
      assert.ok(!lines[0].includes("req_should_not_appear"));
    } finally {
      delete process.env.CACHE_FIX_USAGE_LOG;
      await rm(dir, { recursive: true, force: true });
    }
  });
});

// --- agent_id + agent_id_source fields (directive: proxy-workflow-agent-id-synthesis) ---
//
// Schema: agent_id?: string max 64; agent_id_source?: enum "cc_header" | "cache_fix_derived".
// Gated on CACHE_FIX_USAGE_LOG_AGENT_ID=on. Mirrors the request_id rollout
// pattern at v4.1.0 → v4.2.0. Cross-repo: meter v0.8.0+ accepts these
// fields; older meter rejects rows that carry them.

function withAgentIdGate(value, fn) {
  const prior = process.env.CACHE_FIX_USAGE_LOG_AGENT_ID;
  if (value === undefined) delete process.env.CACHE_FIX_USAGE_LOG_AGENT_ID;
  else process.env.CACHE_FIX_USAGE_LOG_AGENT_ID = value;
  try {
    return fn();
  } finally {
    if (prior === undefined) delete process.env.CACHE_FIX_USAGE_LOG_AGENT_ID;
    else process.env.CACHE_FIX_USAGE_LOG_AGENT_ID = prior;
  }
}

test("agent_id gate-off (env unset) + valid workflowAgent → fields OMITTED", () => {
  withAgentIdGate(undefined, () => {
    const start = extractMessageStartFields(mkMessageStart());
    const quota = parseQuotaHeaders(mkHeaders());
    const record = assembleRecord({
      start, delta: { output_tokens: 5 }, quota, sid: "abcdef01",
      workflowAgent: { id: "wf-derived-aabbccdd", source: "cache_fix_derived" },
    });
    assert.ok(!("agent_id" in record));
    assert.ok(!("agent_id_source" in record));
  });
});

test("agent_id gate-on + cache_fix_derived workflowAgent → fields PRESENT", () => {
  withAgentIdGate("on", () => {
    const start = extractMessageStartFields(mkMessageStart());
    const quota = parseQuotaHeaders(mkHeaders());
    const record = assembleRecord({
      start, delta: { output_tokens: 5 }, quota, sid: "abcdef01",
      workflowAgent: { id: "wf-derived-aabbccdd", source: "cache_fix_derived" },
    });
    assert.equal(record.agent_id, "wf-derived-aabbccdd");
    assert.equal(record.agent_id_source, "cache_fix_derived");
  });
});

test("agent_id gate-on + cc_header workflowAgent (Task subagent) → fields PRESENT with canonical source", () => {
  withAgentIdGate("on", () => {
    const start = extractMessageStartFields(mkMessageStart());
    const quota = parseQuotaHeaders(mkHeaders());
    const record = assembleRecord({
      start, delta: { output_tokens: 5 }, quota, sid: "abcdef01",
      workflowAgent: { id: "task-canonical-id", source: "cc_header" },
    });
    assert.equal(record.agent_id, "task-canonical-id");
    assert.equal(record.agent_id_source, "cc_header");
  });
});

test("agent_id gate-on + no workflowAgent on meta → fields OMITTED", () => {
  withAgentIdGate("on", () => {
    const start = extractMessageStartFields(mkMessageStart());
    const quota = parseQuotaHeaders(mkHeaders());
    const record = assembleRecord({
      start, delta: { output_tokens: 5 }, quota, sid: "abcdef01",
      // workflowAgent intentionally omitted
    });
    assert.ok(!("agent_id" in record));
    assert.ok(!("agent_id_source" in record));
  });
});

test("agent_id gate-on + 64-char id → accepted; 65-char id → omitted (schema tripwire)", () => {
  withAgentIdGate("on", () => {
    const start = extractMessageStartFields(mkMessageStart());
    const quota = parseQuotaHeaders(mkHeaders());
    const id64 = "a".repeat(64);
    const record64 = assembleRecord({
      start, delta: { output_tokens: 5 }, quota, sid: "abcdef01",
      workflowAgent: { id: id64, source: "cc_header" },
    });
    assert.equal(record64.agent_id, id64);
    const id65 = "a".repeat(65);
    const record65 = assembleRecord({
      start, delta: { output_tokens: 5 }, quota, sid: "abcdef01",
      workflowAgent: { id: id65, source: "cc_header" },
    });
    assert.ok(!("agent_id" in record65), "65-char id must be rejected at emit time");
    assert.ok(!("agent_id_source" in record65), "agent_id_source must be paired-omitted when agent_id rejects");
  });
});

test("agent_id gate-on + unknown source → fields OMITTED (enum strictness)", () => {
  withAgentIdGate("on", () => {
    const start = extractMessageStartFields(mkMessageStart());
    const quota = parseQuotaHeaders(mkHeaders());
    const record = assembleRecord({
      start, delta: { output_tokens: 5 }, quota, sid: "abcdef01",
      workflowAgent: { id: "wf-id", source: "dashboard_manual" }, // not in enum
    });
    assert.ok(!("agent_id" in record));
    assert.ok(!("agent_id_source" in record));
  });
});

test("agent_id gate-on + empty id → fields OMITTED", () => {
  withAgentIdGate("on", () => {
    const start = extractMessageStartFields(mkMessageStart());
    const quota = parseQuotaHeaders(mkHeaders());
    const record = assembleRecord({
      start, delta: { output_tokens: 5 }, quota, sid: "abcdef01",
      workflowAgent: { id: "", source: "cc_header" },
    });
    assert.ok(!("agent_id" in record));
  });
});

test("agent_id gate-on + non-string id → fields OMITTED (defensive type check)", () => {
  withAgentIdGate("on", () => {
    const start = extractMessageStartFields(mkMessageStart());
    const quota = parseQuotaHeaders(mkHeaders());
    const record = assembleRecord({
      start, delta: { output_tokens: 5 }, quota, sid: "abcdef01",
      workflowAgent: { id: 12345, source: "cc_header" },
    });
    assert.ok(!("agent_id" in record));
  });
});

test("agent_id e2e: gate-on + ctx.meta._workflowAgentId from synthesis → row carries fields", async () => {
  const mod = await freshExt();
  const dir = await newTmp();
  const path = join(dir, "usage.jsonl");
  process.env.CACHE_FIX_USAGE_LOG = path;
  process.env.CACHE_FIX_USAGE_LOG_AGENT_ID = "on";
  try {
    const ctx = {
      meta: { _workflowAgentId: { id: "wf-aabbccddeeff0011", parentId: "p-1234567890abcdef", source: "cache_fix_derived" } },
      event: mkMessageStart(),
      telemetry: {},
      responseHeaders: mkHeaders(),
    };
    await mod.default.onStreamEvent(ctx);
    ctx.event = { type: "message_delta", usage: { output_tokens: 100 } };
    await mod.default.onStreamEvent(ctx);

    const lines = (await readFile(path, "utf8")).split("\n").filter(Boolean);
    assert.equal(lines.length, 1);
    const row = JSON.parse(lines[0]);
    assert.equal(row.agent_id, "wf-aabbccddeeff0011");
    assert.equal(row.agent_id_source, "cache_fix_derived");
  } finally {
    delete process.env.CACHE_FIX_USAGE_LOG;
    delete process.env.CACHE_FIX_USAGE_LOG_AGENT_ID;
    await rm(dir, { recursive: true, force: true });
  }
});

test("agent_id e2e: gate-off + ctx.meta._workflowAgentId present → row omits fields (back-compat default-off)", async () => {
  const mod = await freshExt();
  const dir = await newTmp();
  const path = join(dir, "usage.jsonl");
  process.env.CACHE_FIX_USAGE_LOG = path;
  // CACHE_FIX_USAGE_LOG_AGENT_ID intentionally unset
  try {
    const ctx = {
      meta: { _workflowAgentId: { id: "wf-aabbccddeeff0011", parentId: "p-1234567890abcdef", source: "cache_fix_derived" } },
      event: mkMessageStart(),
      telemetry: {},
      responseHeaders: mkHeaders(),
    };
    await mod.default.onStreamEvent(ctx);
    ctx.event = { type: "message_delta", usage: { output_tokens: 100 } };
    await mod.default.onStreamEvent(ctx);

    const lines = (await readFile(path, "utf8")).split("\n").filter(Boolean);
    assert.equal(lines.length, 1);
    const row = JSON.parse(lines[0]);
    assert.ok(!("agent_id" in row));
    assert.ok(!("agent_id_source" in row));
    // Sanity: the id is not anywhere else in the line.
    assert.ok(!lines[0].includes("wf-aabbccddeeff0011"));
  } finally {
    delete process.env.CACHE_FIX_USAGE_LOG;
    await rm(dir, { recursive: true, force: true });
  }
});

// --- ttl_tier + duration_ms fields (directive: cache-fix#297, meter#42) ---
//
// Schema (both optional):
//   ttl_tier?: z.enum(["5m","1h"])
//   duration_ms?: z.number().int().min(0)
// Gated on CACHE_FIX_USAGE_LOG_EXTENDED=on. Mirrors the agent_id rollout
// pattern. Cross-repo: claude-code-meter must have the meter#42 schema
// change published in a release the operator has installed — the env-var IS
// the operator's attestation of that. Older meter installs reject rows
// carrying these keys (MeterRowSchema is a z.strictObject; safeParse fails
// silently at writer.mjs:68-70 and jsonl-tailer.mjs:143-153).

function withExtendedGate(value, fn) {
  const prior = process.env.CACHE_FIX_USAGE_LOG_EXTENDED;
  if (value === undefined) delete process.env.CACHE_FIX_USAGE_LOG_EXTENDED;
  else process.env.CACHE_FIX_USAGE_LOG_EXTENDED = value;
  try {
    return fn();
  } finally {
    if (prior === undefined) delete process.env.CACHE_FIX_USAGE_LOG_EXTENDED;
    else process.env.CACHE_FIX_USAGE_LOG_EXTENDED = prior;
  }
}

test("extended gate-off (env unset) + valid ttlTier + durationMs → fields OMITTED", () => {
  withExtendedGate(undefined, () => {
    const start = extractMessageStartFields(mkMessageStart());
    const quota = parseQuotaHeaders(mkHeaders());
    const record = assembleRecord({
      start, delta: { output_tokens: 5 }, quota, sid: "abcdef01",
      ttlTier: "1h", durationMs: 123,
    });
    assert.ok(!("ttl_tier" in record));
    assert.ok(!("duration_ms" in record));
  });
});

test("extended gate-on + ttlTier=1h + durationMs=123 → both fields PRESENT", () => {
  withExtendedGate("on", () => {
    const start = extractMessageStartFields(mkMessageStart());
    const quota = parseQuotaHeaders(mkHeaders());
    const record = assembleRecord({
      start, delta: { output_tokens: 5 }, quota, sid: "abcdef01",
      ttlTier: "1h", durationMs: 123,
    });
    assert.equal(record.ttl_tier, "1h");
    assert.equal(record.duration_ms, 123);
  });
});

test("extended gate-on + ttlTier=5m → field PRESENT (other enum member)", () => {
  withExtendedGate("on", () => {
    const start = extractMessageStartFields(mkMessageStart());
    const quota = parseQuotaHeaders(mkHeaders());
    const record = assembleRecord({
      start, delta: { output_tokens: 5 }, quota, sid: "abcdef01",
      ttlTier: "5m",
    });
    assert.equal(record.ttl_tier, "5m");
  });
});

test("extended gate-on + ttlTier is bogus string → field OMITTED (enum tripwire)", () => {
  withExtendedGate("on", () => {
    const start = extractMessageStartFields(mkMessageStart());
    const quota = parseQuotaHeaders(mkHeaders());
    const record = assembleRecord({
      start, delta: { output_tokens: 5 }, quota, sid: "abcdef01",
      ttlTier: "1d",
    });
    assert.ok(!("ttl_tier" in record));
  });
});

test("extended gate-on + ttlTier undefined → field OMITTED (source unset)", () => {
  withExtendedGate("on", () => {
    const start = extractMessageStartFields(mkMessageStart());
    const quota = parseQuotaHeaders(mkHeaders());
    const record = assembleRecord({
      start, delta: { output_tokens: 5 }, quota, sid: "abcdef01",
      // ttlTier intentionally omitted
    });
    assert.ok(!("ttl_tier" in record));
  });
});

test("extended gate-on + durationMs negative → field OMITTED (min(0) tripwire)", () => {
  withExtendedGate("on", () => {
    const start = extractMessageStartFields(mkMessageStart());
    const quota = parseQuotaHeaders(mkHeaders());
    const record = assembleRecord({
      start, delta: { output_tokens: 5 }, quota, sid: "abcdef01",
      durationMs: -1,
    });
    assert.ok(!("duration_ms" in record));
  });
});

test("extended gate-on + durationMs non-integer → field OMITTED (int() tripwire)", () => {
  withExtendedGate("on", () => {
    const start = extractMessageStartFields(mkMessageStart());
    const quota = parseQuotaHeaders(mkHeaders());
    const record = assembleRecord({
      start, delta: { output_tokens: 5 }, quota, sid: "abcdef01",
      durationMs: 1.5,
    });
    assert.ok(!("duration_ms" in record));
  });
});

test("extended gate-on + durationMs is a string → field OMITTED (defensive type check)", () => {
  withExtendedGate("on", () => {
    const start = extractMessageStartFields(mkMessageStart());
    const quota = parseQuotaHeaders(mkHeaders());
    const record = assembleRecord({
      start, delta: { output_tokens: 5 }, quota, sid: "abcdef01",
      durationMs: "123",
    });
    assert.ok(!("duration_ms" in record));
  });
});

test("extended gate-on + durationMs=0 → field PRESENT (min(0) admits zero)", () => {
  withExtendedGate("on", () => {
    const start = extractMessageStartFields(mkMessageStart());
    const quota = parseQuotaHeaders(mkHeaders());
    const record = assembleRecord({
      start, delta: { output_tokens: 5 }, quota, sid: "abcdef01",
      durationMs: 0,
    });
    assert.equal(record.duration_ms, 0);
  });
});

test("extended gate-on + ttlTier valid but durationMs invalid → mixed emit (independent gates)", () => {
  withExtendedGate("on", () => {
    const start = extractMessageStartFields(mkMessageStart());
    const quota = parseQuotaHeaders(mkHeaders());
    const record = assembleRecord({
      start, delta: { output_tokens: 5 }, quota, sid: "abcdef01",
      ttlTier: "1h", durationMs: -5,
    });
    assert.equal(record.ttl_tier, "1h");
    assert.ok(!("duration_ms" in record));
  });
});

test("extended e2e: gate-on + ctx.meta._ttlTier + onRequest/onResponseStart timing → row carries fields", async () => {
  const mod = await freshExt();
  const dir = await newTmp();
  const path = join(dir, "usage.jsonl");
  process.env.CACHE_FIX_USAGE_LOG = path;
  process.env.CACHE_FIX_USAGE_LOG_EXTENDED = "on";
  try {
    const ctx = {
      meta: { _ttlTier: "1h" },
      body: {},
      event: mkMessageStart(),
      telemetry: {},
      responseHeaders: mkHeaders(),
    };
    // Simulate the lifecycle: onRequest → onResponseStart → message_start → message_delta.
    await mod.default.onRequest(ctx);
    // Force a small measurable gap so durationMs is > 0 without being flaky.
    await new Promise((r) => setTimeout(r, 5));
    await mod.default.onResponseStart(ctx);
    await mod.default.onStreamEvent(ctx);
    ctx.event = { type: "message_delta", usage: { output_tokens: 100 } };
    await mod.default.onStreamEvent(ctx);

    const lines = (await readFile(path, "utf8")).split("\n").filter(Boolean);
    assert.equal(lines.length, 1);
    const row = JSON.parse(lines[0]);
    assert.equal(row.ttl_tier, "1h");
    assert.equal(typeof row.duration_ms, "number");
    assert.ok(row.duration_ms >= 0, `duration_ms should be >= 0, got ${row.duration_ms}`);
    assert.ok(Number.isInteger(row.duration_ms), "duration_ms must be an integer");
  } finally {
    delete process.env.CACHE_FIX_USAGE_LOG;
    delete process.env.CACHE_FIX_USAGE_LOG_EXTENDED;
    await rm(dir, { recursive: true, force: true });
  }
});

test("extended e2e: gate-off + ctx.meta._ttlTier present → row omits fields (back-compat default-off)", async () => {
  const mod = await freshExt();
  const dir = await newTmp();
  const path = join(dir, "usage.jsonl");
  process.env.CACHE_FIX_USAGE_LOG = path;
  // CACHE_FIX_USAGE_LOG_EXTENDED intentionally unset
  try {
    const ctx = {
      meta: { _ttlTier: "1h" },
      body: {},
      event: mkMessageStart(),
      telemetry: {},
      responseHeaders: mkHeaders(),
    };
    await mod.default.onRequest(ctx);
    await mod.default.onResponseStart(ctx);
    await mod.default.onStreamEvent(ctx);
    ctx.event = { type: "message_delta", usage: { output_tokens: 100 } };
    await mod.default.onStreamEvent(ctx);

    const lines = (await readFile(path, "utf8")).split("\n").filter(Boolean);
    assert.equal(lines.length, 1);
    const row = JSON.parse(lines[0]);
    assert.ok(!("ttl_tier" in row));
    assert.ok(!("duration_ms" in row));
  } finally {
    delete process.env.CACHE_FIX_USAGE_LOG;
    await rm(dir, { recursive: true, force: true });
  }
});

test("extended gate-on + onResponseStart never fired → duration_ms OMITTED (honest missing timing)", async () => {
  const mod = await freshExt();
  const dir = await newTmp();
  const path = join(dir, "usage.jsonl");
  process.env.CACHE_FIX_USAGE_LOG = path;
  process.env.CACHE_FIX_USAGE_LOG_EXTENDED = "on";
  try {
    const ctx = {
      meta: { _ttlTier: "1h" },
      body: {},
      event: mkMessageStart(),
      telemetry: {},
      responseHeaders: mkHeaders(),
    };
    // Deliberately skip onRequest and onResponseStart — timing is unavailable.
    await mod.default.onStreamEvent(ctx);
    ctx.event = { type: "message_delta", usage: { output_tokens: 100 } };
    await mod.default.onStreamEvent(ctx);

    const lines = (await readFile(path, "utf8")).split("\n").filter(Boolean);
    const row = JSON.parse(lines[0]);
    assert.equal(row.ttl_tier, "1h", "ttl_tier still emits — its source is present");
    assert.ok(!("duration_ms" in row), "duration_ms omitted when timing hooks didn't fire");
  } finally {
    delete process.env.CACHE_FIX_USAGE_LOG;
    delete process.env.CACHE_FIX_USAGE_LOG_EXTENDED;
    await rm(dir, { recursive: true, force: true });
  }
});

// --- Retention: pruneUsageLog / CACHE_FIX_USAGE_LOG_RETENTION_DAYS ---

const DAY = 86_400_000;
const isoAgo = (now, days) => new Date(now - days * DAY).toISOString();
const rowsOf = async (path) => (await readFile(path, "utf8")).split("\n").filter(Boolean);
const tsOf = async (path) => (await rowsOf(path)).map((l) => JSON.parse(l).ts);

async function withLog(fn) {
  const mod = await freshExt();
  const dir = await newTmp();
  const path = join(dir, "usage.jsonl");
  process.env.CACHE_FIX_USAGE_LOG = path;
  try {
    await fn(mod, path);
  } finally {
    delete process.env.CACHE_FIX_USAGE_LOG;
    await rm(dir, { recursive: true, force: true });
  }
}

test("retention: rows older than the window are dropped, rows inside it stay", async () => {
  await withLog(async (mod, path) => {
    const now = Date.now();
    for (const d of [40, 31, 1, 0]) await writeRecord({ v: 1, ts: isoAgo(now, d) }, path);
    await mod.pruneUsageLog(path, now, 30);
    assert.deepEqual(await tsOf(path), [isoAgo(now, 1), isoAgo(now, 0)]);
  });
});

test("retention: a row appended while a prune is in progress survives", async () => {
  await withLog(async (mod, path) => {
    const now = Date.now();
    for (const d of [40, 1]) await writeRecord({ v: 1, ts: isoAgo(now, d) }, path);
    const during = { v: 1, ts: isoAgo(now, 0) };
    await mod.pruneUsageLog(path, now, 30, () => writeRecord(during, path));
    assert.deepEqual((await tsOf(path)).sort(), [isoAgo(now, 1), during.ts].sort());
  });
});

test("retention: the first 1000 rows inside the window leave the file untouched", async () => {
  await withLog(async (mod, path) => {
    const now = Date.now();
    const rows = Array.from({ length: 999 }, (_, i) => JSON.stringify({ v: 1, ts: isoAgo(now, i / 1000) }));
    rows.unshift("not json {"); // an undatable line in the sample does not trigger a prune
    rows.push(JSON.stringify({ v: 1, ts: isoAgo(now, 40) }));
    await writeFile(path, rows.join("\n") + "\n");
    const before = { ino: (await stat(path)).ino, text: await readFile(path, "utf8") };
    await mod.pruneUsageLog(path, now, 30);
    assert.equal((await stat(path)).ino, before.ino);
    assert.equal(await readFile(path, "utf8"), before.text, "row 1001 is not examined");
  });
});

test("retention: a fresh first row does not hide an older row behind it", async () => {
  await withLog(async (mod, path) => {
    const now = Date.now();
    // The shape a prune race leaves: rows appended meanwhile precede the folded-back older ones.
    for (const d of [0, 40, 1]) await writeRecord({ v: 1, ts: isoAgo(now, d) }, path);
    await mod.pruneUsageLog(path, now, 30);
    assert.deepEqual(await tsOf(path), [isoAgo(now, 0), isoAgo(now, 1)]);
  });
});

test("retention: only a positive whole number in CACHE_FIX_USAGE_LOG_RETENTION_DAYS turns the prune on", async () => {
  const mod = await freshExt();
  const off = [undefined, "", " ", "abc", "0", "-5", "+30", "30abc", "1.5", "1e3", "0x1e", "3 0"];
  try {
    for (const [raw, want] of [...off.map((v) => [v, null]), ["1", 1], ["90", 90], [" 30\n", 30]]) {
      if (raw === undefined) delete process.env.CACHE_FIX_USAGE_LOG_RETENTION_DAYS;
      else process.env.CACHE_FIX_USAGE_LOG_RETENTION_DAYS = raw;
      assert.equal(mod.retentionDays(), want, `raw=${raw}`);
    }
  } finally {
    delete process.env.CACHE_FIX_USAGE_LOG_RETENTION_DAYS;
  }
});

test("retention: a row appended during a multi-MiB fold-back is not spliced into a folded row", async () => {
  await withLog(async (mod, path) => {
    const now = Date.now();
    const pad = "x".repeat(1000);
    const rows = Array.from({ length: 8000 }, (_, n) => JSON.stringify({ v: 1, ts: isoAgo(now, 1), n, pad }));
    await writeFile(path, JSON.stringify({ v: 1, ts: isoAgo(now, 40), pad }) + "\n" + rows.join("\n") + "\n");
    // A writer that never pauses: some append lands between two write() calls of a fold-back flush.
    let appended = 0;
    let stop = false;
    let appender;
    await mod.pruneUsageLog(path, now, 30, () => {
      appender = (async () => {
        while (!stop) await writeRecord({ v: 1, ts: isoAgo(now, 0), a: appended++ }, path);
      })();
    });
    stop = true;
    await appender;
    const parsed = (await rowsOf(path)).map((l) => JSON.parse(l)); // a spliced line throws here
    assert.deepEqual(parsed.filter((r) => "n" in r).map((r) => r.n).sort((a, b) => a - b), rows.map((_, n) => n));
    assert.equal(parsed.filter((r) => "a" in r).length, appended);
    assert.ok(appended > 0);
  });
});

test("retention: lines that do not parse or carry no ts are kept", async () => {
  await withLog(async (mod, path) => {
    const now = Date.now();
    const lines = [
      JSON.stringify({ v: 1, ts: isoAgo(now, 40) }),
      "not json {",
      JSON.stringify({ v: 1, note: "no ts" }),
      "null",
      JSON.stringify({ v: 1, ts: isoAgo(now, 2) }),
    ];
    await writeFile(path, lines.join("\n") + "\n");
    await mod.pruneUsageLog(path, now, 30);
    assert.deepEqual(await rowsOf(path), lines.slice(1));
  });
});

test("retention: a leftover set-aside file of a dead pid is folded back", async () => {
  await withLog(async (mod, path) => {
    const now = Date.now();
    const leftover = `${path}.prune-2147483647-0badc0de`;
    await writeFile(leftover, [40, 3].map((d) => JSON.stringify({ v: 1, ts: isoAgo(now, d) })).join("\n") + "\n");
    await writeRecord({ v: 1, ts: isoAgo(now, 0) }, path);
    await mod.pruneUsageLog(path, now, 30);
    assert.deepEqual((await tsOf(path)).sort(), [isoAgo(now, 3), isoAgo(now, 0)].sort());
    await assert.rejects(stat(leftover), { code: "ENOENT" });
  });
});

test("retention: a leftover set-aside file of another live pid is left alone", async () => {
  await withLog(async (mod, path) => {
    const now = Date.now();
    const leftover = `${path}.prune-${process.ppid}-0badc0de`; // our parent: alive, not us
    const text = JSON.stringify({ v: 1, ts: isoAgo(now, 3) }) + "\n";
    await writeFile(leftover, text);
    await writeRecord({ v: 1, ts: isoAgo(now, 0) }, path);
    await mod.pruneUsageLog(path, now, 30);
    assert.equal(await readFile(leftover, "utf8"), text);
    assert.deepEqual(await tsOf(path), [isoAgo(now, 0)]);
  });
});

test("retention: a leftover set-aside file of our own pid that no prune here is folding is folded back", async () => {
  await withLog(async (mod, path) => {
    const now = Date.now();
    const leftover = `${path}.prune-${process.pid}-0badc0de`; // a restarted container is pid 1 again
    await writeFile(leftover, [40, 3].map((d) => JSON.stringify({ v: 1, ts: isoAgo(now, d) })).join("\n") + "\n");
    await writeRecord({ v: 1, ts: isoAgo(now, 0) }, path);
    await mod.pruneUsageLog(path, now, 30);
    assert.deepEqual((await tsOf(path)).sort(), [isoAgo(now, 3), isoAgo(now, 0)].sort());
    await assert.rejects(stat(leftover), { code: "ENOENT" });
  });
});

test("retention: a prune started inside another prune of the same pid neither overwrites nor folds back its set-aside", async () => {
  await withLog(async (mod, path) => {
    const now = Date.now();
    const keep = { v: 1, ts: isoAgo(now, 1) };
    for (const r of [{ v: 1, ts: isoAgo(now, 40) }, keep]) await writeRecord(r, path);
    // The shape of a hot reload: a second module instance, same pid, throttle reset.
    await mod.pruneUsageLog(path, now, 30, async () => {
      await writeRecord({ v: 1, ts: isoAgo(now, 40) }, path);
      await mod.pruneUsageLog(path, now, 30);
    });
    assert.deepEqual(await tsOf(path), [keep.ts]);
  });
});

test("retention: an error while folding back keeps the set-aside file", async () => {
  await withLog(async (mod, path) => {
    const now = Date.now();
    const text = [40, 3].map((d) => JSON.stringify({ v: 1, ts: isoAgo(now, d) })).join("\n") + "\n";
    await writeFile(path, text);
    // A directory where the log should be: the append of the surviving row fails.
    await assert.rejects(mod.pruneUsageLog(path, now, 30, () => mkdir(path)), { code: "EISDIR" });
    const kept = (await readdir(dirname(path))).filter((n) => n.startsWith("usage.jsonl.prune-"));
    assert.equal(kept.length, 1);
    assert.equal(await readFile(join(dirname(path), kept[0]), "utf8"), text);
  });
});

test("retention: the next prune of the same process recovers a fold-back that failed part-way", async () => {
  await withLog(async (mod, path) => {
    const now = Date.now();
    await writeFile(path, [40, 3].map((d) => JSON.stringify({ v: 1, ts: isoAgo(now, d) })).join("\n") + "\n");
    await assert.rejects(mod.pruneUsageLog(path, now, 30, () => mkdir(path)), { code: "EISDIR" });
    await rm(path, { recursive: true }); // the cause is gone
    await mod.pruneUsageLog(path, now, 30);
    assert.deepEqual(await tsOf(path), [isoAgo(now, 3)]);
    assert.deepEqual((await readdir(dirname(path))).filter((n) => n.startsWith("usage.jsonl.prune-")), []);
  });
});

test("retention: a fold-back flushes before a line would cross the bound and writes a big line alone", async () => {
  await withLog(async (mod, path) => {
    const now = Date.now();
    const small = JSON.stringify({ v: 1, ts: isoAgo(now, 1), pad: "x".repeat(900) });
    const big = "y".repeat(300_000); // undatable, so kept
    await writeFile(path, [JSON.stringify({ v: 1, ts: isoAgo(now, 40) }), ...Array(30).fill(small), big, small].join("\n") + "\n");
    const writes = [];
    const real = fsp.appendFile;
    mock.method(fsp, "appendFile", (p, data, ...rest) => {
      if (p === path) writes.push(data);
      return real(p, data, ...rest);
    });
    syncBuiltinESMExports();
    try {
      await mod.pruneUsageLog(path, now, 30);
    } finally {
      mock.restoreAll();
      syncBuiltinESMExports();
    }
    assert.ok(writes.length >= 3, `fold-back wrote ${writes.length} times`);
    for (const w of writes) assert.ok(w.length <= 1 << 16 || w === big + "\n", `a ${w.length}-unit write mixes the big line with others`);
  });
});

// One request through the extension: appends one row and, when due, starts a prune.
async function emitRow(mod) {
  const ctx = { meta: {}, event: mkMessageStart(), telemetry: {}, responseHeaders: mkHeaders() };
  await mod.default.onStreamEvent(ctx);
  ctx.event = { type: "message_delta", usage: { output_tokens: 1 } };
  await mod.default.onStreamEvent(ctx);
}

test("retention: without a value nothing is pruned, and one set later in the same process prunes", async () => {
  await withLog(async (mod, path) => {
    const old = JSON.stringify({ v: 1, ts: isoAgo(Date.now(), 400) }) + "\n";
    await writeFile(path, old);
    const { ino } = await stat(path);
    // A dead pid's set-aside: any prune that runs folds it back, so off leaves it.
    const leftover = `${path}.prune-2147483647-0badc0de`;
    await writeFile(leftover, old);
    let before = old;
    try {
      for (const raw of [undefined, "", "30abc"]) {
        if (raw !== undefined) process.env.CACHE_FIX_USAGE_LOG_RETENTION_DAYS = raw;
        await emitRow(mod);
        await new Promise((r) => setTimeout(r, 200)); // time for a wrongly started prune
        assert.equal(await readFile(leftover, "utf8").catch(() => null), old, `raw=${raw}: the set-aside was touched`);
        const text = await readFile(path, "utf8");
        assert.ok(text.startsWith(before), `raw=${raw}: the bytes already there changed`);
        assert.equal(text.slice(before.length).split("\n").length, 2, `raw=${raw}: one row appended`);
        assert.equal((await stat(path)).ino, ino, `raw=${raw}: the file was renamed away`);
        assert.deepEqual((await readdir(dirname(path))).sort(), ["usage.jsonl", "usage.jsonl.prune-2147483647-0badc0de"], `raw=${raw}`);
        before = text;
      }
      process.env.CACHE_FIX_USAGE_LOG_RETENTION_DAYS = "30";
      await emitRow(mod);
      let text = "";
      for (let i = 0; i < 100; i++) {
        text = await readFile(path, "utf8").catch(() => ""); // absent between rename and fold-back
        if (text && !text.includes(old)) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.ok(text && !text.includes(old), "the 400-day-old row is pruned once a value is set");
    } finally {
      delete process.env.CACHE_FIX_USAGE_LOG_RETENTION_DAYS;
    }
  });
});

test("retention: onStreamEvent prunes once per process, without awaiting it", async () => {
  await withLog(async (mod, path) => {
    const now = Date.now();
    const seed = () => writeFile(path, JSON.stringify({ v: 1, ts: isoAgo(now, 40) }) + "\n");
    // Sync read: no I/O callback can run between onStreamEvent returning and this read.
    const state = () => {
      try {
        return readFileSync(path, "utf8").includes(isoAgo(now, 40)) ? "old" : "pruned";
      } catch {
        return "busy"; // set aside, not yet written back
      }
    };
    process.env.CACHE_FIX_USAGE_LOG_RETENTION_DAYS = "30";
    try {
      await seed();
      await emitRow(mod);
      assert.equal(state(), "old", "the prune is still pending when onStreamEvent returns");
      for (let i = 0; i < 100 && state() !== "pruned"; i++) await new Promise((r) => setTimeout(r, 20));
      assert.equal(state(), "pruned", "the first write triggers a prune");
      await seed();
      await emitRow(mod);
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(state(), "old", "a second write inside 24 h does not prune again");
    } finally {
      delete process.env.CACHE_FIX_USAGE_LOG_RETENTION_DAYS;
    }
  });
});
