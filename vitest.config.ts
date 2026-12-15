import { configDefaults, defineConfig } from "vitest/config";

/**
 * Test-harness hardening (#84, #391). This suite is I/O- and subprocess-heavy, run nine-at-a-time
 * (`availableParallelism() - 1` on the 10-core reference host), so under host load legitimate slow
 * work exceeds vitest's defaults (`testTimeout` 5000ms, `hookTimeout` 10000ms). 20000ms is the global
 * ceiling for ordinary tests and stays above the store busy budget's 3× floor (4300ms × 3 = 12900ms);
 * 30000ms is above the worst observed hook lateness (~14000ms), covering module-level `beforeAll`
 * flake too. Heavy tests declare their own ceilings from measured alone-runtime (#391): probe L
 * 0.53s alone → 10s, 3-symbol oracle 0.88s alone → 15s, 2-symbol oracle 0.19s alone → 6s; each is
 * ≥16× its alone-runtime and above its 10-run coverage max (1.67s / 3.47s / 1.04s). Ceilings,
 * not budgets: a real hang still fails. WHY the coverage thresholds are NOT here: they stay on the
 * `test:coverage` CLI line — one gate.
 */
export default defineConfig({
  test: {
    setupFiles: ["./test/support/isolate-store.ts"],
    testTimeout: 20_000,
    hookTimeout: 30_000,
    exclude: [...configDefaults.exclude, "**/tmp/**", "**/temp/**"],
  },
});
