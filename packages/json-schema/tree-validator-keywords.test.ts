/**
 * TreeValidator on the applicator and validation keywords of JSON Schema
 * 2020-12 that are about which items and properties a value has:
 * `prefixItems` and `items`, `contains` with `minContains` and
 * `maxContains`, `dependentRequired`, `propertyNames`, and
 * `unevaluatedProperties` / `unevaluatedItems` (2020-12 Core, sections
 * 10.3 and 11; Validation, section 6.4 and 6.5).
 *
 * `unevaluated*` see what the schemas applied to the same value evaluated:
 * `properties`, `additionalProperties`, `prefixItems`, `items`, `contains`,
 * through `$ref`, `allOf`, `anyOf` and `oneOf`. Where a keyword the
 * validator does not evaluate applies (`patternProperties`, `if`/`then`/
 * `else`, `dependentSchemas`, `$dynamicRef`), any property or item may be
 * evaluated by it, so none is called unevaluated.
 */

import { assertEquals } from "@std/assert";
import type { Schema } from "./types.ts";
import { SchemaRegistry } from "./schema-registry.ts";
import { TreeValidator, type ValidationNode } from "./tree-validator.ts";

function validate(schema: Schema, data: unknown): ValidationNode {
  return new TreeValidator({ registry: SchemaRegistry.fromSpec(schema) })
    .validate(data, schema, "#", ["body"]);
}

/** The leaves of a tree, depth first. */
function leaves(node: ValidationNode): ValidationNode[] {
  if (node.children === undefined || node.children.length === 0) {
    return node.valid ? [] : [node];
  }
  return node.children.flatMap(leaves);
}

/** keyword and data path of every leaf. */
function found(schema: Schema, data: unknown): string[] {
  return leaves(validate(schema, data)).map((leaf) =>
    `${leaf.keyword} ${leaf.path.join(".")}`
  );
}

Deno.test("items applies to the items after prefixItems", () => {
  const schema: Schema = {
    prefixItems: [{ type: "string" }],
    items: { type: "integer" },
  };
  assertEquals(found(schema, ["x", 2, 3]), []);
  assertEquals(found(schema, ["x", "y"]), ["type body.1"]);
  assertEquals(found(schema, [1]), ["type body.0"]);
});

Deno.test("items: false allows no item after prefixItems", () => {
  const schema: Schema = { prefixItems: [{}, {}], items: false };
  assertEquals(found(schema, [1, 2]), []);
  const [leaf] = leaves(validate(schema, [1, 2, 3, 4]));
  assertEquals(leaf?.keyword, "items");
  assertEquals(leaf?.path, ["body"]);
  assertEquals(leaf?.expected, 2);
  assertEquals(leaf?.actual, 4);
  assertEquals(
    leaf?.message,
    "Array has 4 items. The schema allows at most 2 (items: false)",
  );
  assertEquals(found({ items: false }, []), []);
  assertEquals(found({ items: false }, [1]), ["items body"]);
});

Deno.test("a false schema in prefixItems rejects an item at its position", () => {
  const schema: Schema = { prefixItems: [true, false] };
  assertEquals(found(schema, [1]), []);
  assertEquals(found(schema, [1, 2]), ["false body.1"]);
});

Deno.test("contains: at least minContains items match, at most maxContains", () => {
  const contains: Schema = { contains: { type: "integer" } };
  assertEquals(found(contains, [1, "x"]), []);
  assertEquals(found(contains, ["x"]), ["contains body"]);
  assertEquals(found(contains, []), ["contains body"]);
  const [leaf] = leaves(validate(contains, ["x", "y"]));
  assertEquals(leaf?.expected, 1);
  assertEquals(leaf?.actual, 0);
  assertEquals(
    leaf?.message,
    "Array has 0 items that match contains. At least 1 must",
  );

  const bounded: Schema = {
    contains: { type: "integer" },
    minContains: 2,
    maxContains: 3,
  };
  assertEquals(found(bounded, [1, 2, "x"]), []);
  assertEquals(found(bounded, [1, "x"]), ["minContains body"]);
  assertEquals(found(bounded, [1, 2, 3, 4]), ["maxContains body"]);
  const [most] = leaves(validate(bounded, [1, 2, 3, 4]));
  assertEquals(
    most?.message,
    "Array has 4 items that match contains. At most 3 may",
  );

  assertEquals(found({ contains: {}, minContains: 0 }, []), []);
  assertEquals(found({ minContains: 5 }, []), [], "no contains, no bound");
  assertEquals(found({ contains: false }, [1]), ["contains body"]);
});

Deno.test("dependentRequired: a property requires others when present", () => {
  const schema: Schema = {
    type: "object",
    properties: { card: { type: "string" }, cvv: { type: "string" } },
    dependentRequired: { card: ["cvv"] },
  };
  assertEquals(found(schema, {}), []);
  assertEquals(found(schema, { card: "x", cvv: "1" }), []);
  const [leaf] = leaves(validate(schema, { card: "x" }));
  assertEquals(leaf?.keyword, "dependentRequired");
  assertEquals(leaf?.path, ["body"]);
  assertEquals(leaf?.field, "cvv");
  assertEquals(leaf?.dependsOn, "card");
  assertEquals(
    leaf?.message,
    'Missing property "cvv", required when "card" is present',
  );
});

