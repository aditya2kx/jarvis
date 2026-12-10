/**
 * Nightly cash flow forecast snapshot (Issue #600) — run by .github/workflows/cashflow-snapshot.yml:
 *   npx tsx --conditions=react-server --tsconfig tsconfig.json scripts/cashflow-snapshot.ts
 */
import { saveForecastSnapshot } from "@/lib/cashflow/snapshot";

saveForecastSnapshot().then(
  ({ snapshotDate, rows }) => console.log(`cashflow_snapshot ok date=${snapshotDate} rows=${rows}`),
  (e: unknown) => {
    console.error(`cashflow_snapshot failed: ${e instanceof Error ? e.stack : String(e)}`);
    process.exit(1);
  },
);
