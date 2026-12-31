import assert from "node:assert/strict";
import test from "node:test";
import { backoffDelay, BudgetExceededError, createBudgetGuard, estimateTokens, planContextBudget, wrapAgentFunction } from "../src/index.js";

test("tracks tokens and cost", () => {
  const guard = createBudgetGuard({ maxTokens: 100, maxCostUsd: 1 });
  guard.recordUsage({ inputTokens: 10, outputTokens: 20, costUsd: 0.2 });
  assert.equal(guard.snapshot().tokens, 30);
  assert.equal(guard.snapshot().costUsd, 0.2);
});

test("throws structured budget errors", () => {
  const guard = createBudgetGuard({ maxTokens: 10 });
  assert.throws(() => guard.recordUsage({ tokens: 11 }), BudgetExceededError);
  assert.equal(guard.audit().events.at(-1).type, "token_limit");
});

test("detects repeated tool calls regardless of argument key order", () => {
  const guard = createBudgetGuard({ maxRepeatedToolCalls: 2 });
  guard.recordToolCall("search", { q: "x", page: 1 });
  guard.recordToolCall("search", { page: 1, q: "x" });
  assert.throws(() => guard.recordToolCall("search", { q: "x", page: 1 }), /Repeated tool call/);
});

test("enforces duration with injected clock", () => {
  let time = 1000;
  const guard = createBudgetGuard({ maxDurationMs: 100, now: () => time });
  time = 1200;
  assert.throws(() => guard.check(), /time budget/);
});

test("wrap records model usage", async () => {
  const guard = createBudgetGuard({ maxTokens: 100 });
  const wrapped = wrapAgentFunction(async () => ({ usage: { tokens: 42 } }), guard, (r) => r.usage);
  await wrapped();
  assert.equal(guard.snapshot().tokens, 42);
});

test("backoff is capped and deterministic with injected random", () => {
  assert.equal(backoffDelay(10, { baseMs: 100, maxMs: 1000, jitter: 0, random: () => 0.5 }), 1000);
});

test("infrastructure failure fingerprint ignores args: rewording cannot bypass", () => {
  const guard = createBudgetGuard();
  guard.recordToolFailure("search", { q: "typed outputs" }, "upstream_down");
  assert.throws(
    () => guard.recordToolFailure("search", { q: "please find typed outputs" }, "upstream_down"),
    /Repeated upstream_down failure/,
  );
  assert.equal(guard.audit().events.at(-1).type, "repeated_tool_failure");
});

test("input failure fingerprint includes args: a fixed query is a new attempt", () => {
  const guard = createBudgetGuard();
  guard.recordToolFailure("search", { q: "" }, "bad_query");
  guard.recordToolFailure("search", { q: "typed outputs" }, "bad_query");
  assert.throws(
    () => guard.recordToolFailure("search", { q: "" }, "bad_query"),
    /Repeated bad_query failure/,
  );
});

test("per-tool failure cap backstops cause cycling", () => {
  const guard = createBudgetGuard({ maxRepeatedFailures: 10, maxToolFailures: 3 });
  guard.recordToolFailure("search", { q: "a" }, "bad_query");
  guard.recordToolFailure("search", { q: "b" }, "timeout");
  assert.throws(
    () => guard.recordToolFailure("search", { q: "c" }, "bad_query"),
    /failed 3 times across causes/,
  );
});

test("success clears a tool's failure history", () => {
  const guard = createBudgetGuard();
  guard.recordToolFailure("search", { q: "x" }, "upstream_down");
  guard.recordToolSuccess("search");
  guard.recordToolFailure("search", { q: "y" }, "upstream_down");
  assert.equal(guard.snapshot().toolFailures, 2);
});

test("estimateTokens is conservative for CJK and ~4 chars/token otherwise", () => {
  assert.equal(estimateTokens(""), 0);
  assert.equal(estimateTokens("abcdefgh"), 2);
  assert.equal(estimateTokens("你好世界"), 4);
  assert.throws(() => estimateTokens(42), TypeError);
});