Deno.test("dependentRequired: in the value of an optional property, the leaf says so", () => {
  const schema: Schema = {
    type: "object",
    properties: {
      payment: { type: "object", dependentRequired: { card: ["cvv"] } },
    },
  };
  const [leaf] = leaves(validate(schema, { payment: { card: "x" } }));
  assertEquals(leaf?.keyword, "dependentRequired");
  assertEquals(leaf?.optionalProperty, "payment");

  const required: Schema = { ...schema, required: ["payment"] };
  const [inRequired] = leaves(validate(required, { payment: { card: "x" } }));
  assertEquals(inRequired?.optionalProperty, undefined);
});

Deno.test("dependentRequired: in a request, a readOnly dependent is not required", () => {
  const schema: Schema = {
    type: "object",
    properties: { card: {}, issued: { readOnly: true } },
    dependentRequired: { card: ["issued"] },
  };
  const tree = new TreeValidator({ direction: "request" }).validate(
    { card: "x" },
    schema,
    "#",
    ["body"],
  );
  assertEquals(tree.valid, true);
});

Deno.test("propertyNames: every property name is valid against its schema", () => {
  const schema: Schema = { propertyNames: { maxLength: 3 } };
  assertEquals(found(schema, { abc: 1 }), []);
  const [leaf] = leaves(validate(schema, { abc: 1, abcd: 2 }));
  assertEquals(leaf?.keyword, "propertyNames");
  assertEquals(leaf?.path, ["body"]);
  assertEquals(leaf?.field, "abcd");
  assertEquals(leaf?.actual, "abcd");
  assertEquals(
    leaf?.message,
    'Property name "abcd" is not allowed by propertyNames: longer than 3 characters',
  );

  const names = (schema: Schema, data: unknown) =>
    leaves(validate(schema, data)).map((leaf) => leaf.message);
  assertEquals(names({ propertyNames: { enum: ["a", "b"] } }, { c: 1 }), [
    'Property name "c" is not allowed by propertyNames: not one of ["a","b"]',
  ]);
  assertEquals(names({ propertyNames: false }, { a: 1 }), [
    'Property name "a" is not allowed by propertyNames: no property name is allowed',
  ]);
  assertEquals(
    found({ propertyNames: { pattern: "^[a-z]+$" } }, { A1: 1 }),
    [],
    "pattern is not evaluated",
  );
});

Deno.test("unevaluatedProperties: false closes an object composed with allOf", () => {
  const schema: Schema = {
    allOf: [
      { properties: { a: { type: "integer" } } },
      { properties: { b: { type: "integer" } } },
    ],
    unevaluatedProperties: false,
  };
  assertEquals(found(schema, { a: 1, b: 2 }), []);
  const [leaf] = leaves(validate(schema, { a: 1, c: 3 }));
  assertEquals(leaf?.keyword, "unevaluatedProperties");
  assertEquals(leaf?.path, ["body"]);
  assertEquals(leaf?.field, "c");
  assertEquals(leaf?.expected, false);
});

Deno.test("unevaluatedProperties sees what $ref beside it evaluated", () => {
  const schema: Schema = {
    $defs: { A: { properties: { a: {} } } },
    $ref: "#/$defs/A",
    properties: { b: {} },
    unevaluatedProperties: false,
  };
  assertEquals(found(schema, { a: 1, b: 2 }), []);
  assertEquals(found(schema, { a: 1, c: 3 }), ["unevaluatedProperties body"]);
});

Deno.test("unevaluatedProperties in a referenced schema does not see what is beside the $ref", () => {
  const schema: Schema = {
    $defs: { A: { unevaluatedProperties: false } },
    $ref: "#/$defs/A",
    properties: { a: {} },
  };
  assertEquals(found(schema, { a: 1 }), ["unevaluatedProperties body"]);
});

Deno.test("unevaluatedProperties: a variant that fails evaluates nothing, when another matches", () => {
  const schema: Schema = {
    anyOf: [
      { properties: { a: { const: 1 } }, required: ["a"] },
      { properties: { b: {} }, required: ["b"] },
    ],
    unevaluatedProperties: false,
  };
  assertEquals(found(schema, { a: 1, b: 1 }), []);
  assertEquals(found(schema, { a: 2, b: 1 }), ["unevaluatedProperties body"]);

  const oneOf: Schema = {
    oneOf: [
      { properties: { a: { const: 1 } }, required: ["a"] },
      { properties: { b: {} }, required: ["b"] },
    ],
    unevaluatedProperties: false,
  };
  assertEquals(found(oneOf, { a: 2, b: 1 }), ["unevaluatedProperties body"]);
});

