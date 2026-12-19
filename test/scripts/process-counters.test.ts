/**
 * Dev-only process counter backend tests (ticket #426). Real `proc_pid_rusage` reads run only on
 * darwin builds with `node:ffi`; fakes cover deterministic offsets, deltas, and unavailable paths.
 */
import { describe, expect, it } from "vitest";
import { createProcessCounters } from "../../scripts/lib/process-counters.js";

function fakeFfi(call: (pid: number, flavor: number, buffer: Buffer) => number) {
  return () => ({ dlopen: () => ({ functions: { proc_pid_rusage: call } }) });
}

describe("process counter backend selection", () => {
  it("reports unavailable for non-darwin platforms without throwing", () => {
    const counters = createProcessCounters({ platform: "linux", loadFfi: () => null });
    expect(counters.available).toBe(false);
    expect(counters.backend.name).toBe("unavailable");
    expect(counters.backend.detail).toContain("linux");
    expect(counters.snapshot()).toBeNull();
    expect(counters.diff(null, null)).toEqual({ instructions: null, cycles: null });
  });

  it("reports unavailable when node:ffi is missing or malformed on darwin", () => {
    const missing = createProcessCounters({ platform: "darwin", loadFfi: () => null });
    expect(missing.available).toBe(false);
    expect(missing.backend.detail).toContain("node:ffi");
    expect(missing.snapshot()).toBeNull();

    const malformed = createProcessCounters({ platform: "darwin", loadFfi: () => ({}) });
    expect(malformed.available).toBe(false);
    expect(malformed.backend.detail).toContain("dlopen");
  });

  it("reports unavailable when the injected node:ffi loader throws", () => {
    const counters = createProcessCounters({
      platform: "darwin",
      loadFfi: () => {
        throw new Error("ffi load exploded");
      },
    });
    expect(counters.available).toBe(false);
    expect(counters.backend.name).toBe("unavailable");
    expect(counters.backend.detail).toContain("node:ffi");
    expect(counters.backend.detail).toContain("ffi load exploded");
    expect(counters.snapshot()).toBeNull();
    expect(counters.diff(null, null)).toEqual({ instructions: null, cycles: null });
  });

  it("reports unavailable when dlopen throws or the symbol is missing", () => {
    const throwing = createProcessCounters({
      platform: "darwin",
      loadFfi: () => ({
        dlopen: () => {
          throw new Error("libproc missing");
        },
      }),
    });
    expect(throwing.available).toBe(false);
    expect(throwing.backend.detail).toContain("libproc missing");

    const noFunctions = createProcessCounters({
      platform: "darwin",
      loadFfi: () => ({ dlopen: () => ({}) }),
    });
    expect(noFunctions.available).toBe(false);
    expect(noFunctions.backend.detail).toContain("functions");

    const noSymbol = createProcessCounters({
      platform: "darwin",
      loadFfi: () => ({ dlopen: () => ({ functions: {} }) }),
    });
    expect(noSymbol.available).toBe(false);
    expect(noSymbol.backend.detail).toContain("proc_pid_rusage");
  });

  it("reads ri_instructions and ri_cycles from offsets 248 and 256 and computes deltas", () => {
    let instructions = 1000n;
    let cycles = 2000n;
    const seen = { pid: 0, flavor: 0, bufferLength: 0 };
    const counters = createProcessCounters({
      platform: "darwin",
      pid: 4242,
      loadFfi: fakeFfi((pid, flavor, buffer) => {
        seen.pid = pid;
        seen.flavor = flavor;
        seen.bufferLength = buffer.length;
        buffer.writeBigUInt64LE(instructions, 248);
        buffer.writeBigUInt64LE(cycles, 256);
        return 0;
      }),
    });
    expect(counters.available).toBe(true);
    expect(counters.backend.name).toBe("darwin-proc_pid_rusage-v4-node-ffi");
    const before = counters.snapshot();
    expect(before).toEqual({ instructions: 1000, cycles: 2000 });
    expect(seen).toEqual({ pid: 4242, flavor: 4, bufferLength: 512 });
    instructions = 1500n;
    cycles = 2600n;
    const after = counters.snapshot();
    expect(counters.diff(before, after)).toEqual({ instructions: 500, cycles: 600 });
  });

  it("treats call failures, out-of-range values, and negative deltas as unavailable", () => {
    const failing = createProcessCounters({
      platform: "darwin",
      loadFfi: fakeFfi(() => 1),
    });
    expect(failing.snapshot()).toBeNull();

    const throwing = createProcessCounters({
      platform: "darwin",
      loadFfi: fakeFfi(() => {
        throw new Error("rusage failed");
      }),
    });
    expect(throwing.snapshot()).toBeNull();

    const outOfRange = createProcessCounters({
      platform: "darwin",
      loadFfi: fakeFfi((_pid, _flavor, buffer) => {
        buffer.writeBigUInt64LE(2n ** 60n, 248);
        buffer.writeBigUInt64LE(10n, 256);
        return 0;
      }),
    });
    expect(outOfRange.snapshot()).toBeNull();

    const negative = outOfRange.diff(
      { instructions: 100, cycles: 200 },
      { instructions: 50, cycles: 250 },
    );
    expect(negative).toEqual({ instructions: null, cycles: 50 });
  });
});

const liveCounters = createProcessCounters();
const liveAvailable = process.platform === "darwin" && liveCounters.available;

describe.skipIf(!liveAvailable)("darwin process counters via node:ffi", () => {
  it("returns non-negative integers and counts instructions across a hot CPU loop", () => {
    const before = liveCounters.snapshot();
    expect(before).not.toBeNull();
    if (before === null) return;
    expect(Number.isSafeInteger(before.instructions)).toBe(true);
    expect(Number.isSafeInteger(before.cycles)).toBe(true);
    expect(before.instructions).toBeGreaterThanOrEqual(0);
    expect(before.cycles).toBeGreaterThanOrEqual(0);

    let accumulator = 0;
    for (let index = 0; index < 10_000_000; index++) {
      accumulator = (accumulator + (index % 7)) | 0;
    }
    expect(accumulator).toBeGreaterThan(0);

    const after = liveCounters.snapshot();
    expect(after).not.toBeNull();
    if (after === null) return;
    expect(after.instructions).toBeGreaterThanOrEqual(before.instructions);
    expect(after.cycles).toBeGreaterThanOrEqual(before.cycles);
    const delta = liveCounters.diff(before, after);
    expect(delta.instructions).not.toBeNull();
    expect(delta.cycles).not.toBeNull();
    expect(delta.instructions ?? 0).toBeGreaterThan(0);
    expect(delta.cycles ?? 0).toBeGreaterThanOrEqual(0);
  });
});
