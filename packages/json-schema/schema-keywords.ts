/**
 * What each schema keyword holds, as data.
 *
 * Every piece of code that has to know where the schemas inside a schema
 * are (shape checks, traversal, startup analysis) reads this table, so they
 * cannot disagree. A keyword that is not in the table is an annotation: its
 * value is data, never looked into, whatever it contains. So are the
 * literal keywords (`const`, `enum`, `default`, `examples`, `example`): an
 * object under them that looks like a schema or a `$ref` is a value.
 *
 * The table covers JSON Schema 2020-12, the keywords of the OpenAPI 3.0
 * Schema Object, and `definitions` and array-valued `items` from earlier
 * drafts, which specs still use.
 */

import { isPlainObject } from "@steady/json-pointer";

/** A check of a keyword's value, with what the value should be. */
export interface ValueRule {
  readonly check: (value: unknown) => boolean;
  /** For messages, e.g. "an array of strings". */
  readonly expected: string;
}

export type Keyword =
  /** Data. Checked when there is a rule, never looked into. */
  | { readonly kind: "value"; readonly rule?: ValueRule }
  /** One schema. */
  | { readonly kind: "schema" }
  /** An array of schemas. */
  | { readonly kind: "schemas" }
  /** An object whose values are schemas. */
  | { readonly kind: "schemaMap" }
  /** One schema, or an array of schemas (`items` before 2020-12). */
  | { readonly kind: "schemaOrSchemas" };

const isString = (v: unknown) => typeof v === "string";
const isNumber = (v: unknown) => typeof v === "number" && Number.isFinite(v);
const isBoolean = (v: unknown) => typeof v === "boolean";
const isCount = (v: unknown) =>
  typeof v === "number" && Number.isInteger(v) && v >= 0;
const isArray = (v: unknown) => Array.isArray(v);
const isStringArray = (v: unknown) => Array.isArray(v) && v.every(isString);

const value = (check: ValueRule["check"], expected: string): Keyword => ({
  kind: "value",
  rule: { check, expected },
});
const literal: Keyword = { kind: "value" };
const schema: Keyword = { kind: "schema" };
const schemas: Keyword = { kind: "schemas" };
const schemaMap: Keyword = { kind: "schemaMap" };

const STRING = value(isString, "a string");
const NUMBER = value(isNumber, "a number");
const BOOLEAN = value(isBoolean, "a boolean");
const COUNT = value(isCount, "a non-negative integer");

export const KEYWORDS: ReadonlyMap<string, Keyword> = new Map<
  string,
  Keyword
>([
  // Identifiers and references
  ["$ref", STRING],
  ["$id", STRING],
  ["$anchor", STRING],

  // Any instance
  [
    "type",
    value(
      (v) => isString(v) || isStringArray(v),
      "a string or an array of strings",
    ),
  ],
  ["enum", value(isArray, "an array")],
  ["const", literal],

  // Numbers
  ["multipleOf", NUMBER],
  ["maximum", NUMBER],
  ["minimum", NUMBER],
  // A boolean in OpenAPI 3.0, a number in 3.1.
  [
    "exclusiveMaximum",
    value((v) => isNumber(v) || isBoolean(v), "a number or a boolean"),
  ],
  [
    "exclusiveMinimum",
    value((v) => isNumber(v) || isBoolean(v), "a number or a boolean"),
  ],

  // Strings
  ["maxLength", COUNT],
  ["minLength", COUNT],
  ["pattern", STRING],
  ["format", STRING],
  ["contentSchema", schema],

  // Arrays
  ["items", { kind: "schemaOrSchemas" }],
  ["prefixItems", schemas],
  ["unevaluatedItems", schema],
  ["contains", schema],
  ["maxItems", COUNT],
  ["minItems", COUNT],
  ["maxContains", COUNT],
  ["minContains", COUNT],
  ["uniqueItems", BOOLEAN],

  // Objects
  ["properties", schemaMap],
  ["patternProperties", schemaMap],
  ["additionalProperties", schema],
  ["unevaluatedProperties", schema],
  ["propertyNames", schema],
  ["maxProperties", COUNT],
  ["minProperties", COUNT],
  ["required", value(isStringArray, "an array of strings")],
  [
    "dependentRequired",
    value(
      (v) => isPlainObject(v) && Object.values(v).every(isStringArray),
      "an object of arrays of strings",
    ),
  ],
  ["dependentSchemas", schemaMap],

  // Composition and conditionals
  ["allOf", schemas],
  ["anyOf", schemas],
  ["oneOf", schemas],
  ["not", schema],
  ["if", schema],
  ["then", schema],
  ["else", schema],

  // Definitions
  ["$defs", schemaMap],
  ["definitions", schemaMap],

  // Annotations
  ["default", literal],
  ["examples", value(isArray, "an array")],
  ["readOnly", BOOLEAN],
  ["writeOnly", BOOLEAN],
  ["deprecated", BOOLEAN],

  // OpenAPI
  ["nullable", BOOLEAN],
  ["example", literal],
  [
    "discriminator",
    value(
      (v) =>
        isPlainObject(v) && typeof v.propertyName === "string" &&
        (v.mapping === undefined ||
          (isPlainObject(v.mapping) &&
            Object.values(v.mapping).every(isString))),
      "an object with a string propertyName and an optional mapping of strings",
    ),
  ],
]);
