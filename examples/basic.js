import { createBudgetGuard, wrapAgentFunction } from "../src/index.js";

const guard = createBudgetGuard({
  maxTokens: 10_000,
  maxCostUsd: 0.5,
  maxDurationMs: 60_000,
  maxToolCalls: 20,
  maxRepeatedToolCalls: 2,
});

const callModel = wrapAgentFunction(
  async (prompt) => ({ text: `Answer to: ${prompt}`, usage: { inputTokens: 120, outputTokens: 80 }, costUsd: 0.004 }),
  guard,
  (result) => ({ ...result.usage, costUsd: result.costUsd }),
);

guard.recordToolCall("search", { query: "typed LLM outputs" });
console.log(await callModel("Explain typed outputs"));
console.log(JSON.stringify(guard.audit(), null, 2));
console.log("Retry delay ms:", guard.backoff(2));
