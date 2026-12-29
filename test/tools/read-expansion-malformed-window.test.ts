/**
 * Malformed windows fail closed at every provider.
 *
 * `read` resolves anchor windows to offsets through admission before any provider is called, so a
 * provider that receives anything else — an anchor-shaped object, missing keys, or non-finite
 * numbers — must decline rather than fabricate a span from `undefined`/`NaN` arithmetic. This is
 * the pre-C7 behaviour the key-presence guards enforced; the finite check also rejects NaN/Infinity.
 */
import { describe, expect, it } from "vitest";
import type { OffsetWindow } from "../../src/read-expansion/provider-contract";
import { createReadSpanProvider } from "../../src/read-expansion/read-provider";

const FILES: Readonly<Record<string, string>> = {
  "guide.md": "# Guide\n\nIntro.\n\n## Language\n\nAlpha.\nBeta.\n\n## Next\n\ntail\n",
  "note.txt": "one\ntwo\n\nthree\nfour\n",
  "run.sh": "#!/bin/sh\nfoo() {\n  echo hi\n}\nbar() {\n  :\n}\n",
  "app.ts": "function parseArgs() {\n  return 1;\n}\n",
};

const malformed = (window: unknown): OffsetWindow => window as OffsetWindow;

const MALFORMED_WINDOWS: ReadonlyArray<{ name: string; window: OffsetWindow }> = [
  { name: "anchor-shaped window", window: malformed({ around_anchor: "a1b2", radius: 2 }) },
  { name: "missing offset/limit keys", window: malformed({}) },
  { name: "NaN offset", window: malformed({ offset: Number.NaN, limit: 1 }) },
  { name: "infinite limit", window: malformed({ offset: 1, limit: Number.POSITIVE_INFINITY }) },
];

describe("malformed windows fail closed", () => {
  for (const [file, text] of Object.entries(FILES)) {
    for (const { name, window } of MALFORMED_WINDOWS) {
      it(`${file} declines a ${name} with provider_declined`, async () => {
        const provider = createReadSpanProvider({
          readTextFile: async (path: string) => FILES[path] ?? text,
        });
        expect(await provider.enclosingChain(file, window)).toEqual({
          refusal: "provider_declined",
        });
      });
    }
  }

  it("still answers a valid offset window", async () => {
    const provider = createReadSpanProvider({
      readTextFile: async (path: string) => FILES[path],
    });
    expect(await provider.enclosingChain("guide.md", { offset: 7, limit: 1 })).toEqual({
      spans: [
        {
          start: 5,
          end: 9,
          kind: "section",
          name: "Language",
          source: "md",
        },
      ],
    });
  });
});
