# Agent Budget Guard

Budget, loop, and audit guardrails for AI agents and LLM tool calls.

Agent Budget Guard is a zero-dependency Node.js 20 library and CLI that stops runaway agents before they burn tokens, money, time, or tool calls. It detects repeated tool calls, emits structured audit events, and provides exponential-backoff recommendations for retries.

## Install

Not yet published to npm — install from source (Node.js 20+, zero runtime dependencies):

```bash
git clone https://github.com/sivien10969/agent-budget-guard.git
cd agent-budget-guard
npm test
```

Then import from `./src/index.js`, or vendor the folder into your project.
The quickstart below uses the package name as it will appear once published to npm.

## Quickstart

```js
import { createBudgetGuard, wrapAgentFunction } from "agent-budget-guard";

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
- `wrapAgentFunction` for provider-agnostic model calls
- JSON audit trail for every usage and tool-call event
- Capped exponential backoff with jitter
- CLI scenario runner for CI and policy checks
- Zero runtime dependencies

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
