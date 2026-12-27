# Changelog

## 0.4.0 - 2026-12-27
- No-new-state progress fuse: `guard.recordStep({ state, tokens, costUsd })` counts a step as progress only when it reaches a state the run has not seen before (A-B-A-B oscillation is spend without progress, however reworded). Opt-in limits `maxStepsWithoutProgress`, `maxTokensWithoutProgress`, and `maxCostWithoutProgressUsd` throw `BudgetExceededError` with the full progress report attached; `guard.progressReport()` names the token/cost share spent after the last new state, and `guard.resetProgress()` starts a new phase. CLI scenarios accept a `steps[]` block. See `examples/no-progress.js`.

## 0.3.0 - 2026-12-25
- Pre-flight context budgeting: `estimateTokens` (conservative, CJK-aware, documented as an estimate; inject a real tokenizer via `counter`), `planContextBudget` (per-item breakdown with shares, output-token reserve, cheapest drop set — lowest priority, largest first, never `required`), and `guard.checkContext` pricing a pack against the remaining token budget before the call, throwing `BudgetExceededError` with the full plan attached. CLI scenarios accept a `context` block checked before usage/tool calls.

## 0.2.0 - 2026-12-19
- Cause-dependent failure fingerprints via `recordToolFailure`/`recordToolSuccess`: infrastructure causes ignore args, input causes include them, per-tool failure cap backstops cause cycling. (Design discussed with Malbolged on dev.to.)

## 0.1.0 - 2026-12-13
- Initial release: token/cost/time/tool-call limits, repeated-call detection, audit JSON, wrap helper, backoff, CLI, examples, and tests.
