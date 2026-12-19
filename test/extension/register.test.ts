import { readFileSync } from "fs";
import { Compile } from "typebox/compile";
import { describe, expect, it } from "vitest";
import register from "../../index";
import { JANITOR_EVENTS } from "../../src/store-janitor";

describe("extension registration", () => {
  it("registers the read and edit tools", () => {
    const toolNames: string[] = [];
    const eventNames: string[] = [];
    const commandNames: string[] = [];
    const pi = {
      registerTool(tool: { name: string }) {
        toolNames.push(tool.name);
      },
      on(name: string) {
        eventNames.push(name);
      },
      registerCommand(name: string) {
        commandNames.push(name);
      },
    } as any;

    register(pi);

    expect(toolNames.sort()).toEqual(["edit", "read", "undo_last_edit"]);
    expect(commandNames).toEqual(["pi-better-edit"]);

    const extensionSubscriptions = [
      "session_start",
      "session_start",
      "session_start",
      "session_start",
      "session_shutdown",
      "session_shutdown",
      "tool_call",
      "tool_call",
      "tool_result",
    ];
    expect(eventNames.sort()).toEqual([...extensionSubscriptions, ...JANITOR_EVENTS].sort());
  });
});

describe("undo_last_edit tool schema (#432)", () => {
  it("rejects an empty path and unknown root properties", () => {
    const tools = new Map<string, { parameters: unknown }>();
    const pi = {
      registerTool(tool: { name: string; parameters: unknown }) {
        tools.set(tool.name, tool);
      },
      on() {},
      registerCommand() {},
    } as any;

    register(pi);

    const schema = tools.get("undo_last_edit")?.parameters as {
      properties: Record<string, unknown>;
      additionalProperties?: boolean;
    };
    expect(Object.keys(schema.properties)).toEqual(["path"]);
    expect(schema.additionalProperties).toBe(false);

    const validator = Compile(schema);
    expect(validator.Check({ path: "sample.ts" })).toBe(true);
    expect(validator.Check({ path: "" })).toBe(false);
    expect(validator.Check({ path: "sample.ts", extra: true })).toBe(false);
  });
});

describe("tool prompt file references", () => {
  it("edit.ts consolidates payload via payload-contract (single source)", () => {
    const source = readFileSync(new URL("../../src/edit.ts", import.meta.url), "utf-8");
    expect(source).toContain("payload-contract");
    expect(source).toContain("EDIT_DESCRIPTION");
  });
});
