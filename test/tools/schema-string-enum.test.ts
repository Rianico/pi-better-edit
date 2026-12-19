import { describe, expect, it } from "vitest";
import { Compile } from "typebox/compile";
import type { TSchema } from "typebox";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { editModeSchema, editToolSchema } from "../../src/payload-contract.js";
import { readToolSchema } from "../../src/read.js";

/**
 * Wire-schema enum shape (issue #435): every model-facing string enum is emitted as plain JSON
 * Schema `{ type: "string", enum: [...] }` (StringEnum from @earendil-works/pi-ai), never as
 * `anyOf`/`oneOf` literal unions or `const`. Google's API rejects the latter; Anthropic/OpenAI
 * accept plain enums. Validation semantics must stay identical to the pre-migration schema.
 */

type JsonNode = {
  type?: unknown;
  enum?: unknown;
  const?: unknown;
  anyOf?: JsonNode[];
  oneOf?: JsonNode[];
  properties?: Record<string, JsonNode>;
  items?: JsonNode;
  description?: unknown;
  [key: string]: unknown;
};

function plain<T>(schema: T): JsonNode {
  return JSON.parse(JSON.stringify(schema)) as JsonNode;
}

const EDIT_AT_DESCRIPTION =
  'Required placement of the payload relative to the resolved target span: "in-place" rewrites the span; "before"/"after" insert at its boundary and require a single-line resolved target';
const TEXT_REF_MODE_DESCRIPTION =
  '"copy" re-inserts the referenced span bytes; "cut" additionally retires them, in the serving file, foreign-source included';
const EDIT_MODE_DESCRIPTION = 'Optional edit mode: "general" or "literal"';
const READ_MODE_DESCRIPTION =
  'Render mode: "served" (default) returns each line as a 4-char anchor plus content; "verbatim" returns plain text with no anchor prefix; "outline" serves only symbol declaration lines as anchors for orientation in a large file, then read the target window (caller windows are ignored).';

function expectStringEnum(node: JsonNode, values: string[], description: string): void {
  expect(node.type).toBe("string");
  expect(node.enum).toEqual(values);
  expect(node.description).toBe(description);
  expect(node).not.toHaveProperty("const");
  expect(node).not.toHaveProperty("anyOf");
  expect(node).not.toHaveProperty("oneOf");
}

function walkSchema(
  node: unknown,
  path: string,
  visit: (node: JsonNode, path: string) => void,
): void {
  if (Array.isArray(node)) {
    node.forEach((entry, index) => walkSchema(entry, `${path}[${index}]`, visit));
    return;
  }
  if (typeof node !== "object" || node === null) return;
  const object = node as JsonNode;
  visit(object, path);
  for (const [key, value] of Object.entries(object)) {
    walkSchema(value, `${path}.${key}`, visit);
  }
}

const editRoot = plain(editToolSchema);
const readRoot = plain(readToolSchema);
const editItemProps = editRoot.properties!.edits!.items!.properties!;
const textRefProps = editItemProps.text_ref!.anyOf![0]!.properties!;

