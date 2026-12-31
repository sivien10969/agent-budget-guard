export class ApprovalError extends Error {
  constructor(event) {
    super(event.message);
    this.name = "ApprovalError";
    this.event = event;
  }
}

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

const approvalView = (a) => ({
  id: a.id, action: a.action, amountUsd: a.amountUsd, payee: a.payee,
  maxUses: a.maxUses, uses: a.uses, redeemedUsd: a.redeemedUsd,
  remainingUsd: a.amountUsd === null ? null : +(a.amountUsd - a.redeemedUsd).toFixed(10),
  grantedAt: a.grantedAt, expiresAt: a.expiresAt,
});

const reservationView = (r) => ({
  id: r.id, label: r.label, tokens: r.tokens, costUsd: r.costUsd,
  status: r.status, createdAt: r.createdAt, expiresAt: r.expiresAt,
});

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
    // No-new-state fuse (opt-in): stop when steps stop reaching states
    // the run has not seen before, however the agent rewords them.
    maxStepsWithoutProgress: options.maxStepsWithoutProgress ?? Infinity,
    maxTokensWithoutProgress: options.maxTokensWithoutProgress ?? Infinity,
    maxCostWithoutProgressUsd: options.maxCostWithoutProgressUsd ?? Infinity,
  };
  const now = options.now ?? Date.now;
  const startedAt = now();
  const state = { tokens: 0, costUsd: 0, toolCalls: 0, repeatedToolCalls: 0, toolFailures: 0 };
  const seen = new Map();
  const failureCounts = new Map();
  const toolFailureTotals = new Map();
  const seenStates = new Set();
  const progress = { steps: 0, distinctStates: 0, stepsWithoutProgress: 0, tokensWithoutProgress: 0, costWithoutProgressUsd: 0, stepTokens: 0, stepCostUsd: 0, lastProgressStep: 0 };
  const events = [];
  const approvals = new Map();
  let approvalSeq = 0;
  const reservations = new Map();
  const reservationKeys = new Map();
  let reservationSeq = 0;

  const heldTotals = () => {
    let tokens = 0, costUsd = 0;
    for (const r of reservations.values()) {
      if (r.status !== "held") continue;
      tokens += r.tokens;
      costUsd = +(costUsd + r.costUsd).toFixed(10);
    }
    return { tokens, costUsd };
  };
  const availableBudget = () => {
    const held = heldTotals();
    return {
      heldTokens: held.tokens,
      heldCostUsd: held.costUsd,
      availableTokens: limits.maxTokens === Infinity ? Infinity : limits.maxTokens - state.tokens - held.tokens,
      availableCostUsd: limits.maxCostUsd === Infinity ? Infinity : +(limits.maxCostUsd - state.costUsd - held.costUsd).toFixed(10),
    };
  };

  const snapshot = () => ({ ...state, ...availableBudget(), elapsedMs: now() - startedAt, limits: { ...limits } });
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
    // Progress accounting: a step counts as progress only when it reaches
    // a state this run has not seen before (state is any JSON-able value:
    // a file hash, a test-result summary, a checklist snapshot). Reaching
    // an old state again — including A-B-A-B oscillation — is spend
    // without progress. The report names what share of step spend came
    // after the last new state, so a fuse trip preserves the partial
    // picture instead of just an error.
    progressReport() {
      return {
        ...progress,
        tokensAfterLastProgressShare: progress.stepTokens ? +(progress.tokensWithoutProgress / progress.stepTokens).toFixed(4) : 0,
        costAfterLastProgressShare: progress.stepCostUsd ? +(progress.costWithoutProgressUsd / progress.stepCostUsd).toFixed(4) : 0,
      };
    },
    recordStep({ state: stepState, tokens = 0, costUsd = 0 } = {}) {
      checkTime();
      if (stepState === undefined) throw new TypeError("recordStep needs a state (any JSON-able value)");
      if (!Number.isFinite(tokens) || tokens < 0) throw new TypeError("tokens must be a non-negative finite number");
      if (!Number.isFinite(costUsd) || costUsd < 0) throw new TypeError("costUsd must be a non-negative finite number");
      progress.steps += 1;
      progress.stepTokens += tokens;
      progress.stepCostUsd += costUsd;
      const key = fingerprint(stepState);
      const isNew = !seenStates.has(key);
      if (isNew) {
        seenStates.add(key);
        progress.distinctStates += 1;
        progress.stepsWithoutProgress = 0;
        progress.tokensWithoutProgress = 0;
        progress.costWithoutProgressUsd = 0;
        progress.lastProgressStep = progress.steps;
      } else {
        progress.stepsWithoutProgress += 1;
        progress.tokensWithoutProgress += tokens;
        progress.costWithoutProgressUsd += costUsd;
      }
      const report = this.progressReport();
      if (!isNew && progress.stepsWithoutProgress >= limits.maxStepsWithoutProgress) {
        fail("no_progress", `${progress.stepsWithoutProgress} steps without reaching a new state; stopping instead of spending on`, { progress: report });
      }
      if (!isNew && progress.tokensWithoutProgress > limits.maxTokensWithoutProgress) {
        fail("no_progress_token_budget", `${progress.tokensWithoutProgress} tokens spent since the last new state; stopping`, { progress: report });
      }
      if (!isNew && progress.costWithoutProgressUsd > limits.maxCostWithoutProgressUsd) {
        fail("no_progress_cost_budget", `$${progress.costWithoutProgressUsd} spent since the last new state; stopping`, { progress: report });
      }
      return record("step", isNew ? "Step reached a new state" : "Step reached no new state", { progress: report });
    },
    // Start a new phase: previously seen states count as progress again.
    resetProgress() {
      seenStates.clear();
      progress.distinctStates = 0;
      progress.stepsWithoutProgress = 0;
      progress.tokensWithoutProgress = 0;
      progress.costWithoutProgressUsd = 0;
      progress.lastProgressStep = progress.steps;
      return record("progress_reset", "Progress tracking reset for a new phase", { progress: this.progressReport() });
    },
    // Pre-flight: price a context pack against the remaining token
    // budget (or an explicit ceiling) before sending it. Throws
    // BudgetExceededError with the full plan attached when over.
    checkContext(items, { maxTokens, reserveOutputTokens = 0, counter, throwOnExceed = true } = {}) {
      checkTime();
      const ceiling = maxTokens ?? (Number.isFinite(limits.maxTokens) ? limits.maxTokens - state.tokens - heldTotals().tokens : undefined);
      if (ceiling === undefined) throw new TypeError("checkContext needs maxTokens or a guard maxTokens limit");
      const plan = planContextBudget(items, { maxTokens: ceiling, reserveOutputTokens, counter });
      if (!plan.ok && throwOnExceed) {
        fail("context_budget", `Context pack is ${plan.overBy} tokens over budget; drop candidates: ${plan.dropCandidates.join(", ") || "none (required items alone exceed it)"}`, { plan });
      }
      record("context_check", plan.ok ? "Context pack fits budget" : "Context pack over budget", { plan });
      return plan;
    },
    // Approval binding: a human "yes" is not a boolean. An approval is
    // bound to one action, an amount ceiling, an optional payee, an
    // expiry, and a use count (default 1). Redeeming checks every bound
    // field; the cumulative redeemed amount can never exceed the
    // ceiling, so a $120 approval covers $119.99 once — and a retry
    // with a new idempotency key is a second refund, not a replay.
    // A retry with the SAME idempotency key returns the original
    // receipt without redeeming again (safe network retry).
    grantApproval({ action, amountUsd, payee, ttlMs, expiresAt, maxUses = 1 } = {}) {
      if (!action || typeof action !== "string") throw new TypeError("grantApproval needs an action string");
      if (amountUsd !== undefined && (!Number.isFinite(amountUsd) || amountUsd < 0)) throw new TypeError("amountUsd must be a non-negative finite number");
      if (!Number.isInteger(maxUses) || maxUses < 1) throw new TypeError("maxUses must be a positive integer");
      const grantedAt = now();
      const expiry = expiresAt !== undefined ? new Date(expiresAt).getTime()
        : ttlMs !== undefined ? grantedAt + ttlMs : Infinity;
      if (Number.isNaN(expiry)) throw new TypeError("expiresAt must be a valid date");
      approvalSeq += 1;
      const approval = {
        id: `approval-${approvalSeq}`,
        action, amountUsd: amountUsd ?? null, payee: payee ?? null,
        maxUses, uses: 0, redeemedUsd: 0,
        grantedAt: new Date(grantedAt).toISOString(),
        expiresAt: expiry === Infinity ? null : new Date(expiry).toISOString(),
        receipts: new Map(),
      };
      approvals.set(approval.id, approval);
      record("approval_granted", `Approval granted for ${action}`, { approval: approvalView(approval) });
      return approvalView(approval);
    },
    redeemApproval(id, { action, amountUsd = 0, payee, idempotencyKey } = {}) {
      const approval = approvals.get(id);
      const deny = (type, message) => { throw new ApprovalError(record(type, message, { approvalId: id })); };
      if (!approval) deny("approval_unknown", `Unknown approval ${id}`);
      if (idempotencyKey && approval.receipts.has(idempotencyKey)) {
        return { ...approval.receipts.get(idempotencyKey), idempotentReplay: true };
      }
      if (approval.expiresAt && now() > new Date(approval.expiresAt).getTime())
        deny("approval_expired", `Approval ${id} expired at ${approval.expiresAt}`);
      if (action !== approval.action)
        deny("approval_action_mismatch", `Approval ${id} is for ${approval.action}, not ${action}`);
      if (approval.payee !== null && payee !== approval.payee)
        deny("approval_payee_mismatch", `Approval ${id} is bound to payee ${approval.payee}, not ${payee}`);
      if (!Number.isFinite(amountUsd) || amountUsd < 0) throw new TypeError("amountUsd must be a non-negative finite number");
      if (approval.uses >= approval.maxUses)
        deny("approval_exhausted", `Approval ${id} already used ${approval.uses}/${approval.maxUses} times; a new attempt needs a new approval`);
      if (approval.amountUsd !== null && approval.redeemedUsd + amountUsd > approval.amountUsd)
        deny("approval_amount_exceeded", `Approval ${id} ceiling $${approval.amountUsd}: $${approval.redeemedUsd} already redeemed, $${amountUsd} would exceed it`);
      approval.uses += 1;
      approval.redeemedUsd = +(approval.redeemedUsd + amountUsd).toFixed(10);
      const receipt = {
        approvalId: id, action, amountUsd, payee: payee ?? null,
        uses: approval.uses, maxUses: approval.maxUses,
        redeemedUsd: approval.redeemedUsd,
        remainingUsd: approval.amountUsd === null ? null : +(approval.amountUsd - approval.redeemedUsd).toFixed(10),
        idempotentReplay: false,
        redeemedAt: new Date(now()).toISOString(),
      };
      if (idempotencyKey) approval.receipts.set(idempotencyKey, receipt);
      record("approval_redeemed", `Approval ${id} redeemed for ${action}`, { receipt });
      return receipt;
    },
    approvalReport() {
      return [...approvals.values()].map(approvalView);
    },
    // Shared-budget reservations: check-then-spend is a race. Six agents
    // that each read "enough left" and then spend will overspend a pool
    // none of them individually exceeded. reserve() checks AND holds in
    // one synchronous step — no await in between, so no other worker in
    // this process can slip through the gap — and the hold counts
    // against availability immediately. commitReservation() settles the
    // actual spend and frees the difference; releaseReservation() frees
    // the whole hold. Holds carry a TTL (a lease): an expired hold frees
    // its budget instead of blocking the pool forever, and committing an
    // expired hold is denied — re-reserve first. Scope, honestly: this
    // is atomic within one process sharing one guard. Workers in
    // separate processes need the same reserve/commit protocol against
    // a shared store; a per-process guard cannot see their holds.
    reserve({ tokens = 0, costUsd = 0, ttlMs, label, idempotencyKey } = {}) {
      checkTime();
      if (!Number.isFinite(tokens) || tokens < 0) throw new TypeError("tokens must be a non-negative finite number");
      if (!Number.isFinite(costUsd) || costUsd < 0) throw new TypeError("costUsd must be a non-negative finite number");
      if (tokens === 0 && costUsd === 0) throw new TypeError("reserve needs tokens and/or costUsd above zero");
      if (ttlMs !== undefined && (!Number.isFinite(ttlMs) || ttlMs <= 0)) throw new TypeError("ttlMs must be a positive finite number");
      this.sweepReservations();
      if (idempotencyKey && reservationKeys.has(idempotencyKey)) {
        const existing = reservations.get(reservationKeys.get(idempotencyKey));
        if (existing && (existing.status === "held" || existing.status === "committed")) {
          return { ...reservationView(existing), idempotentReplay: true };
        }
      }
      const available = availableBudget();
      if (tokens > available.availableTokens || costUsd > available.availableCostUsd) {
        fail("reservation_exceeded",
          `Reservation denied: asked ${tokens} tokens / $${costUsd}, available ${available.availableTokens === Infinity ? "unbounded" : available.availableTokens} tokens / $${available.availableCostUsd === Infinity ? "unbounded" : available.availableCostUsd} (committed ${state.tokens} tokens / $${state.costUsd}, held ${available.heldTokens} tokens / $${available.heldCostUsd})`,
          { requested: { tokens, costUsd }, ...available });
      }
      reservationSeq += 1;
      const reservation = {
        id: `reservation-${reservationSeq}`,
        label: label ?? null, tokens, costUsd,
        status: "held",
        createdAt: new Date(now()).toISOString(),
        expiresAt: ttlMs === undefined ? null : new Date(now() + ttlMs).toISOString(),
        receipt: null,
      };
      reservations.set(reservation.id, reservation);
      if (idempotencyKey) reservationKeys.set(idempotencyKey, reservation.id);
      record("reservation_held", `Reserved ${tokens} tokens / $${costUsd}`, { reservation: reservationView(reservation) });
      return { ...reservationView(reservation), idempotentReplay: false };
    },
    commitReservation(id, { tokens, costUsd } = {}) {
      checkTime();
      this.sweepReservations();
      const reservation = reservations.get(id);
      if (!reservation) fail("reservation_unknown", `Unknown reservation ${id}`, { reservationId: id });
      if (reservation.status === "committed") return { ...reservation.receipt, idempotentReplay: true };
      if (reservation.status === "released") fail("reservation_commit_released", `Reservation ${id} was released; reserve again before spending`, { reservationId: id });
      if (reservation.status === "expired") fail("reservation_commit_expired", `Reservation ${id} expired at ${reservation.expiresAt}; reserve again before spending`, { reservationId: id });
      const actualTokens = tokens ?? reservation.tokens;
      const actualCostUsd = costUsd ?? reservation.costUsd;
      if (!Number.isFinite(actualTokens) || actualTokens < 0) throw new TypeError("tokens must be a non-negative finite number");
      if (!Number.isFinite(actualCostUsd) || actualCostUsd < 0) throw new TypeError("costUsd must be a non-negative finite number");
      // Settling above the hold is allowed only out of genuinely free
      // budget (available plus this hold itself); otherwise the hold
      // stays in place so the caller can commit within it or release.
      const available = availableBudget();
      if (actualTokens > available.availableTokens + reservation.tokens
        || actualCostUsd > +(available.availableCostUsd + reservation.costUsd).toFixed(10)) {
        fail("reservation_commit_exceeded",
          `Commit of ${actualTokens} tokens / $${actualCostUsd} exceeds reservation ${id} (${reservation.tokens} tokens / $${reservation.costUsd}) plus free budget; hold kept`,
          { reservationId: id, requested: { tokens: actualTokens, costUsd: actualCostUsd }, ...available });
      }
      reservation.status = "committed";
      state.tokens += actualTokens;
      state.costUsd = +(state.costUsd + actualCostUsd).toFixed(10);
      reservation.receipt = {
        reservationId: id, label: reservation.label, status: "committed",
        reservedTokens: reservation.tokens, reservedCostUsd: reservation.costUsd,
        committedTokens: actualTokens, committedCostUsd: actualCostUsd,
        freedTokens: reservation.tokens - actualTokens,
        freedCostUsd: +(reservation.costUsd - actualCostUsd).toFixed(10),
        idempotentReplay: false,
        committedAt: new Date(now()).toISOString(),
      };
      record("reservation_committed", `Reservation ${id} settled at ${actualTokens} tokens / $${actualCostUsd}`, { receipt: reservation.receipt });
      return reservation.receipt;
    },
    releaseReservation(id) {
      this.sweepReservations();
      const reservation = reservations.get(id);
      if (!reservation) fail("reservation_unknown", `Unknown reservation ${id}`, { reservationId: id });
      if (reservation.status === "committed") fail("reservation_release_committed", `Reservation ${id} already committed; settled spend cannot be released`, { reservationId: id });
      if (reservation.status === "released" || reservation.status === "expired") {
        return { ...reservationView(reservation), idempotentReplay: true };
      }
      reservation.status = "released";
      record("reservation_released", `Reservation ${id} released (${reservation.tokens} tokens / $${reservation.costUsd} freed)`, { reservation: reservationView(reservation) });
      return { ...reservationView(reservation), idempotentReplay: false };
    },
    // Expire stale holds so a crashed worker cannot block the pool.
    // Called automatically by reserve/commit/release; exposed for
    // periodic sweeping. Returns the reservations that just expired.
    sweepReservations() {
      const expired = [];
      for (const reservation of reservations.values()) {
        if (reservation.status === "held" && reservation.expiresAt && now() > new Date(reservation.expiresAt).getTime()) {
          reservation.status = "expired";
          expired.push(reservationView(reservation));
          record("reservation_expired", `Reservation ${reservation.id} expired; ${reservation.tokens} tokens / $${reservation.costUsd} freed`, { reservation: reservationView(reservation) });
        }
      }
      return expired;
    },
    reservationReport() {
      this.sweepReservations();
      const available = availableBudget();
      return {
        committedTokens: state.tokens,
        committedCostUsd: state.costUsd,
        heldTokens: available.heldTokens,
        heldCostUsd: available.heldCostUsd,
        availableTokens: available.availableTokens === Infinity ? null : available.availableTokens,
        availableCostUsd: available.availableCostUsd === Infinity ? null : available.availableCostUsd,
        reservations: [...reservations.values()].map(reservationView),
      };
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
