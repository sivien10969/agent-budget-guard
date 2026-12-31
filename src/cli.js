#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { createBudgetGuard, BudgetExceededError, ApprovalError } from "./index.js";

const [file] = process.argv.slice(2);
if (!file || file === "--help") {
  console.log("Usage: agent-budget-guard <scenario.json>\nScenario: { limits, context?: { items, maxTokens?, reserveOutputTokens? }, usage[], toolCalls[], steps[], approvals?: [{ grant, redeem[] }], reservations?: [{ op: reserve|commit|release, label?, id?, tokens?, costUsd?, ttlMs? }] }");
  process.exit(file ? 0 : 2);
}
const scenario = JSON.parse(await readFile(file, "utf8"));
const guard = createBudgetGuard(scenario.limits);
try {
  if (scenario.context) guard.checkContext(scenario.context.items ?? [], scenario.context);
  for (const usage of scenario.usage ?? []) guard.recordUsage(usage);
  for (const call of scenario.toolCalls ?? []) guard.recordToolCall(call.name, call.args);
  for (const step of scenario.steps ?? []) guard.recordStep(step);
  for (const entry of scenario.approvals ?? []) {
    const approval = guard.grantApproval(entry.grant);
    for (const redeem of entry.redeem ?? []) guard.redeemApproval(approval.id, redeem);
  }
  const reservationIds = new Map();
  for (const entry of scenario.reservations ?? []) {
    if (entry.op === "reserve") {
      const hold = guard.reserve(entry);
      if (entry.label) reservationIds.set(entry.label, hold.id);
    } else if (entry.op === "commit") {
      guard.commitReservation(entry.id ?? reservationIds.get(entry.label), entry);
    } else if (entry.op === "release") {
      guard.releaseReservation(entry.id ?? reservationIds.get(entry.label));
    } else {
      throw new TypeError(`Unknown reservation op ${entry.op}`);
    }
  }
  console.log(JSON.stringify({ ok: true, audit: guard.audit() }, null, 2));
} catch (error) {
  if (!(error instanceof BudgetExceededError) && !(error instanceof ApprovalError)) throw error;
  console.log(JSON.stringify({ ok: false, error: error.message, audit: guard.audit() }, null, 2));
  process.exit(1);
}
