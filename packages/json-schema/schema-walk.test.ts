import { assertEquals } from "@std/assert";
import {
  formatFragmentPointer,
  linkPath,
  pathOf,
  ROOT,
} from "@steady/json-pointer";
import { walkSchema } from "./schema-walk.ts";
import { KEYWORDS } from "./schema-keywords.ts";

/** Pointers of every schema object `walkSchema` visits, in visit order. */
function visited(schema: unknown, base: string[] = []): string[] {
  const out: string[] = [];
  walkSchema(schema, linkPath(base), (_schema, at) => {
    out.push(formatFragmentPointer(pathOf(at)));
  });
  return out;
}

Deno.test("walkSchema: visits every subschema position, in document order", () => {
  const schema = {
    properties: { a: {}, b: { items: {} } },
    patternProperties: { "^x": {} },
    additionalProperties: {},
    unevaluatedProperties: {},
    propertyNames: {},
    dependentSchemas: { a: {} },
    items: {},
    prefixItems: [{}, {}],
    unevaluatedItems: {},
    contains: {},
    allOf: [{}],
    anyOf: [{}],
    oneOf: [{}],
    not: {},
    if: {},
    then: {},
    else: {},
    $defs: { d: {} },
    definitions: { e: {} },
    contentSchema: {},
  };
  assertEquals(visited(schema), [
    "#",
    "#/properties/a",
    "#/properties/b",
    "#/properties/b/items",
    "#/patternProperties/^x",
    "#/additionalProperties",
    "#/unevaluatedProperties",
    "#/propertyNames",
    "#/dependentSchemas/a",
    "#/items",
    "#/prefixItems/0",
    "#/prefixItems/1",
    "#/unevaluatedItems",
    "#/contains",
    "#/allOf/0",
    "#/anyOf/0",
    "#/oneOf/0",
    "#/not",
    "#/if",
    "#/then",
    "#/else",
    "#/$defs/d",
    "#/definitions/e",
    "#/contentSchema",
  ]);
});

Deno.test("walkSchema: items as an array of schemas (drafts before 2020-12)", () => {
  assertEquals(visited({ items: [{}, { type: "string" }] }), [
    "#",
    "#/items/0",
    "#/items/1",
  ]);
});

Deno.test("walkSchema: literal data is never looked into", () => {
  // Objects under these keywords are values, even when they look like
  // schemas or references.
  const looksLikeASchema = { $ref: "#/nope", properties: { a: {} } };
  const schema = {
    const: looksLikeASchema,
    enum: [looksLikeASchema],
    default: looksLikeASchema,
    examples: [looksLikeASchema],
    example: looksLikeASchema,
    "x-vendor": looksLikeASchema,
    unknownKeyword: looksLikeASchema,
    discriminator: { propertyName: "kind", mapping: { a: "#/x" } },
    xml: { name: "a" },
    externalDocs: { url: "https://example.com" },
  };
  assertEquals(visited(schema), ["#"]);
});

Deno.test("walkSchema: boolean schemas are not visited, and not descended", () => {
  assertEquals(visited({ properties: { a: true, b: false }, not: false }), [
    "#",
  ]);
  assertEquals(visited(true), []);
});

Deno.test("walkSchema: values of the wrong type are skipped, not visited", () => {
  const schema = {
    properties: [{}],
    allOf: { a: {} },
    items: 5,
    not: "x",
    $defs: { ok: {}, bad: 5 },
  };
  assertEquals(visited(schema), ["#", "#/$defs/ok"]);
});

Deno.test("walkSchema: a property named like a keyword is a property", () => {
  assertEquals(
    visited({ properties: { default: {}, enum: {}, const: {} } }),
    ["#", "#/properties/default", "#/properties/enum", "#/properties/const"],
  );
});

Deno.test("walkSchema: positions continue from the given base", () => {
  assertEquals(visited({ items: {} }, ["components", "schemas", "A"]), [
    "#/components/schemas/A",
    "#/components/schemas/A/items",
  ]);
});

Deno.test("walkSchema: the visitor can stop the descent below a schema", () => {
  const out: string[] = [];
  walkSchema(
    { properties: { a: { items: {} } }, not: {} },
    ROOT,
    (schema, at) => {
      out.push(formatFragmentPointer(pathOf(at)));
      return schema.items === undefined;
    },
  );
  assertEquals(out, ["#", "#/properties/a", "#/not"]);
});

Deno.test("walkSchema: depth does not use the call stack", () => {
  let schema: Record<string, unknown> = {};
  const root = schema;
  for (let i = 0; i < 100_000; i++) {
    const next = {};
    schema.items = next;
    schema = next;
  }
  let count = 0;
  walkSchema(root, ROOT, () => {
    count++;
  });
  assertEquals(count, 100_001);
});

Deno.test("KEYWORDS: every keyword is one kind", () => {
  const kinds = new Set([...KEYWORDS.values()].map((k) => k.kind));
  assertEquals(
    [...kinds].sort(),
    ["schema", "schemaMap", "schemaOrSchemas", "schemas", "value"],
  );
});
