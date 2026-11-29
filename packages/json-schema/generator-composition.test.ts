/**
 * Generated values of composed schemas, and of the values a spec gives. `$ref`, `allOf`, `oneOf` and
 * `anyOf` apply beside the other keywords of their schema (JSON Schema
 * 2020-12 Core, section 10.2), so a value has to satisfy those keywords
 * too. Each value is checked with the validator the server uses, for
 * twenty seeds, in `components.schemas` of one document.
 */

import { assertEquals } from "@std/assert";
import type { Schema } from "./types.ts";
import {
  RegistryResponseGenerator,
  SchemaRegistry,
} from "./schema-registry.ts";
import { TreeValidator } from "./tree-validator.ts";

/** The values generated for `S` with seeds 1 to 20. */
function generated(schemas: Record<string, Schema>): unknown[] {
  const registry = SchemaRegistry.fromSpec({ components: { schemas } });
  const values: unknown[] = [];
  for (let seed = 1; seed <= 20; seed++) {
    values.push(
      new RegistryResponseGenerator(registry, { seed })
        .generate("#/components/schemas/S"),
    );
  }
  return values;
}

/** The generated values of `S` that `S` rejects. */
function rejected(schemas: Record<string, Schema>): unknown[] {
  const registry = SchemaRegistry.fromSpec({ components: { schemas } });
  const ref: Schema = { $ref: "#/components/schemas/S" };
  return generated(schemas).filter((value) =>
    !new TreeValidator({ registry, direction: "response" })
      .validate(value, ref, "#", [])
      .valid
  );
}

Deno.test("properties and required beside allOf are generated", () => {
  // figshare.com Timeline: its own properties and required beside an allOf.
  assertEquals(
    rejected({
      S: {
        type: "object",
        allOf: [{ $ref: "#/components/schemas/Base" }],
        properties: { posted: { type: "string" } },
        required: ["posted", "firstOnline"],
      },
      Base: {
        type: "object",
        properties: { firstOnline: { type: "string" } },
      },
    }),
    [],
  );
});

Deno.test("properties and required beside oneOf and anyOf are generated", () => {
  for (const keyword of ["oneOf", "anyOf"]) {
    assertEquals(
      rejected({
        S: {
          type: "object",
          properties: { a: { type: "string" } },
          required: ["a"],
          [keyword]: [
            {
              properties: { b: { type: "integer", minimum: 1 } },
              required: ["b"],
            },
          ],
        },
      }),
      [],
      keyword,
    );
  }
});

Deno.test("keywords beside $ref are generated", () => {
  assertEquals(
    rejected({
      S: {
        $ref: "#/components/schemas/Base",
        properties: { extra: { type: "boolean" } },
        required: ["extra"],
      },
      Base: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
      },
    }),
    [],
  );
});

Deno.test("a property of several allOf members has the constraints of all", () => {
  assertEquals(
    rejected({
      S: {
        allOf: [
          {
            type: "object",
            properties: { n: { type: "integer", minimum: 50 } },
            required: ["n"],
          },
          { properties: { n: { maximum: 52 } } },
          { properties: { n: { enum: [51, 52, 53] } } },
        ],
      },
    }),
    [],
  );
});

Deno.test("the same reference twice in one value is no cycle", () => {
  // beezup.com: two members declare `links` with the same $ref.
  assertEquals(
    generated({
      S: {
        allOf: [
          {
            type: "object",
            properties: { links: { $ref: "#/components/schemas/Links" } },
            required: ["links"],
          },
          { properties: { links: { $ref: "#/components/schemas/Links" } } },
        ],
      },
      Links: {
        type: "object",
        properties: { self: { const: "/s" } },
        required: ["self"],
      },
    }).every((value) =>
      JSON.stringify(value) === JSON.stringify({ links: { self: "/s" } })
    ),
    true,
  );
});

Deno.test("an alternative is one the schemas beside it allow", () => {
  assertEquals(
    rejected({
      S: {
        type: "object",
        required: ["id"],
        properties: { id: { type: "string" } },
        oneOf: [{ type: "string" }, { type: "object" }],
      },
    }),
    [],
  );
});

Deno.test("an array whose items refer back to it ends instead of holding null", () => {
  assertEquals(
    rejected({
      S: {
        type: "object",
        required: ["children"],
        properties: {
          children: {
            type: "array",
            items: { $ref: "#/components/schemas/S" },
          },
        },
      },
    }),
    [],
  );
});

Deno.test("an allOf of one member, beside annotations, is answered by the member's example", () => {
  const thing = { id: "t-1" };
  assertEquals(
    generated({
      S: {
        description: "A thing",
        allOf: [{ $ref: "#/components/schemas/Thing" }],
      },
      Thing: {
        type: "object",
        properties: { id: { type: "string" } },
        example: thing,
      },
    }).every((value) => JSON.stringify(value) === JSON.stringify(thing)),
    true,
  );
});

Deno.test("a default of another type than the schema's is not the value", () => {
  // beezup.com: `type: boolean` with `default: "false"`.
  assertEquals(
    rejected({
      S: {
        type: "object",
        required: ["direct"],
        properties: { direct: { type: "boolean", default: "false" } },
      },
    }),
    [],
  );
});
