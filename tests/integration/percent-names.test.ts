/**
 * A name with "%" in a spec (a property, a schema) is found again through
 * its pointer: formatting a fragment pointer encodes "%" (RFC 6901,
 * section 6), so the schema behind a diagnostic is the real one, not {}.
 * Through the engine the server uses, built as the CLI builds it.
 */

import { assertEquals } from "@std/assert";
import { indexDocument, OpenAPISpec, parseSpec } from "@steady/openapi";
import { SchemaRegistry, TreeValidator } from "@steady/json-schema";
import { DiagnosticEngine } from "../../src/engine/diagnostic-engine.ts";
import { Router } from "../../src/router.ts";

Deno.test("a property named 100%: the diagnostic's schema is the real one", async () => {
  const { spec } = await parseSpec(JSON.stringify({
    openapi: "3.1.0",
    info: { title: "percent", version: "1" },
    paths: {
      "/pct": {
        post: {
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: { "100%": { type: "integer", minimum: 3 } },
                },
              },
            },
          },
          responses: { "200": { description: "ok" } },
        },
      },
    },
  }));
  const registry = new SchemaRegistry(spec, indexDocument(spec));
  const doc = new OpenAPISpec(registry);
  const engine = new DiagnosticEngine(
    doc,
    new TreeValidator({ registry, direction: "request" }),
    new Router(spec),
  );

  const [diagnostic] = engine.analyze({
    path: "/pct",
    method: "POST",
    headers: { "content-type": "application/json" },
    body: { "100%": "not a number" },
  });
  assertEquals(diagnostic?.code, "E3008");
  assertEquals(
    diagnostic?.specPointer,
    "#/paths/~1pct/post/requestBody/content/application~1json/schema/properties/100%25",
  );
  assertEquals(doc.resolveSchema(diagnostic?.specPointer ?? "#"), {
    type: "integer",
    minimum: 3,
  });
});