test("planContextBudget reserves output tokens and breaks down by item", () => {
  const plan = planContextBudget(
    [{ name: "system", tokens: 100, required: true }, { name: "docs", tokens: 300 }],
    { maxTokens: 1000, reserveOutputTokens: 200 },
  );
  assert.equal(plan.ok, true);
  assert.equal(plan.availableTokens, 800);
  assert.equal(plan.remainingTokens, 400);
  assert.equal(plan.items[0].name, "docs");
  assert.equal(plan.items[0].share, 0.75);
});

test("over-budget plan drops lowest priority, largest first, never required", () => {
  const plan = planContextBudget(
    [
      { name: "system", tokens: 500, required: true },
      { name: "keep", tokens: 300, priority: 10 },
      { name: "logs", tokens: 400, priority: 0 },
      { name: "notes", tokens: 200, priority: 0 },
    ],
    { maxTokens: 1000 },
  );
  assert.equal(plan.ok, false);
  assert.equal(plan.overBy, 400);
  assert.deepEqual(plan.dropCandidates, ["logs"]);
  assert.equal(plan.fitsAfterDrops, true);
  assert.equal(plan.keptTokens, 1000);
});

test("required items alone over budget cannot fit by dropping", () => {
  const plan = planContextBudget([{ name: "system", tokens: 2000, required: true }], { maxTokens: 1000 });
  assert.equal(plan.fitsAfterDrops, false);
  assert.deepEqual(plan.dropCandidates, []);
});

test("checkContext prices against remaining guard budget and throws with plan", () => {
  const guard = createBudgetGuard({ maxTokens: 1000 });
  guard.recordUsage({ tokens: 600 });
  const plan = guard.checkContext([{ name: "prompt", tokens: 300 }], { reserveOutputTokens: 50 });
  assert.equal(plan.ok, true);
  assert.throws(
    () => guard.checkContext([{ name: "prompt", tokens: 500 }]),
    (e) => e instanceof BudgetExceededError && e.event.type === "context_budget" && e.event.plan.overBy === 100,
  );
  assert.equal(guard.checkContext([{ name: "x", tokens: 9999 }], { throwOnExceed: false }).ok, false);
});

test("recordStep: only a never-seen state counts as progress (A-B-A oscillates)", () => {
  const guard = createBudgetGuard({ maxStepsWithoutProgress: 3 });
  guard.recordStep({ state: "a", tokens: 100 });
  guard.recordStep({ state: "b", tokens: 100 });
  guard.recordStep({ state: "a", tokens: 100 });
  guard.recordStep({ state: "b", tokens: 100 });
  assert.throws(
    () => guard.recordStep({ state: "a", tokens: 100 }),
    (e) => e instanceof BudgetExceededError && e.event.type === "no_progress" && e.event.progress.distinctStates === 2,
  );
});

test("progressReport names the share spent after the last new state", () => {
  const guard = createBudgetGuard();
  guard.recordStep({ state: { tests: 3 }, tokens: 2000, costUsd: 0.02 });
  guard.recordStep({ state: { tests: 3 }, tokens: 6000, costUsd: 0.06 });
  const report = guard.progressReport();
  assert.equal(report.tokensWithoutProgress, 6000);
  assert.equal(report.tokensAfterLastProgressShare, 0.75);
  assert.equal(report.costAfterLastProgressShare, 0.75);
  assert.equal(report.lastProgressStep, 1);
});

test("token/cost no-progress budgets trip independently of step count", () => {
  const byTokens = createBudgetGuard({ maxTokensWithoutProgress: 5000 });
  byTokens.recordStep({ state: "x", tokens: 100 });
  assert.throws(() => byTokens.recordStep({ state: "x", tokens: 6000 }), /tokens spent since the last new state/);
  const byCost = createBudgetGuard({ maxCostWithoutProgressUsd: 0.5 });
  byCost.recordStep({ state: "x", costUsd: 0.1 });
  assert.throws(() => byCost.recordStep({ state: "x", costUsd: 0.6 }), /spent since the last new state/);
});