describe("Schema string enums — JSON Schema shape", () => {
  it("serializes all four retired literal unions as type:string + enum", () => {
    expectStringEnum(editItemProps.at!, ["in-place", "before", "after"], EDIT_AT_DESCRIPTION);
    expectStringEnum(textRefProps.mode!, ["copy", "cut"], TEXT_REF_MODE_DESCRIPTION);
    expectStringEnum(plain(editModeSchema), ["general", "literal"], EDIT_MODE_DESCRIPTION);
    expectStringEnum(
      editRoot.properties!.mode!.anyOf![0]!,
      ["general", "literal"],
      EDIT_MODE_DESCRIPTION,
    );
    expectStringEnum(
      readRoot.properties!.mode!,
      ["served", "verbatim", "outline"],
      READ_MODE_DESCRIPTION,
    );
  });

  it("preserves the nullable edit-mode wrapper as anyOf[string enum, null]", () => {
    expect(editRoot.properties!.mode).toEqual({
      anyOf: [
        { type: "string", enum: ["general", "literal"], description: EDIT_MODE_DESCRIPTION },
        { type: "null" },
      ],
    });
  });

  it("leaves no const key and no non-string enum node in editToolSchema", () => {
    let enumCount = 0;
    walkSchema(editRoot, "editToolSchema", (node, path) => {
      expect(node, `${path} must not use const`).not.toHaveProperty("const");
      if ("enum" in node) {
        enumCount += 1;
        expect(node.type, `${path} enum must be type:string`).toBe("string");
        expect(Array.isArray(node.enum), `${path} enum must be an array`).toBe(true);
        for (const value of node.enum as unknown[]) {
          expect(typeof value, `${path} enum values must be strings`).toBe("string");
        }
      }
    });
    expect(enumCount).toBe(3);
  });

  it("leaves no const key and no non-string enum node in readToolSchema", () => {
    let enumCount = 0;
    walkSchema(readRoot, "readToolSchema", (node, path) => {
      expect(node, `${path} must not use const`).not.toHaveProperty("const");
      if ("enum" in node) {
        enumCount += 1;
        expect(node.type, `${path} enum must be type:string`).toBe("string");
        expect(Array.isArray(node.enum), `${path} enum must be an array`).toBe(true);
        for (const value of node.enum as unknown[]) {
          expect(typeof value, `${path} enum values must be strings`).toBe("string");
        }
      }
    });
    expect(enumCount).toBe(1);
  });
});

const editTool = { name: "edit", description: "edit", parameters: editToolSchema };
const readTool = { name: "read", description: "read", parameters: readToolSchema };
const editCompiler = Compile(editToolSchema);
const readCompiler = Compile(readToolSchema);
const readToolMeta = { name: "read", description: "read", type: "toolCall" as const, id: "call-1" };
const editToolMeta = { name: "edit", description: "edit", type: "toolCall" as const, id: "call-1" };

function compiledAccepts(schema: TSchema, payload: unknown): boolean {
  return Compile(schema).Check(payload);
}

type PiValidationResult =
  | { accepted: true; value: Record<string, unknown> }
  | { accepted: false; error: unknown };

type ValidationExpectation =
  | { accepted: true; verify: (value: Record<string, unknown>) => void }
  | { accepted: false; fieldToken: string };

function runPiValidation(
  tool: typeof editTool | typeof readTool,
  meta: { name: string; description: string; type: "toolCall"; id: string },
  payload: Record<string, unknown>,
): PiValidationResult {
  try {
    const value = validateToolArguments(tool, { ...meta, arguments: payload }) as Record<
      string,
      unknown
    >;
    return { accepted: true, value };
  } catch (error) {
    return { accepted: false, error };
  }
}

function assertPiRejection(error: unknown, toolName: string, fieldToken: string): void {
  if (!(error instanceof Error)) {
    throw error;
  }
  const header = `Validation failed for tool "${toolName}":`;
  if (!error.message.includes(header)) {
    throw error;
  }
  expect(error.message, `rejection must point at ${fieldToken}`).toContain(`  - ${fieldToken}:`);
}

function firstEdit(value: Record<string, unknown>): Record<string, unknown> {
  const edits = value.edits;
  expect(Array.isArray(edits), "validated edit payload must carry edits").toBe(true);
  return (edits as Record<string, unknown>[])[0]!;
}

function bothAgree(
  schema: TSchema,
  compiler: { Check: (value: unknown) => boolean },
  tool: typeof editTool | typeof readTool,
  meta: { name: string; description: string; type: "toolCall"; id: string },
  label: string,
  payload: Record<string, unknown>,
  expectation: ValidationExpectation,
): void {
  const expected = expectation.accepted;
  expect(compiler.Check(payload), `Compile must decide ${expected} for ${label}`).toBe(expected);
  expect(compiledAccepts(schema, payload)).toBe(expected);
  const result = runPiValidation(tool, meta, payload);
  expect(result.accepted, `validateToolArguments must decide ${expected} for ${label}`).toBe(
    expected,
  );
  if (expectation.accepted) {
    if (result.accepted) expectation.verify(result.value);
    return;
  }
  if (!result.accepted) assertPiRejection(result.error, tool.name, expectation.fieldToken);
}

const literalBase = { anchor_from: "a1B", anchor_to: "c2D", text: "T" };

function editArgs(
  item: Record<string, unknown>,
  root: Record<string, unknown> = {},
): Record<string, unknown> {
  return { file: "sample.txt", edits: [item], ...root };
}

