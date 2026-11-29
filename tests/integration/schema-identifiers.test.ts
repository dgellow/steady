/**
 * `$anchor` and `$id` in OpenAPI 3.1 schemas (JSON Schema 2020-12 Core,
 * section 8.2): `$ref: "#Named"` names the schema with `$anchor: Named`,
 * and a relative `$ref` inside a schema with `$id` resolves against that
 * `$id`. OpenAPI 3.0 Schema Objects have neither keyword. Built the way
 * the CLI builds the server (`withSteady`).
 */

import { assertEquals } from "@std/assert";
import { type Session, withSteady } from "../fuzz/harness.ts";

const post = (schema: unknown) => ({
  post: {
    requestBody: {
      required: true,
      content: { "application/json": { schema } },
    },
    responses: { "200": { description: "ok" } },
  },
});

const spec = (
  version: string,
  schema: unknown,
  schemas: Record<string, unknown>,
) => ({
  openapi: version,
  info: { title: "identifiers", version: "1" },
  paths: { "/a": post(schema) },
  components: { schemas },
});

const NAMED = {
  N: {
    $anchor: "Named",
    type: "object",
    required: ["id"],
    properties: { id: { type: "integer" } },
  },
};

async function send(s: Session, body: unknown) {
  const reply = await s.send("POST", "/a", {
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return reply.status;
}

Deno.test("3.1: $ref to an $anchor is the anchored schema", async () => {
  await withSteady(spec("3.1.0", { $ref: "#Named" }, NAMED), async (s) => {
    assertEquals(s.startupCodes, []);
    assertEquals(await send(s, { id: 1 }), 200);
    assertEquals(await send(s, {}), 400);
  });
});

Deno.test("3.1: a relative $ref inside a schema with $id resolves against it", async () => {
  const schemas = {
    User: {
      $id: "https://example.com/schemas/user",
      type: "object",
      required: ["address"],
      properties: { address: { $ref: "address" } },
    },
    Address: {
      $id: "https://example.com/schemas/address",
      type: "object",
      required: ["city"],
      properties: { city: { type: "string" } },
    },
  };
  await withSteady(
    spec("3.1.0", { $ref: "#/components/schemas/User" }, schemas),
    async (s) => {
      assertEquals(s.startupCodes, []);
      assertEquals(await send(s, { address: { city: "Hamburg" } }), 200);
      assertEquals(await send(s, { address: {} }), 400);
    },
  );
  await withSteady(
    spec("3.1.0", { $ref: "https://example.com/schemas/user" }, schemas),
    async (s) => {
      assertEquals(s.startupCodes, []);
      assertEquals(await send(s, { address: {} }), 400);
    },
  );
});

Deno.test("3.0: $anchor is not a keyword, so #Named names nothing", async () => {
  await withSteady(spec("3.0.3", { $ref: "#Named" }, NAMED), (s) => {
    assertEquals(s.startupCodes, ["E1004"]);
  });
});

Deno.test("a URL no schema of the document has as $id is another document", async () => {
  await withSteady(
    spec("3.1.0", { $ref: "https://example.com/schemas/elsewhere" }, NAMED),
    (s) => {
      assertEquals(s.startupCodes, ["E1004"]);
      assertEquals(
        s.startupMessages,
        ["Reference to another document: https://example.com/schemas/elsewhere"],
      );
    },
  );
});

Deno.test("3.1: a response schema $ref to an $anchor is generated from the anchored schema", async () => {
  const doc = {
    openapi: "3.1.0",
    info: { title: "identifiers", version: "1" },
    paths: {
      "/n": {
        get: {
          responses: {
            "200": {
              description: "ok",
              content: { "application/json": { schema: { $ref: "#Named" } } },
            },
          },
        },
      },
    },
    components: {
      schemas: {
        N: {
          $anchor: "Named",
          type: "object",
          required: ["id"],
          properties: { id: { const: 7 } },
        },
      },
    },
  };
  await withSteady(doc, async (s) => {
    const reply = await s.send("GET", "/n");
    assertEquals(reply.status, 200);
    assertEquals(JSON.parse(reply.body), { id: 7 });
  });
});
