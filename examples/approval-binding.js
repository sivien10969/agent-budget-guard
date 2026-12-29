import { createBudgetGuard } from "../src/index.js";

// A human approved a $120 refund. The approval is bound to that action,
// that payee, that ceiling, one use.
const guard = createBudgetGuard();
const approval = guard.grantApproval({ action: "refund", amountUsd: 120, payee: "cust-1", ttlMs: 15 * 60_000 });

console.log(guard.redeemApproval(approval.id, { action: "refund", amountUsd: 119.99, payee: "cust-1", idempotencyKey: "refund-42" }));
// Network retry with the same key: same receipt, no second refund.
console.log(guard.redeemApproval(approval.id, { action: "refund", amountUsd: 119.99, payee: "cust-1", idempotencyKey: "refund-42" }));
// A genuinely new attempt needs a new approval.
try {
  guard.redeemApproval(approval.id, { action: "refund", amountUsd: 119.99, payee: "cust-1", idempotencyKey: "refund-43" });
} catch (error) {
  console.log(`${error.name}: ${error.message}`);
}
