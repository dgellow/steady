/**
 * Which `$ref`s the startup analysis treats as references, and what it says
 * about them. Each spec goes through `parseSpec` and `analyzeSpec`, the way
 * the CLI loads it.
 *
 * A `$ref` is a reference only at a position where OpenAPI or JSON Schema
 * allows one. Anywhere else (an example, a default, an extension) it is
 * data. Steady reads one document: a reference to another file or URL is a
 * spec error that asks for a bundled spec.
 */

import { assertEquals } from "@std/assert";
import { parseSpec } from "@steady/openapi";
import { analyzeSpec } from "../../src/engine/spec-analyzer.ts";

interface Outcome {
  fatal: boolean;
  /** `code pointer` of every diagnostic, sorted. */
  findings: string[];
  messages: string[];
}

async function analyze(
  version: string,
  body: Record<string, unknown>,
): Promise<Outcome> {
  const { spec, defaultedFields, shapeProblems } = await parseSpec(
    JSON.stringify({
      openapi: version,
      info: { title: "references", version: "1" },
      ...body,
    }),
  );
  const result = analyzeSpec(spec, { defaultedFields, shapeProblems });
  return {
    fatal: result.fatal,
    findings: result.diagnostics.map((d) => `${d.code} ${d.specPointer}`)
      .sort(),
    messages: result.diagnostics.map((d) => d.message),
  };
}

const OK = { "200": { description: "ok" } };
const BAIT = { $ref: "#/does/not/exist", note: "literal data" };
const VERSIONS = ["3.0.3", "3.1.0"];

for (const version of VERSIONS) {
  Deno.test(`${version}: a $ref inside literal data is data`, async () => {
    const outcome = await analyze(version, {
      "x-root": BAIT,
      paths: {
        "/a": {
          post: {
            "x-op": BAIT,
            parameters: [{ name: "q", in: "query", example: BAIT }],
            requestBody: {
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    default: BAIT,
                    enum: [BAIT],
                    const: BAIT,
                    examples: [BAIT],
                    example: BAIT,
                    "x-schema": BAIT,
                  },
                  example: BAIT,
                  examples: { e: { value: BAIT } },
                },
              },
            },
            responses: {
              "200": {
                description: "ok",
                links: { l: { parameters: { p: BAIT }, requestBody: BAIT } },
              },
            },
          },
        },
      },
      components: { examples: { E: { value: BAIT } } },
    });
    assertEquals(outcome, { fatal: false, findings: [], messages: [] });
  });

  Deno.test(`${version}: an unresolved reference in a 3xx response is E1004, not a crash`, async () => {
    const outcome = await analyze(version, {
      paths: {
        "/r": {
          get: {
            responses: {
              "302": { $ref: "#/components/responses/Missing" },
              ...OK,
            },
          },
        },
      },
    });
    assertEquals(outcome.fatal, true);
    assertEquals(outcome.findings, ["E1004 #/paths/~1r/get/responses/302"]);
  });

  Deno.test(`${version}: a reference to another document is reported, the same way in every version`, async () => {
    const outcome = await analyze(version, {
      paths: {
        "/x": {
          post: {
            requestBody: {
              content: {
                "application/json": {
                  schema: { $ref: "other.yaml#/components/schemas/X" },
                },
              },
            },
            responses: {
              "200": { $ref: "https://example.com/spec.yaml#/R" },
            },
          },
        },
      },
    });
    assertEquals(outcome.fatal, true);
    assertEquals(outcome.findings, [
      "E1004 #/paths/~1x/post/requestBody/content/application~1json/schema",
      "E1004 #/paths/~1x/post/responses/200",
    ]);
    for (const message of outcome.messages) {
      assertEquals(message.includes("another document"), true, message);
    }
  });

  Deno.test(`${version}: schemas under components.parameters, headers, requestBodies and responses are analyzed`, async () => {
    const impossible = { type: "integer", minimum: 5, maximum: 1 };
    const outcome = await analyze(version, {
      paths: { "/a": { get: { responses: OK } } },
      components: {
        parameters: { P: { name: "p", in: "query", schema: impossible } },
        headers: { H: { schema: impossible } },
        requestBodies: {
          B: { content: { "application/json": { schema: impossible } } },
        },
        responses: {
          R: {
            description: "r",
            content: { "application/json": { schema: impossible } },
          },
        },
      },
    });
    assertEquals(outcome.findings, [
      "E1012 #/components/headers/H/schema",
      "E1012 #/components/parameters/P/schema",
      "E1012 #/components/requestBodies/B/content/application~1json/schema",
      "E1012 #/components/responses/R/content/application~1json/schema",
    ]);
  });
}

Deno.test("3.0: keywords beside a schema $ref are ignored, so references among them are not followed", async () => {
  const outcome = await analyze("3.0.3", {
    paths: { "/a": { get: { responses: OK } } },
    components: {
      schemas: {
        A: {
          $ref: "#/components/schemas/B",
          properties: { c: { $ref: "#/components/schemas/Missing" } },
        },
        B: { type: "object" },
      },
    },
  });
  assertEquals(outcome.fatal, false);
  assertEquals(outcome.findings, ["E1007 #/components/schemas/A"]);
});

Deno.test("3.1: keywords beside a schema $ref apply, so references among them are followed", async () => {
  const outcome = await analyze("3.1.0", {
    paths: { "/a": { get: { responses: OK } } },
    components: {
      schemas: {
        A: {
          $ref: "#/components/schemas/B",
          properties: { c: { $ref: "#/components/schemas/Missing" } },
        },
        B: { type: "object" },
      },
    },
  });
  assertEquals(outcome.fatal, true);
  assertEquals(outcome.findings, [
    "E1004 #/components/schemas/A/properties/c",
  ]);
});