describe("Schema string enums — validation equivalence (TypeBox Compile + pi validateToolArguments)", () => {
  describe("edit root mode", () => {
    const ok = [
      ["absent", { ...literalBase, at: "in-place" }, {}],
      ["null", { ...literalBase, at: "in-place" }, { mode: null }],
      ["general", { ...literalBase, at: "in-place" }, { mode: "general" }],
      ["literal", { ...literalBase, at: "in-place" }, { mode: "literal" }],
    ] as const;

    for (const [name, item, root] of ok) {
      it(`accepts ${name}`, () => {
        bothAgree(
          editToolSchema,
          editCompiler,
          editTool,
          editToolMeta,
          `edit mode ${name}`,
          editArgs(item, root),
          {
            accepted: true,
            verify(value) {
              if ("mode" in root) {
                expect(value.mode).toBe(root.mode);
              } else {
                expect(value).not.toHaveProperty("mode");
              }
            },
          },
        );
      });
    }

    it("rejects bogus", () => {
      bothAgree(
        editToolSchema,
        editCompiler,
        editTool,
        editToolMeta,
        "edit mode bogus",
        editArgs({ ...literalBase, at: "in-place" }, { mode: "bogus" }),
        { accepted: false, fieldToken: "mode" },
      );
    });
  });

  describe("edits[].at is required", () => {
    for (const at of ["in-place", "before", "after"]) {
      it(`accepts ${at}`, () => {
        bothAgree(
          editToolSchema,
          editCompiler,
          editTool,
          editToolMeta,
          `edits[].at ${at}`,
          editArgs({ ...literalBase, at }),
          {
            accepted: true,
            verify(value) {
              expect(firstEdit(value).at).toBe(at);
            },
          },
        );
      });
    }

    it("rejects absent", () => {
      bothAgree(
        editToolSchema,
        editCompiler,
        editTool,
        editToolMeta,
        "edits[].at absent",
        editArgs({ ...literalBase }),
        { accepted: false, fieldToken: "edits.0.at" },
      );
    });

    it("rejects null", () => {
      bothAgree(
        editToolSchema,
        editCompiler,
        editTool,
        editToolMeta,
        "edits[].at null",
        editArgs({ ...literalBase, at: null }),
        { accepted: false, fieldToken: "edits.0.at" },
      );
    });

    it("rejects bogus", () => {
      bothAgree(
        editToolSchema,
        editCompiler,
        editTool,
        editToolMeta,
        "edits[].at bogus",
        editArgs({ ...literalBase, at: "bogus" }),
        { accepted: false, fieldToken: "edits.0.at" },
      );
    });
  });

  describe("text_ref.mode is required", () => {
    function refArgs(mode: unknown, includeMode = true): Record<string, unknown> {
      const textRef: Record<string, unknown> = { anchor_from: "x1Y", anchor_to: "z2W" };
      if (includeMode) textRef.mode = mode;
      return editArgs({ anchor_from: "a1B", anchor_to: "c2D", at: "in-place", text_ref: textRef });
    }

    for (const mode of ["copy", "cut"]) {
      it(`accepts ${mode}`, () => {
        bothAgree(
          editToolSchema,
          editCompiler,
          editTool,
          editToolMeta,
          `text_ref.mode ${mode}`,
          refArgs(mode),
          {
            accepted: true,
            verify(value) {
              const textRef = firstEdit(value).text_ref;
              expect(textRef, "validated text_ref must be an object").toBeTypeOf("object");
              expect((textRef as Record<string, unknown>).mode).toBe(mode);
            },
          },
        );
      });
    }

    it("rejects absent", () => {
      bothAgree(
        editToolSchema,
        editCompiler,
        editTool,
        editToolMeta,
        "text_ref.mode absent",
        refArgs(undefined, false),
        { accepted: false, fieldToken: "edits.0.text_ref.mode" },
      );
    });

    it("rejects null", () => {
      bothAgree(
        editToolSchema,
        editCompiler,
        editTool,
        editToolMeta,
        "text_ref.mode null",
        refArgs(null),
        { accepted: false, fieldToken: "edits.0.text_ref.mode" },
      );
    });

    it("rejects move", () => {
      bothAgree(
        editToolSchema,
        editCompiler,
        editTool,
        editToolMeta,
        "text_ref.mode move",
        refArgs("move"),
        { accepted: false, fieldToken: "edits.0.text_ref.mode" },
      );
    });
  });

  describe("read root mode", () => {
    const ok = ["served", "verbatim", "outline"] as const;

    it("accepts absent", () => {
      bothAgree(
        readToolSchema,
        readCompiler,
        readTool,
        readToolMeta,
        "read mode absent",
        { file: "a.ts" },
        {
          accepted: true,
          verify(value) {
            expect(value).not.toHaveProperty("mode");
          },
        },
      );
    });

    for (const mode of ok) {
      it(`accepts ${mode}`, () => {
        bothAgree(
          readToolSchema,
          readCompiler,
          readTool,
          readToolMeta,
          `read mode ${mode}`,
          { file: "a.ts", mode },
          {
            accepted: true,
            verify(value) {
              expect(value.mode).toBe(mode);
            },
          },
        );
      });
    }

    it("rejects raw", () => {
      bothAgree(
        readToolSchema,
        readCompiler,
        readTool,
        readToolMeta,
        "read mode raw",
        { file: "a.ts", mode: "raw" },
        { accepted: false, fieldToken: "mode" },
      );
    });

    // Ref: docs/.archive_adrs/0036-optional-wire-fields-declared-nullable.md — pi normalizes an optional null to absent before validation; the served schema still rejects null.
    it("rejects null at Compile; pi normalizeOptionalNulls drops the optional null", () => {
      const payload = { file: "a.ts", mode: null };
      expect(readCompiler.Check(payload), "Compile must reject null in read mode").toBe(false);
      const result = runPiValidation(readTool, readToolMeta, payload);
      expect(result.accepted, "pi must tolerate optional null by dropping it").toBe(true);
      if (result.accepted) {
        expect(result.value).toEqual({ file: "a.ts" });
        expect(result.value).not.toHaveProperty("mode");
      }
    });
  });
});

