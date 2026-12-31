# Changelog

## 0.6.0 - 2026-12-31
- Shared-budget reservations: `guard.reserve({ tokens, costUsd, ttlMs, label, idempotencyKey })` checks and holds in one synchronous step, so parallel workers sharing one pool cannot all pass check-then-spend and overspend it. `guard.commitReservation(id, { tokens, costUsd })` settles actual spend and frees the difference (settling above the hold needs genuinely free budget, otherwise the hold stays); `guard.releaseReservation(id)` frees the whole hold; both are idempotent. Holds carry a TTL lease: expired holds free the pool and cannot be committed. `guard.reservationReport()` and `guard.sweepReservations()` expose committed/held/available; held tokens also shrink the `checkContext` ceiling. Atomic within one process sharing one guard; separate processes need the same protocol against a shared store. CLI scenarios accept a `reservations[]` block. See `examples/shared-budget.js`.

## 0.5.0 - 2026-12-29
- Approval binding: `guard.grantApproval({ action, amountUsd, payee, ttlMs/expiresAt, maxUses })` binds a human "yes" to one action, an amount ceiling, an optional payee, an expiry, and a use count (default 1). `guard.redeemApproval(id, { action, amountUsd, payee, idempotencyKey })` checks every bound field: cumulative redeemed amount can never exceed the ceiling (a $120 approval covers $119.99 once, remaining $0.01), a retry with the same idempotency key returns the original receipt without redeeming again, and a new attempt after the use count is spent throws `ApprovalError` instead of paying twice. `guard.approvalReport()` lists bound approvals and what is left. CLI scenarios accept an `approvals[]` block. See `examples/approval-binding.js`.

## 0.4.0 - 2026-12-27
- No-new-state progress fuse: `guard.recordStep({ state, tokens, costUsd })` counts a step as progress only when it reaches a state the run has not seen before (A-B-A-B oscillation is spend without progress, however reworded). Opt-in limits `maxStepsWithoutProgress`, `maxTokensWithoutProgress`, and `maxCostWithoutProgressUsd` throw `BudgetExceededError` with the full progress report attached; `guard.progressReport()` names the token/cost share spent after the last new state, and `guard.resetProgress()` starts a new phase. CLI scenarios accept a `steps[]` block. See `examples/no-progress.js`.

## 0.3.0 - 2026-12-25
- Pre-flight context budgeting: `estimateTokens` (conservative, CJK-aware, documented as an estimate; inject a real tokenizer via `counter`), `planContextBudget` (per-item breakdown with shares, output-token reserve, cheapest drop set — lowest priority, largest first, never `required`), and `guard.checkContext` pricing a pack against the remaining token budget before the call, throwing `BudgetExceededError` with the full plan attached. CLI scenarios accept a `context` block checked before usage/tool calls.

## 0.2.0 - 2026-12-19
- Cause-dependent failure fingerprints via `recordToolFailure`/`recordToolSuccess`: infrastructure causes ignore args, input causes include them, per-tool failure cap backstops cause cycling. (Design discussed with Malbolged on dev.to.)

## 0.1.0 - 2026-12-13
- Initial release: token/cost/time/tool-call limits, repeated-call detection, audit JSON, wrap helper, backoff, CLI, examples, and tests.
