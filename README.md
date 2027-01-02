# Agent Budget Guard

[![CI](https://github.com/sivien10969/agent-budget-guard/actions/workflows/ci.yml/badge.svg)](https://github.com/sivien10969/agent-budget-guard/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/%40sivien10969%2Fagent-budget-guard)](https://www.npmjs.com/package/@sivien10969/agent-budget-guard)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D20-brightgreen)](package.json)

**Six workers, one $6 pool, each asks for $2. A prompt that says
"don't overspend" lets all six through. This guard lets three through
and denies three — before the money is spent, not after the bill arrives.**

Budget, loop, and audit guardrails for AI agents and LLM tool calls.
**33 tests · zero runtime dependencies · Node.js 20+ · no API key ·
no telemetry** — every number below comes from the bundled examples;
re-run them yourself.

## Install (30 seconds)

```bash
npm install @sivien10969/agent-budget-guard
```

> The official package is the scoped `@sivien10969/agent-budget-guard`.
> The unscoped `agent-budget-guard` on npm is a different project —
> check the scope before you install.

## See it deny (30 seconds)

```bash
git clone https://github.com/sivien10969/agent-budget-guard.git
cd agent-budget-guard
node examples/shared-budget.js
```

Real output from that example (six workers, one $6 pool, $2 each):

```text
worker-1: reserved $2 (reservation-1)
worker-2: reserved $2 (reservation-2)
worker-3: reserved $2 (reservation-3)
worker-4: denied — Reservation denied: asked 0 tokens / $2, available unbounded tokens / $0 (committed 0 tokens / $0, held 0 tokens / $6)
worker-5: denied — ...
worker-6: denied — ...
pool: {"committedCostUsd":1.8,"heldCostUsd":4,"availableCostUsd":0.2}
```

Check-then-spend is a race: every worker reads "enough left", every
worker spends, nobody individually broke the limit. `reserve` checks
**and holds** in one synchronous step, `commitReservation` settles what
the work actually cost (worker-1 above settled at $1.80 and freed the
$0.20 difference), and holds expire on a TTL lease instead of blocking
the pool forever.

## How it works

Most budget checks run *after* a call and tell you what you already spent. This guard also runs *before* the call: `checkContext` prices the next context pack against what is left of your budget, reserves room for the model's output, and — when the pack is over — names the cheapest items to drop first (lowest priority, largest first; `required` items are never suggested).

In the bundled example (`node examples/context-budget.js`), a 3,860-token pack is 860 tokens over the available budget, and one item — `repo-dump`, 2,800 tokens, 72.5% of the pack — is the obvious cut. You see that before sending, not on the invoice.

The same guard then watches the run itself: token / USD / time / tool-call limits, repeated-call detection, doomed-retry stopping (rewording a failed query does not reset the count), and a JSON audit trail for every event.

## Pick your entry point

| You want to… | Start with |
| --- | --- |
| Stop a context pack from blowing the remaining budget | `guard.checkContext(items, { reserveOutputTokens })` |
| Cap tokens, cost, time, or tool calls for a whole run | `createBudgetGuard({ maxTokens, maxCostUsd, … })` |
| Stop an agent retrying a call that keeps failing the same way | `guard.recordToolFailure(tool, args, cause)` |
| Wrap any provider's model call with accounting | `wrapAgentFunction(fn, guard, extractUsage)` |
| Stop spend after the agent stops reaching new states | `guard.recordStep({ state, tokens, costUsd })` |
| Bind a human approval to amount, payee, and one use | `guard.grantApproval({ action, amountUsd, payee })` |
| Stop parallel workers overspending one shared pool | `guard.reserve({ costUsd, ttlMs })` then `commitReservation` / `releaseReservation` |
| Check a budget policy in CI without running an agent | `npx @sivien10969/agent-budget-guard scenario.json` |

## Sister tools

Same author, same idea — deterministic checks around the agent, not
another prompt asking it to behave:

- [mcp-context-auditor](https://github.com/sivien10969/mcp-context-auditor) — audit MCP context bloat, risky tools, and schema drift before they burn your context window
- [agent-skill-guard](https://github.com/sivien10969/agent-skill-guard) — scan skill and instruction files before you install them
- [llm-regression-kit](https://github.com/sivien10969/llm-regression-kit) — catch the gap between what your agent claimed and what the output proves, in CI

## What the numbers mean

- Token counts from `estimateTokens` are a conservative estimate (~4 chars/token, CJK ~1 token/char), **not** a tokenizer — inject `counter` with a real BPE tokenizer when exact counts matter.
- `share` is an item's fraction of the pack, so the biggest cost driver is visible at a glance.
- `fitsAfterDrops: false` means even dropping everything droppable cannot fit the pack — the guard says so instead of pretending.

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
- Approval binding: a human "yes" bound to action, amount ceiling, payee, expiry, and use count; idempotent retries replay the receipt, new attempts after the count is spent are denied
- Shared-budget reservations: `reserve` checks and holds in one synchronous step so parallel workers cannot all pass check-then-spend; `commitReservation` settles actual spend and frees the difference, holds expire on a TTL lease instead of blocking the pool
- No-new-state progress fuse: only a never-seen state counts as progress, so A-B-A-B oscillation trips step/token/cost limits on spend since the last new state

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


## No-new-state progress fuse

A run can stay under every budget while going nowhere: re-checking the
same files, re-running the same failing tests, oscillating between two
states. `recordStep` counts a step as progress only when it reaches a
state this run has not seen before — `state` is any JSON-able snapshot
(a test-result summary, a file hash, a checklist):

```js
const guard = createBudgetGuard({ maxStepsWithoutProgress: 3, maxTokensWithoutProgress: 20_000 });
guard.recordStep({ state: { tests: "3 failing" }, tokens: 2_000, costUsd: 0.02 });
guard.recordStep({ state: { tests: "1 failing" }, tokens: 2_000, costUsd: 0.02 });
// Reaching either state again is spend without progress. The fuse
// throws BudgetExceededError with the progress report attached, so the
// partial picture survives the stop.
```

`guard.progressReport()` reports steps, distinct states, and the
token/cost share spent after the last new state
(`tokensAfterLastProgressShare`) — the number that tells you whether a
run earned its bill. `guard.resetProgress()` starts a new phase where
previously seen states count as progress again. CLI scenarios accept a
`steps[]` block. See `examples/no-progress.js`.

## Approval binding

A human approval is not a boolean. "Yes, refund $120" does not mean
"refund $119.99 twice on retry", and it does not cover a different
payee. `grantApproval` binds the yes to its exact terms; `redeemApproval`
checks every one before the money moves:

```js
const approval = guard.grantApproval({ action: "refund", amountUsd: 120, payee: "cust-1", ttlMs: 15 * 60_000 });
guard.redeemApproval(approval.id, { action: "refund", amountUsd: 119.99, payee: "cust-1", idempotencyKey: "refund-42" });
// Same idempotency key again (network retry): same receipt, no second refund.
// New key, wrong payee, over the ceiling, or after expiry: ApprovalError.
```

The ceiling is cumulative across uses (`maxUses` defaults to 1), so
partial redemptions cannot sum past what was approved.
`guard.approvalReport()` shows what each approval has left. CLI
scenarios accept an `approvals[]` block. See
`examples/approval-binding.js`.

## Shared-budget reservations

Six agents sharing one budget can still overspend it: each reads
"enough left", each spends, none individually broke the limit.
Check-then-spend is a race. `reserve` checks **and holds** in one
synchronous step — no `await` in between — and the hold counts against
availability immediately:

```js
const guard = createBudgetGuard({ maxCostUsd: 6 });
const hold = guard.reserve({ costUsd: 2, label: "worker-1", ttlMs: 60_000 });
// ... do the work, then settle what it actually cost:
guard.commitReservation(hold.id, { costUsd: 1.8 }); // frees the $0.20 difference
// Or give the hold back untouched: guard.releaseReservation(hold.id);
```

In the bundled example (`node examples/shared-budget.js`), six workers
each ask a $6 pool for $2: three are granted, three are denied with the
committed/held/available breakdown, and settling worker-1 at $1.80
frees $0.20. Committing above the hold is allowed only out of genuinely
free budget — otherwise the hold stays in place. Commits and releases
are idempotent, `reserve` accepts an `idempotencyKey` so a retrying
worker replays its own hold instead of double-holding, and a hold past
its `ttlMs` lease expires and frees the pool (committing an expired
hold is denied; reserve again). `guard.reservationReport()` shows
committed, held, and available at any moment, and held tokens shrink
the `checkContext` ceiling too.

Honest scope: this is atomic within one process sharing one guard.
Workers in separate processes need the same reserve/commit protocol
against a shared store — a per-process guard cannot see their holds.
CLI scenarios accept a `reservations[]` block of
`{ op: "reserve" | "commit" | "release", label, ... }` steps.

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
