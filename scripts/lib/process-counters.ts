/**
 * Dev-only retired-instruction and cycle counters for benchmark samples (ticket #426).
 *
 * On macOS, `proc_pid_rusage(pid, RUSAGE_INFO_V4, buf)` from `/usr/lib/libproc.dylib` exposes
 * per-process `ri_instructions` (offset 16 + 29*8 = 248) and `ri_cycles` (offset 16 + 30*8 = 256).
 * Node's experimental `node:ffi` is loaded dynamically, so unsupported platforms or Node builds
 * degrade to an unavailable backend with a stated reason instead of throwing into the benchmark.
 * The module is independent of `src/` runtime code.
 */
import { createRequire } from "node:module";

export type CounterBackend = {
  readonly name: string;
  readonly available: boolean;
  readonly detail: string;
};

export type CounterSnapshot = {
  readonly instructions: number;
  readonly cycles: number;
};

export type CounterDelta = {
  readonly instructions: number | null;
  readonly cycles: number | null;
};

export type ProcessCounters = {
  readonly backend: CounterBackend;
  readonly available: boolean;
  snapshot(): CounterSnapshot | null;
  diff(before: CounterSnapshot | null, after: CounterSnapshot | null): CounterDelta;
};

export type ProcessCountersOptions = {
  readonly platform?: string;
  readonly pid?: number;
  readonly loadFfi?: () => object | null;
};

const LIBPROC_PATH = "/usr/lib/libproc.dylib";
const RUSAGE_INFO_V4 = 4;
const RUSAGE_BUFFER_BYTES = 512;
const INSTRUCTIONS_OFFSET = 16 + 29 * 8;
const CYCLES_OFFSET = 16 + 30 * 8;

type RusageCall = (pid: number, flavor: number, buffer: Buffer) => number;

type FfiModule = {
  dlopen(
    path: string,
    symbols: Record<string, { arguments: string[]; return: string }>,
  ): object | null;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function loadNodeFfi(): object | null {
  try {
    const require = createRequire(import.meta.url);
    return require("node:ffi");
  } catch {
    return null;
  }
}

function difference(before: number | null, after: number | null): number | null {
  if (before === null || after === null) return null;
  const delta = after - before;
  return delta >= 0 && Number.isSafeInteger(delta) ? delta : null;
}

function unavailableCounters(detail: string): ProcessCounters {
  return {
    backend: { name: "unavailable", available: false, detail },
    available: false,
    snapshot: () => null,
    diff: () => ({ instructions: null, cycles: null }),
  };
}

export function createProcessCounters(options: ProcessCountersOptions = {}): ProcessCounters {
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin") {
    return unavailableCounters(`unsupported platform ${platform}; requires darwin with node:ffi`);
  }

  let loaded: unknown;
  try {
    loaded = options.loadFfi === undefined ? loadNodeFfi() : options.loadFfi();
  } catch (error) {
    return unavailableCounters(
      `node:ffi load failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (loaded === null || typeof loaded !== "object") {
    return unavailableCounters("node:ffi module unavailable on this Node build");
  }
  if (!("dlopen" in loaded) || typeof loaded.dlopen !== "function") {
    return unavailableCounters("node:ffi module does not expose dlopen");
  }
  // SAFETY: the `dlopen` function check above narrows this loaded module to FfiModule.
  const ffi = loaded as unknown as FfiModule;

  let library: unknown;
  try {
    library = ffi.dlopen(LIBPROC_PATH, {
      proc_pid_rusage: { arguments: ["int32", "int32", "pointer"], return: "int32" },
    });
  } catch (error) {
    return unavailableCounters(
      `dlopen ${LIBPROC_PATH} failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  if (!isRecord(library) || !isRecord(library.functions)) {
    return unavailableCounters(`dlopen ${LIBPROC_PATH} returned no functions table`);
  }
  const symbol = library.functions.proc_pid_rusage;
  if (typeof symbol !== "function") {
    return unavailableCounters(`proc_pid_rusage symbol missing from ${LIBPROC_PATH}`);
  }
  // SAFETY: the symbol type check above confirms it is callable as RusageCall.
  const call = symbol as unknown as RusageCall;
  const buffer = Buffer.alloc(RUSAGE_BUFFER_BYTES);
  const pid = options.pid ?? process.pid;

  return {
    backend: {
      name: "darwin-proc_pid_rusage-v4-node-ffi",
      available: true,
      detail: `proc_pid_rusage RUSAGE_INFO_V4 via node:ffi (${LIBPROC_PATH})`,
    },
    available: true,
    snapshot() {
      try {
        const status = call(pid, RUSAGE_INFO_V4, buffer);
        if (status !== 0) return null;
        const instructions = Number(buffer.readBigUInt64LE(INSTRUCTIONS_OFFSET));
        const cycles = Number(buffer.readBigUInt64LE(CYCLES_OFFSET));
        if (!Number.isSafeInteger(instructions) || !Number.isSafeInteger(cycles)) return null;
        if (instructions < 0 || cycles < 0) return null;
        return { instructions, cycles };
      } catch {
        return null;
      }
    },
    diff(before, after) {
      return {
        instructions: difference(before?.instructions ?? null, after?.instructions ?? null),
        cycles: difference(before?.cycles ?? null, after?.cycles ?? null),
      };
    },
  };
}
