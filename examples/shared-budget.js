import { createBudgetGuard } from "../src/index.js";

// Six workers share one $6 pool. Check-then-spend is a race: every
// worker reads "enough left" before any of them spends, so all six
// pass and the pool overspends. reserve() checks and holds in one
// synchronous step, so the hold is visible to the next worker.
const guard = createBudgetGuard({ maxCostUsd: 6 });

const holds = [];
for (let worker = 1; worker <= 6; worker += 1) {
  try {
    const hold = guard.reserve({ costUsd: 2, label: `worker-${worker}`, ttlMs: 60_000 });
    holds.push(hold);
    console.log(`worker-${worker}: reserved $2 (${hold.id})`);
  } catch (error) {
    console.log(`worker-${worker}: denied — ${error.message}`);
  }
}

// Worker 1 actually spent $1.80; settling frees the $0.20 difference.
console.log(guard.commitReservation(holds[0].id, { costUsd: 1.8 }));
console.log("pool:", JSON.stringify({
  committedCostUsd: guard.reservationReport().committedCostUsd,
  heldCostUsd: guard.reservationReport().heldCostUsd,
  availableCostUsd: guard.reservationReport().availableCostUsd,
}));
