import { describe, expect, it, vi } from "vitest";
import {
  compareVersions,
  createEditRangeFloorWarning,
  PI_EDIT_RANGE_FLOOR,
  PI_LENS_EDIT_RANGE_FLOOR,
} from "../../../src/integrations/pi-lens/edit-range-floor";

describe("edit range floors", () => {
  it("pins the producer and consumer release floors", () => {
    expect(PI_EDIT_RANGE_FLOOR).toBe("1.8.0");
    expect(PI_LENS_EDIT_RANGE_FLOOR).toBe("4.6.1");
  });

  it("compares dotted versions and sorts a prerelease below its release", () => {
    expect(compareVersions("1.7.9", "1.8.0")).toBeLessThan(0);
    expect(compareVersions("1.8.0", "1.8.0")).toBe(0);
    expect(compareVersions("2.0.0", "1.9.9")).toBeGreaterThan(0);
    expect(compareVersions("4.6.1-beta.1", "4.6.1")).toBeLessThan(0);
    expect(compareVersions("not-a-version", "4.6.1")).toBe(0);
  });

  it("warns once when either floor is unmet", () => {
    const warn = vi.fn();
    const check = createEditRangeFloorWarning({
      readPiVersion: () => "1.7.9",
      readLensVersion: () => "4.5.3",
      warn,
    });
    check();
    check();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toContain("pi 1.7.9");
    expect(warn.mock.calls[0]![0]).toContain("pi-lens 4.5.3");
  });

  it("stays quiet when the versions meet the floors", () => {
    const warn = vi.fn();
    createEditRangeFloorWarning({
      readPiVersion: () => "1.8.0",
      readLensVersion: () => "4.6.1",
      warn,
    })();
    expect(warn).not.toHaveBeenCalled();
  });

  it("stays quiet when a version cannot be read", () => {
    const warn = vi.fn();
    createEditRangeFloorWarning({
      readPiVersion: () => undefined,
      readLensVersion: () => undefined,
      warn,
    })();
    expect(warn).not.toHaveBeenCalled();
  });
});
