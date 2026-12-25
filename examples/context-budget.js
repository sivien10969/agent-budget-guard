import { createBudgetGuard } from "../src/index.js";

const guard = createBudgetGuard({ maxTokens: 10_000 });
guard.recordUsage({ tokens: 6_000 }); // already spent this run

// Price the next context pack BEFORE sending it, reserving room to answer.
const plan = guard.checkContext(
  [
    { name: "system", text: "You are a careful coding agent. ".repeat(20), required: true },
    { name: "repo-dump", tokens: 2_800, priority: 0 },
    { name: "issue-thread", tokens: 900, priority: 5 },
  ],
  { reserveOutputTokens: 1_000, throwOnExceed: false },
);
console.log(JSON.stringify(plan, null, 2));
