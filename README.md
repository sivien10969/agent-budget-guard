# Agent Budget Guard

Budget, loop, and audit guardrails for AI agents and LLM tool calls.

Agent Budget Guard is a zero-dependency Node.js 20 library and CLI that stops runaway agents before they burn tokens, money, time, or tool calls. It detects repeated tool calls, emits structured audit events, and provides exponential-backoff recommendations for retries.

## Install

Published on npm as `@sivien10969/agent-budget-guard` (Node.js 20+, zero runtime dependencies):

```bash
npm install @sivien10969/agent-budget-guard
```

Or install from source:

```bash
git clone https://github.com/sivien10969/agent-budget-guard.git
cd agent-budget-guard
npm test
```

## Quickstart

```js
import { createBudgetGuard, wrapAgentFunction } from "@sivien10969/agent-budget-guard";

const guard = createBudgetGuard({
  maxTokens: 100_000,
  maxCostUsd: 2,
  maxDurationMs: 120_000,
  maxToolCalls: 50,
  maxRepeatedToolCalls: 3,
});

guard.recordToolCall("search", { query: "typed outputs" });

const callModel = wrapAgentFunction(
  async (prompt) => callYourProvider(prompt),
  guard,
  (result) => ({
    inputTokens: result.usage.input_tokens,
    outputTokens: result.usage.output_tokens,
    costUsd: result.costUsd,
  }),
);

await callModel("Summarize this document");
console.log(guard.audit());
```

When a limit is exceeded, the guard throws `BudgetExceededError` with a structured `event` containing the limit type, timestamp, and usage snapshot.

## Features

- Token, USD cost, elapsed-time, and tool-call limits
- Repeated tool-call detection with argument-order-independent fingerprints
- Cause-dependent failure fingerprints: infrastructure failures (`upstream_down`, `timeout`, `rate_limited`, ...) ignore arguments so rewording cannot bypass the stop, input failures (`bad_query`, ...) include them so a fixed call is a new attempt; a per-tool failure cap backstops cause cycling
- `wrapAgentFunction` for provider-agnostic model calls
- JSON audit trail for every usage and tool-call event
- Capped exponential backoff with jitter
- CLI scenario runner for CI and policy checks
- Zero runtime dependencies
- Pre-flight context budgeting: price a context pack before sending it, with an output-token reserve and a cheapest-drop plan when over

## Stopping doomed retries

```js
guard.recordToolFailure("search", { q: "typed outputs" }, "upstream_down");
// Rewording the query does not reset the count: same tool, same cause.
// The 2nd identical failure throws instead of burning another round.
guard.recordToolFailure("search", { q: "please find typed outputs" }, "upstream_down");
```

`maxRepeatedFailures` (default `2`) sets when an identical failure trips;
`maxToolFailures` (default `5`) caps total failures per tool across causes.
`recordToolSuccess(name)` clears a tool's failure history.

## Pre-flight context budgeting

Recording usage after the call tells you what you spent. `checkContext`
prices the *next* pack against what is left, before you send it:

```js
const plan = guard.checkContext(
  [
    { name: "system", text: systemPrompt, required: true },
    { name: "repo-dump", tokens: 2_800, priority: 0 },
    { name: "issue-thread", tokens: 900, priority: 5 },
  ],
  { reserveOutputTokens: 1_000 },
);
// Over budget? Throws BudgetExceededError with plan.dropCandidates:
// the lowest-priority, largest items to drop first. `required` items
// are never suggested. Pass throwOnExceed: false to inspect instead.
```

`estimateTokens(text)` is a conservative estimate (~4 chars/token, CJK
~1 token/char), not a tokenizer — inject `counter` with a real BPE
tokenizer when exact counts matter. `planContextBudget(items, opts)` is
the pure function underneath, usable without a guard. CLI scenarios
accept a `context: { items, reserveOutputTokens }` block, checked before
any usage or tool calls. See `examples/context-budget.js`.


## CLI

```bash
npx @sivien10969/agent-budget-guard examples/scenario.json
```

The CLI exits `0` when the scenario stays within budget and `1` when a guardrail trips.

## Development

```bash
npm test
npm run example
npm run cli:example
```

## License

Apache-2.0