test("a new state resets the fuse; resetProgress starts a new phase", () => {
  const guard = createBudgetGuard({ maxStepsWithoutProgress: 2 });
  guard.recordStep({ state: "a" });
  guard.recordStep({ state: "a" });
  guard.recordStep({ state: "b" });
  guard.recordStep({ state: "b" });
  guard.resetProgress();
  guard.recordStep({ state: "a" });
  assert.equal(guard.progressReport().stepsWithoutProgress, 0);
  assert.throws(() => guard.recordStep({}), TypeError);
});

import { ApprovalError } from "../src/index.js";

test("approval binding: $120 covers $119.99 once, second refund denied", () => {
  const guard = createBudgetGuard();
  const a = guard.grantApproval({ action: "refund", amountUsd: 120, payee: "cust-1" });
  const receipt = guard.redeemApproval(a.id, { action: "refund", amountUsd: 119.99, payee: "cust-1", idempotencyKey: "r1" });
  assert.equal(receipt.remainingUsd, 0.01);
  assert.throws(
    () => guard.redeemApproval(a.id, { action: "refund", amountUsd: 119.99, payee: "cust-1", idempotencyKey: "r2" }),
    (e) => e instanceof ApprovalError && e.event.type === "approval_exhausted",
  );
});

test("same idempotency key replays the receipt without redeeming twice", () => {
  const guard = createBudgetGuard();
  const a = guard.grantApproval({ action: "refund", amountUsd: 120 });
  guard.redeemApproval(a.id, { action: "refund", amountUsd: 50, idempotencyKey: "k" });
  const replay = guard.redeemApproval(a.id, { action: "refund", amountUsd: 50, idempotencyKey: "k" });
  assert.equal(replay.idempotentReplay, true);
  assert.equal(guard.approvalReport()[0].redeemedUsd, 50);
});

test("cumulative amount cannot exceed the ceiling across uses", () => {
  const guard = createBudgetGuard();
  const a = guard.grantApproval({ action: "spend", amountUsd: 100, maxUses: 5 });
  guard.redeemApproval(a.id, { action: "spend", amountUsd: 60 });
  assert.throws(() => guard.redeemApproval(a.id, { action: "spend", amountUsd: 41 }), /ceiling/);
  assert.equal(guard.redeemApproval(a.id, { action: "spend", amountUsd: 40 }).remainingUsd, 0);
});

test("action and payee mismatches are denied", () => {
  const guard = createBudgetGuard();
  const a = guard.grantApproval({ action: "refund", amountUsd: 10, payee: "cust-1" });
  assert.throws(() => guard.redeemApproval(a.id, { action: "transfer", amountUsd: 10, payee: "cust-1" }), /is for refund/);
  assert.throws(() => guard.redeemApproval(a.id, { action: "refund", amountUsd: 10, payee: "cust-2" }), /bound to payee/);
});

test("expired and unknown approvals are denied (injected clock)", () => {
  let time = 1_000_000;
  const guard = createBudgetGuard({ now: () => time });
  const a = guard.grantApproval({ action: "refund", amountUsd: 10, ttlMs: 60_000 });
  time += 61_000;
  assert.throws(() => guard.redeemApproval(a.id, { action: "refund", amountUsd: 10 }), /expired/);
  assert.throws(() => guard.redeemApproval("approval-99", { action: "refund" }), /Unknown approval/);
});

test("grantApproval validates its bounds", () => {
  const guard = createBudgetGuard();
  assert.throws(() => guard.grantApproval({ amountUsd: 10 }), TypeError);
  assert.throws(() => guard.grantApproval({ action: "x", amountUsd: -1 }), TypeError);
  assert.throws(() => guard.grantApproval({ action: "x", maxUses: 0 }), TypeError);
});

test("six workers sharing one pool cannot all pass check-then-spend", () => {
  const guard = createBudgetGuard({ maxCostUsd: 6 });
  let granted = 0, denied = 0;
  for (let worker = 1; worker <= 6; worker += 1) {
    try { guard.reserve({ costUsd: 2, label: `worker-${worker}` }); granted += 1; }
    catch (error) { assert.ok(error instanceof BudgetExceededError); denied += 1; }
  }
  assert.equal(granted, 3);
  assert.equal(denied, 3);
  const report = guard.reservationReport();
  assert.equal(report.heldCostUsd, 6);
  assert.equal(report.availableCostUsd, 0);
});

