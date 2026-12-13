export class BudgetExceededError extends Error {
  constructor(event) {
    super(event.message);
    this.name = "BudgetExceededError";
    this.event = event;
  }
}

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

export function createBudgetGuard(options = {}) {
  const limits = {
    maxTokens: options.maxTokens ?? Infinity,
    maxCostUsd: options.maxCostUsd ?? Infinity,
    maxDurationMs: options.maxDurationMs ?? Infinity,
    maxToolCalls: options.maxToolCalls ?? Infinity,
    maxRepeatedToolCalls: options.maxRepeatedToolCalls ?? 3,
  };
  const now = options.now ?? Date.now;
  const startedAt = now();
  const state = { tokens: 0, costUsd: 0, toolCalls: 0, repeatedToolCalls: 0 };
  const seen = new Map();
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
