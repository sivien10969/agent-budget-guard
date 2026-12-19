import assert from "node:assert/strict";
import test from "node:test";
import { backoffDelay, BudgetExceededError, createBudgetGuard, wrapAgentFunction } from "../src/index.js";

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