test("committing under the hold frees the difference for the next worker", () => {
  const guard = createBudgetGuard({ maxCostUsd: 6 });
  const a = guard.reserve({ costUsd: 2 });
  guard.reserve({ costUsd: 2 });
  guard.reserve({ costUsd: 2 });
  assert.throws(() => guard.reserve({ costUsd: 0.5 }), /Reservation denied/);
  const receipt = guard.commitReservation(a.id, { costUsd: 1.8 });
  assert.equal(receipt.freedCostUsd, 0.2);
  assert.equal(guard.reservationReport().availableCostUsd, 0.2);
  guard.reserve({ costUsd: 0.2 });
  assert.equal(guard.reservationReport().availableCostUsd, 0);
});

test("commit is idempotent; settled spend cannot be released", () => {
  const guard = createBudgetGuard({ maxTokens: 1000 });
  const hold = guard.reserve({ tokens: 400 });
  const receipt = guard.commitReservation(hold.id, { tokens: 350 });
  assert.equal(receipt.freedTokens, 50);
  const replay = guard.commitReservation(hold.id, { tokens: 350 });
  assert.equal(replay.idempotentReplay, true);
  assert.equal(guard.snapshot().tokens, 350);
  assert.throws(() => guard.releaseReservation(hold.id), /already committed/);
});

test("committing above the hold needs genuinely free budget, else the hold stays", () => {
  const guard = createBudgetGuard({ maxCostUsd: 5 });
  const a = guard.reserve({ costUsd: 2 });
  guard.reserve({ costUsd: 3 });
  assert.throws(() => guard.commitReservation(a.id, { costUsd: 2.5 }), /hold kept/);
  assert.equal(guard.reservationReport().reservations[0].status, "held");
  const receipt = guard.commitReservation(a.id, { costUsd: 2 });
  assert.equal(receipt.committedCostUsd, 2);
});

test("release frees the hold and replays; committing a released hold is denied", () => {
  const guard = createBudgetGuard({ maxCostUsd: 2 });
  const hold = guard.reserve({ costUsd: 2 });
  assert.equal(guard.releaseReservation(hold.id).status, "released");
  assert.equal(guard.releaseReservation(hold.id).idempotentReplay, true);
  assert.equal(guard.reservationReport().availableCostUsd, 2);
  assert.throws(() => guard.commitReservation(hold.id), /was released/);
});

test("expired holds free the pool and cannot be committed (injected clock)", () => {
  let time = 1_000_000;
  const guard = createBudgetGuard({ maxCostUsd: 2, now: () => time });
  const hold = guard.reserve({ costUsd: 2, ttlMs: 60_000 });
  time += 61_000;
  assert.throws(() => guard.commitReservation(hold.id), /expired/);
  assert.equal(guard.reservationReport().availableCostUsd, 2);
  guard.reserve({ costUsd: 2 });
  assert.equal(guard.audit().events.filter((e) => e.type === "reservation_expired").length, 1);
});

test("reserve idempotency key replays the same hold instead of double-holding", () => {
  const guard = createBudgetGuard({ maxCostUsd: 3 });
  const first = guard.reserve({ costUsd: 2, idempotencyKey: "job-7" });
  const replay = guard.reserve({ costUsd: 2, idempotencyKey: "job-7" });
  assert.equal(replay.id, first.id);
  assert.equal(replay.idempotentReplay, true);
  assert.equal(guard.reservationReport().heldCostUsd, 2);
});

test("reserve validates input; unknown reservations are denied; held tokens shrink checkContext", () => {
  const guard = createBudgetGuard({ maxTokens: 1000 });
  assert.throws(() => guard.reserve({}), TypeError);
  assert.throws(() => guard.reserve({ tokens: -1 }), TypeError);
  assert.throws(() => guard.commitReservation("reservation-99"), /Unknown reservation/);
  guard.reserve({ tokens: 600 });
  const plan = guard.checkContext([{ name: "pack", tokens: 500 }], { throwOnExceed: false });
  assert.equal(plan.ok, false);
  assert.equal(plan.overBy, 100);
});