Deno.test("unevaluatedProperties: when no variant matches, the composition is the error", () => {
  // Which variant was meant is not known. Calling the properties of every
  // variant unknown would add an error per property to the one that
  // matters.
  const schema: Schema = {
    anyOf: [
      { properties: { a: { type: "integer" } }, required: ["a"] },
      { properties: { b: { type: "integer" } }, required: ["b"] },
    ],
    unevaluatedProperties: false,
  };
  const tree = validate(schema, { a: "x" });
  assertEquals(tree.valid, false);
  assertEquals(tree.children?.map((child) => child.keyword), ["anyOf"]);
});

Deno.test("unevaluatedProperties: a keyword that is not evaluated may evaluate any property", () => {
  const conditional: Schema = {
    if: { properties: { kind: { const: "card" } } },
    then: { properties: { number: {} } },
    properties: { kind: {} },
    unevaluatedProperties: false,
  };
  assertEquals(found(conditional, { kind: "card", number: "4" }), []);
  assertEquals(
    found({
      dependentSchemas: { a: { properties: { b: {} } } },
      unevaluatedProperties: false,
    }, { a: 1, b: 2 }),
    [],
  );
  assertEquals(
    found({
      patternProperties: { "^x-": {} },
      unevaluatedProperties: false,
    }, { "x-a": 1 }),
    [],
  );
  assertEquals(
    found({ allOf: [{ if: {} }], unevaluatedProperties: false }, { a: 1 }),
    [],
    "in a subschema too",
  );
  assertEquals(
    found({
      $ref: "https://example.com/elsewhere.json",
      unevaluatedProperties: false,
    }, { a: 1 }),
    [],
    "a reference to another document is not followed",
  );
});

Deno.test("unevaluatedProperties as a schema applies to each unevaluated property", () => {
  const schema: Schema = {
    properties: { a: {} },
    unevaluatedProperties: { type: "string" },
  };
  assertEquals(found(schema, { a: 1, b: "x" }), []);
  assertEquals(found(schema, { a: 1, b: 2 }), ["type body.b"]);
});

Deno.test("unevaluatedProperties: nested and cousin schemas", () => {
  // A nested unevaluatedProperties evaluates every property.
  assertEquals(
    found({
      allOf: [{ unevaluatedProperties: true }],
      unevaluatedProperties: false,
    }, { a: 1 }),
    [],
  );
  // A sibling subschema is not seen.
  assertEquals(
    found({
      allOf: [{ properties: { a: true } }, { unevaluatedProperties: false }],
    }, { a: 1 }),
    ["unevaluatedProperties body"],
  );
  // Only the same value counts: b of the outer object is not evaluated by
  // the properties of its child.
  assertEquals(
    found({
      properties: { child: { properties: { b: {} } } },
      unevaluatedProperties: false,
    }, { child: { b: 1 }, b: 2 }),
    ["unevaluatedProperties body"],
  );
});

Deno.test("unevaluatedItems: what prefixItems, items and contains evaluated", () => {
  const tuple: Schema = {
    prefixItems: [{ type: "string" }],
    unevaluatedItems: false,
  };
  assertEquals(found(tuple, ["a"]), []);
  const [leaf] = leaves(validate(tuple, ["a", "b", "c"]));
  assertEquals(leaf?.keyword, "unevaluatedItems");
  assertEquals(leaf?.path, ["body"]);
  assertEquals(leaf?.actual, [1, 2]);
  assertEquals(
    leaf?.message,
    "Items at 1, 2 are not evaluated by any schema, and unevaluatedItems is false",
  );

  assertEquals(
    found({ allOf: [{ prefixItems: [{}] }], unevaluatedItems: false }, [1]),
    [],
  );
  assertEquals(
    found({ allOf: [{ items: {} }], unevaluatedItems: false }, [1, 2]),
    [],
  );
  const contains: Schema = {
    contains: { type: "string" },
    unevaluatedItems: { type: "integer" },
  };
  assertEquals(found(contains, ["a", 1]), []);
  assertEquals(found(contains, ["a", true]), ["type body.1"]);
  assertEquals(
    found({ if: {}, unevaluatedItems: false }, [1]),
    [],
    "a conditional may evaluate any item",
  );
});

Deno.test("allOf: a closing leaf about a property another member evaluates is marked", () => {
  const schema: Schema = {
    $defs: { Base: { properties: { a: {} } } },
    allOf: [
      { $ref: "#/$defs/Base" },
      { properties: { b: {} }, additionalProperties: false },
    ],
  };
  const marked = leaves(validate(schema, { a: 1, b: 2, c: 3 })).map((leaf) =>
    `${leaf.keyword} ${leaf.field} ${leaf.evaluatedBySibling === true}`
  );
  assertEquals(marked, [
    "additionalProperties a true",
    "additionalProperties c false",
  ]);
  assertEquals(found(schema, { b: 2 }), []);
});
