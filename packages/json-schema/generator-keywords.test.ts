/**
 * Generated values satisfy the keywords about which items and properties
 * a value has: `dependentRequired`, `contains` with `minContains`, and
 * `minItems` where no `items` says what the items are. Each value is
 * checked with the validator the server uses, for twenty seeds.
 */

import { assertEquals } from "@std/assert";
import type { Schema } from "./types.ts";
import {
  RegistryResponseGenerator,
  SchemaRegistry,
} from "./schema-registry.ts";
import { TreeValidator } from "./tree-validator.ts";

/** The values of twenty seeds that the schema rejects. */
function rejected(schema: Schema): unknown[] {
  const document = { components: { schemas: { S: schema } } };
  const registry = SchemaRegistry.fromSpec(document);
  const ref: Schema = { $ref: "#/components/schemas/S" };
  const invalid: unknown[] = [];
  for (let seed = 1; seed <= 20; seed++) {
    const value = new RegistryResponseGenerator(registry, { seed })
      .generateFromSchema(ref);
    const tree = new TreeValidator({ registry }).validate(
      value,
      ref,
      "#",
      ["body"],
    );
    if (!tree.valid) invalid.push(value);
  }
  return invalid;
}

Deno.test("a property dependentRequired requires is generated with the one that requires it", () => {
  assertEquals(
    rejected({
      type: "object",
      required: ["card"],
      properties: {
        card: { type: "string" },
        cvv: { type: "string" },
        expiry: { type: "string" },
      },
      dependentRequired: { card: ["cvv"], cvv: ["expiry"] },
    }),
    [],
  );
});

Deno.test("contains: minContains items match", () => {
  assertEquals(
    rejected({
      type: "array",
      minItems: 1,
      items: { type: "integer" },
      contains: { const: 5 },
    }),
    [],
  );
  assertEquals(
    rejected({
      type: "array",
      items: { type: "string" },
      contains: { type: "string", minLength: 3 },
      minContains: 2,
    }),
    [],
  );
  assertEquals(
    rejected({
      type: "array",
      prefixItems: [{ type: "boolean" }],
      contains: { type: "string" },
    }),
    [],
    "after the prefix",
  );
});

Deno.test("minItems is met where no items keyword says what the items are", () => {
  assertEquals(
    rejected({
      type: "array",
      minItems: 2,
      prefixItems: [{ type: "string" }],
      unevaluatedItems: { type: "integer" },
    }),
    [],
  );
  assertEquals(rejected({ type: "array", minItems: 2 }), []);
  assertEquals(
    rejected({
      type: "array",
      minItems: 3,
      prefixItems: [{ type: "string" }],
    }),
    [],
  );
});

Deno.test("items: false and unevaluatedItems: false cap the array at its prefix", () => {
  assertEquals(
    rejected({
      type: "array",
      prefixItems: [{ type: "string" }],
      items: false,
    }),
    [],
  );
  assertEquals(
    rejected({
      type: "array",
      prefixItems: [{ type: "string" }],
      unevaluatedItems: false,
    }),
    [],
  );
});