describe("Schema string enums — emitted tool parameters JSON round-trip shape", () => {
  it("emits type:string + enum for every enum in a JSON.stringify round-trip", () => {
    const wire = JSON.parse(
      JSON.stringify({
        edit: { name: editTool.name, parameters: editTool.parameters },
        read: { name: readTool.name, parameters: readTool.parameters },
      }),
    ) as {
      edit: { parameters: JsonNode };
      read: { parameters: JsonNode };
    };

    const wireEditProps = wire.edit.parameters.properties!.edits!.items!.properties!;
    expectStringEnum(wireEditProps.at!, ["in-place", "before", "after"], EDIT_AT_DESCRIPTION);
    expectStringEnum(
      wireEditProps.text_ref!.anyOf![0]!.properties!.mode!,
      ["copy", "cut"],
      TEXT_REF_MODE_DESCRIPTION,
    );
    expectStringEnum(
      wire.edit.parameters.properties!.mode!.anyOf![0]!,
      ["general", "literal"],
      EDIT_MODE_DESCRIPTION,
    );
    expectStringEnum(
      wire.read.parameters.properties!.mode!,
      ["served", "verbatim", "outline"],
      READ_MODE_DESCRIPTION,
    );

    for (const [name, root] of [
      ["edit", wire.edit.parameters],
      ["read", wire.read.parameters],
    ] as const) {
      walkSchema(root, name, (node, path) => {
        expect(node, `${path} must not carry const`).not.toHaveProperty("const");
        if ("enum" in node) {
          expect(node.type, `${path} enum must be type:string`).toBe("string");
          expect(
            (node.enum as unknown[]).every((value) => typeof value === "string"),
            `${path} enum values must all be strings`,
          ).toBe(true);
        }
        if (Array.isArray(node.anyOf)) {
          for (const [index, branch] of node.anyOf.entries()) {
            expect(
              branch,
              `${path}.anyOf[${index}] must not be a const literal`,
            ).not.toHaveProperty("const");
          }
        }
        expect(node, `${path} must not use oneOf`).not.toHaveProperty("oneOf");
      });
    }
    expect(JSON.stringify(wire)).not.toContain('"const"');
  });
});
