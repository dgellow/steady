/**
 * Shape of a schema as it comes out of a parser.
 *
 * `Schema` declares the type of every keyword: `allOf` is an array of
 * schemas, `required` an array of strings, `pattern` a string. A parsed
 * document promises none of that. `allOf: 5` is valid JSON.
 *
 * `normalizeSchemaShape` is the boundary between the two. It checks every
 * keyword the code reads, in the schema and in all schemas below it. A
 * keyword of the wrong type is reported and removed, which makes it absent:
 * the one state every reader already handles. After it has run, the value
 * really is a `Schema`, and readers do not need to check again.
 *
 * Removing is deliberate. A keyword that cannot be read states no
 * constraint; dropping it keeps the rest of the schema usable, and the
 * report tells the author exactly what was dropped.
 */

import {
  extendPath,
  isPlainObject,
  linkPath,
  type PathLink,
  pathOf,
  type PointerPath,
} from "@steady/json-pointer";
import { KEYWORDS } from "./schema-keywords.ts";
import { type SchemaNode, walkSchema } from "./schema-walk.ts";

/** A value that does not have the type its position requires. */
export interface ShapeProblem {
  /** Where the value is. */
  path: PointerPath;
  /** What the position requires, e.g. "an array of schemas". */
  expected: string;
  /** What was found, e.g. "number". */
  actual: string;
  /**
   * Set when "expected X, found Y" does not describe the problem: the full
   * sentence to show instead.
   */
  message?: string;
}

export type ReportShapeProblem = (problem: ShapeProblem) => void;

/** JSON type name of a value, for messages. */
export function describeJsonType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

const isSchemaValue = (v: unknown) =>
  typeof v === "boolean" || isPlainObject(v);

/**
 * Check the schema held by `holder[key]` and every schema below it.
 *
 * A value that is not a schema (an object or a boolean) is reported and
 * removed from the holder. Returns whether a schema is left at the position.
 * Which keywords hold schemas and which values a keyword accepts come from
 * `KEYWORDS`; the schemas below are reached by `walkSchema`, which reads
 * each schema after it has been checked here.
 */
export function normalizeSchemaShape(
  holder: Record<string, unknown>,
  key: string,
  path: PointerPath,
  report: ReportShapeProblem,
): boolean {
  const start = linkPath(path);
  if (!keepSchema(holder, key, start, report)) return false;
  // Lists with entries that are not schemas are compacted only after the
  // walk, so that every reported position is the one in the document.
  const lists = new Set<unknown[]>();
  walkSchema(holder[key], start, (schema, at) => {
    normalizeKeywords(schema, at, report, lists);
  });
  for (const list of lists) removeNonSchemas(list);
  return true;
}

/**
 * Report and remove the keywords of `schema` whose values do not have the
 * type their keyword requires, and the entries of schema lists and maps
 * that are not schemas.
 */
function normalizeKeywords(
  schema: SchemaNode,
  at: PathLink | null,
  report: ReportShapeProblem,
  lists: Set<unknown[]>,
): void {
  for (const name of Object.keys(schema)) {
    const keyword = KEYWORDS.get(name);
    if (keyword === undefined) continue;
    const value = schema[name];
    const location = extendPath(at, name);
    switch (keyword.kind) {
      case "value":
        if (keyword.rule !== undefined && !keyword.rule.check(value)) {
          report({
            path: pathOf(location),
            expected: keyword.rule.expected,
            actual: describeJsonType(value),
          });
          delete schema[name];
        }
        break;
      case "schema":
        keepSchema(schema, name, location, report);
        break;
      case "schemaOrSchemas":
        // `items` is one schema, or an array of them in drafts before
        // 2020-12.
        if (Array.isArray(value)) {
          reportNonSchemas(value, location, report, lists);
        } else keepSchema(schema, name, location, report);
        break;
      case "schemas":
        if (Array.isArray(value)) {
          reportNonSchemas(value, location, report, lists);
        } else {
          report({
            path: pathOf(location),
            expected: "an array of schemas",
            actual: describeJsonType(value),
          });
          delete schema[name];
        }
        break;
      case "schemaMap":
        if (isPlainObject(value)) {
          for (const entry of Object.keys(value)) {
            keepSchema(value, entry, extendPath(location, entry), report);
          }
        } else {
          report({
            path: pathOf(location),
            expected: "an object of schemas",
            actual: describeJsonType(value),
          });
          delete schema[name];
        }
        break;
    }
  }
}

/** Report and remove `holder[key]` unless it is an object or a boolean. */
function keepSchema(
  holder: Record<string, unknown>,
  key: string,
  at: PathLink | null,
  report: ReportShapeProblem,
): boolean {
  const value = holder[key];
  if (isSchemaValue(value)) return true;
  report({
    path: pathOf(at),
    expected: "a schema (an object or a boolean)",
    actual: describeJsonType(value),
  });
  delete holder[key];
  return false;
}

/**
 * Report the entries of `list` that are not schemas, at their position in
 * the document, and note the list for `removeNonSchemas`.
 */
function reportNonSchemas(
  list: unknown[],
  at: PathLink,
  report: ReportShapeProblem,
  lists: Set<unknown[]>,
): void {
  for (let i = 0; i < list.length; i++) {
    const entry = list[i];
    if (isSchemaValue(entry)) continue;
    report({
      path: pathOf(extendPath(at, String(i))),
      expected: "a schema (an object or a boolean)",
      actual: describeJsonType(entry),
    });
    lists.add(list);
  }
}

/** Remove the entries of `list` that are not schemas, keeping the order. */
function removeNonSchemas(list: unknown[]): void {
  let write = 0;
  for (let read = 0; read < list.length; read++) {
    const entry = list[read];
    if (isSchemaValue(entry)) list[write++] = entry;
  }
  list.length = write;
}
