// Synthetic example: an agent keeps re-checking the same two states.
// The fuse trips on spend since the last *new* state, and the report
// shows what share of step tokens came after progress stopped.
import { createBudgetGuard, BudgetExceededError } from "../src/index.js";

const guard = createBudgetGuard({ maxStepsWithoutProgress: 3 });
const steps = [
  { state: { tests: "3 failing", files: ["a.js"] }, tokens: 2000 },
  { state: { tests: "1 failing", files: ["a.js", "b.js"] }, tokens: 2000 },
  { state: { tests: "1 failing", files: ["a.js", "b.js"] }, tokens: 3000 },
  { state: { tests: "3 failing", files: ["a.js"] }, tokens: 3000 },
  { state: { tests: "1 failing", files: ["a.js", "b.js"] }, tokens: 3000 },
];
try {
  for (const step of steps) guard.recordStep(step);
} catch (error) {
  if (!(error instanceof BudgetExceededError)) throw error;
  console.log(error.message);
  console.log(JSON.stringify(error.event.progress, null, 2));
}
