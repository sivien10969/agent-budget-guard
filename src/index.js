export class BudgetExceededError extends Error {
  constructor(event) {
    super(event.message);
    this.name = "BudgetExceededError";
    this.event = event;
  }
}

// Failure causes where the arguments cannot change the outcome: the upstream
// is down, throttling, or unreachable, so rewording the call is still the
// same failure. Input causes (bad query, invalid args, ...) are the opposite:
// different arguments are a genuinely different attempt.
const INFRASTRUCTURE_CAUSES = new Set([
  "upstream_down", "unavailable", "server_error", "timeout", "timed_out",
  "rate_limited", "network", "connection_error", "overloaded",
]);

const normalizeCause = (cause) =>
  String(cause ?? "unknown").trim().toLowerCase().replace(/[\s-]+/g, "_") || "unknown";

const fingerprint = (value) => {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(fingerprint).join(",")}]`;
  return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${fingerprint(value[k])}`).join(",")}}`;
};

export function backoffDelay(attempt, { baseMs = 250, maxMs = 30_000, jitter = 0.2, random = Math.random } = {}) {
  if (!Number.isInteger(attempt) || attempt < 0) throw new TypeError("attempt must be a non-negative integer");
  const capped = Math.min(maxMs, baseMs * 2 ** attempt);
  const spread = capped * jitter;
  return Math.round(capped - spread + random() * spread * 2);
}


// Pre-flight context budgeting: estimate before the call, not after the
// bill. The default estimator is deliberately conservative and documented
// as an estimate, not a tokenizer: CJK characters count ~1 token each,
// other text ~4 characters per token. Pass `counter` (e.g. a real BPE
// tokenizer) when exact counts matter.
export function estimateTokens(text) {
  if (typeof text !== "string") throw new TypeError("text must be a string");
  let cjk = 0, other = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0);
    if ((code >= 0x4e00 && code <= 0x9fff) || (code >= 0x3040 && code <= 0x30ff) || (code >= 0xac00 && code <= 0xd7af)) cjk += 1;
    else other += 1;
  }
  return cjk + Math.ceil(other / 4);
}

// Plan a context pack against a token ceiling. Items are
// { name, text } or { name, tokens }, with optional priority (higher is
// kept longer) and required (never suggested for dropping). Returns a
// per-item breakdown sorted by size and, when over budget, the cheapest
// drop set: lowest priority first, largest first within a priority, so
// the fewest low-value items are sacrificed to fit.
export function planContextBudget(items, { maxTokens, reserveOutputTokens = 0, counter = estimateTokens } = {}) {
  if (!Array.isArray(items)) throw new TypeError("items must be an array");
  if (!Number.isFinite(maxTokens) || maxTokens < 0) throw new TypeError("maxTokens must be a non-negative finite number");
  if (!Number.isFinite(reserveOutputTokens) || reserveOutputTokens < 0) throw new TypeError("reserveOutputTokens must be a non-negative finite number");
  const priced = items.map((item, index) => {
    const tokens = item.tokens ?? counter(item.text ?? "");
    if (!Number.isFinite(tokens) || tokens < 0) throw new TypeError(`item ${item.name ?? index} has invalid tokens`);
    return { name: item.name ?? `item-${index}`, tokens, priority: item.priority ?? 0, required: Boolean(item.required) };
  });
  const totalTokens = priced.reduce((sum, i) => sum + i.tokens, 0);
  const availableTokens = Math.max(0, maxTokens - reserveOutputTokens);
  const overBy = Math.max(0, totalTokens - availableTokens);
  const breakdown = [...priced]
    .sort((a, b) => b.tokens - a.tokens)
    .map((i) => ({ ...i, share: totalTokens ? +(i.tokens / totalTokens).toFixed(4) : 0 }));
  const dropCandidates = [];
  if (overBy > 0) {
    let freed = 0;
    const droppable = priced.filter((i) => !i.required)
      .sort((a, b) => a.priority - b.priority || b.tokens - a.tokens);
    for (const item of droppable) {
      if (freed >= overBy) break;
      dropCandidates.push(item.name);
      freed += item.tokens;
    }
    var fitsAfterDrops = freed >= overBy;
    var keptTokens = totalTokens - freed;
  }
  return {
    ok: overBy === 0,
    totalTokens,
    maxTokens,
    reserveOutputTokens,
    availableTokens,
    remainingTokens: Math.max(0, availableTokens - totalTokens),
    overBy,
    items: breakdown,
    dropCandidates,
    fitsAfterDrops: overBy === 0 ? true : fitsAfterDrops,
    keptTokens: overBy === 0 ? totalTokens : keptTokens,
  };
}

export function createBudgetGuard(options = {}) {
  const limits = {
    maxTokens: options.maxTokens ?? Infinity,
    maxCostUsd: options.maxCostUsd ?? Infinity,
    maxDurationMs: options.maxDurationMs ?? Infinity,
    maxToolCalls: options.maxToolCalls ?? Infinity,
    maxRepeatedToolCalls: options.maxRepeatedToolCalls ?? 3,
    // Trips on the Nth identical failure (default: stop at the 2nd).
    maxRepeatedFailures: options.maxRepeatedFailures ?? 2,
    // Per-tool backstop across all causes, so cycling causes cannot reset
    // the count forever.
    maxToolFailures: options.maxToolFailures ?? 5,
  };
  const now = options.now ?? Date.now;
  const startedAt = now();
  const state = { tokens: 0, costUsd: 0, toolCalls: 0, repeatedToolCalls: 0, toolFailures: 0 };
  const seen = new Map();
  const failureCounts = new Map();
  const toolFailureTotals = new Map();
  const events = [];

  const snapshot = () => ({ ...state, elapsedMs: now() - startedAt, limits: { ...limits } });
  const record = (type, message, details = {}) => {
    const event = { type, message, at: new Date(now()).toISOString(), ...details, usage: snapshot() };
    events.push(event);
    options.onEvent?.(event);
    return event;
  };
  const fail = (type, message, details) => {
    throw new BudgetExceededError(record(type, message, details));
  };
  const checkTime = () => {
    if (now() - startedAt > limits.maxDurationMs) fail("duration_limit", "Agent time budget exceeded");
  };

  return {
    recordUsage({ inputTokens = 0, outputTokens = 0, tokens, costUsd = 0 } = {}) {
      checkTime();
      state.tokens += tokens ?? inputTokens + outputTokens;
      state.costUsd += costUsd;
      if (state.tokens > limits.maxTokens) fail("token_limit", "Agent token budget exceeded");
      if (state.costUsd > limits.maxCostUsd) fail("cost_limit", "Agent cost budget exceeded");
      return record("usage", "Usage recorded", { tokens: state.tokens, costUsd: state.costUsd });
    },
    recordToolCall(name, args = {}) {
      checkTime();
      state.toolCalls += 1;
      const key = `${name}:${fingerprint(args)}`;
      const count = (seen.get(key) ?? 0) + 1;
      seen.set(key, count);
      if (count > 1) state.repeatedToolCalls += 1;
      if (state.toolCalls > limits.maxToolCalls) fail("tool_call_limit", "Agent tool-call budget exceeded", { tool: name });
      if (count > limits.maxRepeatedToolCalls) {
        fail("repeated_tool_call", `Repeated tool call detected for ${name}`, { tool: name, count });
      }
      return record("tool_call", "Tool call recorded", { tool: name, count });
    },
    recordToolFailure(name, args = {}, cause = "unknown") {
      checkTime();
      const normalized = normalizeCause(cause);
      const infrastructure = INFRASTRUCTURE_CAUSES.has(normalized);
      // Cause-dependent fingerprint: infrastructure failures ignore args
      // (rewording cannot bypass), input failures include them.
      const key = infrastructure
        ? `${name}:fail:${normalized}`
        : `${name}:fail:${normalized}:${fingerprint(args)}`;
      const count = (failureCounts.get(key) ?? 0) + 1;
      failureCounts.set(key, count);
      const toolTotal = (toolFailureTotals.get(name) ?? 0) + 1;
      toolFailureTotals.set(name, toolTotal);
      state.toolFailures += 1;
      if (count >= limits.maxRepeatedFailures) {
        fail("repeated_tool_failure", `Repeated ${normalized} failure for ${name}; stopping instead of retrying`, { tool: name, cause: normalized, count });
      }
      if (toolTotal >= limits.maxToolFailures) {
        fail("tool_failure_limit", `Tool ${name} failed ${toolTotal} times across causes; stopping`, { tool: name, cause: normalized, count: toolTotal });
      }
      return record("tool_failure", "Tool failure recorded", { tool: name, cause: normalized, count });
    },
    recordToolSuccess(name) {
      // A success clears the tool's failure history: earlier failures are
      // no longer evidence the next attempt is a doomed retry.
      for (const key of failureCounts.keys()) {
        if (key.startsWith(`${name}:fail:`)) failureCounts.delete(key);
      }
      toolFailureTotals.delete(name);
      return record("tool_success", "Tool success recorded", { tool: name });
    },
    // Pre-flight: price a context pack against the remaining token
    // budget (or an explicit ceiling) before sending it. Throws
    // BudgetExceededError with the full plan attached when over.
    checkContext(items, { maxTokens, reserveOutputTokens = 0, counter, throwOnExceed = true } = {}) {
      checkTime();
      const ceiling = maxTokens ?? (Number.isFinite(limits.maxTokens) ? limits.maxTokens - state.tokens : undefined);
      if (ceiling === undefined) throw new TypeError("checkContext needs maxTokens or a guard maxTokens limit");
      const plan = planContextBudget(items, { maxTokens: ceiling, reserveOutputTokens, counter });
      if (!plan.ok && throwOnExceed) {
        fail("context_budget", `Context pack is ${plan.overBy} tokens over budget; drop candidates: ${plan.dropCandidates.join(", ") || "none (required items alone exceed it)"}`, { plan });
      }
      record("context_check", plan.ok ? "Context pack fits budget" : "Context pack over budget", { plan });
      return plan;
    },
    check: checkTime,
    backoff: (attempt, overrides) => backoffDelay(attempt, { ...options.backoff, ...overrides }),
    snapshot,
    audit: () => ({ startedAt: new Date(startedAt).toISOString(), usage: snapshot(), events: [...events] }),
  };
}

export function wrapAgentFunction(fn, guard, extractUsage) {
  if (typeof fn !== "function") throw new TypeError("fn must be a function");
  return async (...args) => {
    guard.check();
    const result = await fn(...args);
    const usage = extractUsage?.(result, args);
    if (usage) guard.recordUsage(usage);
    guard.check();
    return result;
  };
}
