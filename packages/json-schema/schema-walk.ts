/**
 * Traversal of a schema and every schema inside it.
 *
 * The positions that hold schemas come from `KEYWORDS`. Nothing else is
 * looked into: an object under `const`, `default`, `examples`, an `x-`
 * extension or an unknown keyword is data, even when it has a `$ref`.
 *
 * The walk is a loop over an explicit stack, so the depth of a schema is
 * limited by memory, not by the call stack. Locations are `PathLink`s, so a
 * visit costs no path copy; a visitor that reports something builds the
 * path with `pathOf`.
 */

import { extendPath, isPlainObject, type PathLink } from "@steady/json-pointer";
import { KEYWORDS } from "./schema-keywords.ts";
import { isSchema, type Schema } from "./types.ts";

/**
 * Called for every object schema, parents before children. Return `false`
 * to skip the schemas below this one. The visitor may change the schema;
 * the walk reads its keywords after the visit returns.
 */
export type SchemaVisitor = (
  schema: SchemaNode,
  at: PathLink | null,
) => boolean | void;

/** A schema object, readable both as a `Schema` and by key. */
export type SchemaNode = Schema & Record<string, unknown>;

/** Whether `value` is a schema object (not a boolean schema). */
export function isSchemaNode(value: unknown): value is SchemaNode {
  return isPlainObject(value) && isSchema(value);
}

interface Pending {
  schema: SchemaNode;
  at: PathLink | null;
}

/**
 * Visit `root` and every object schema below it, in document order.
 * Boolean schemas have nothing below them and are not visited. A keyword
 * whose value does not have the type its kind requires is skipped.
 */
export function walkSchema(
  root: unknown,
  at: PathLink | null,
  visit: SchemaVisitor,
): void {
  if (!isSchemaNode(root)) return;
  const pending: Pending[] = [{ schema: root, at }];
  const children: Pending[] = [];

  for (let item = pending.pop(); item !== undefined; item = pending.pop()) {
    if (visit(item.schema, item.at) === false) continue;
    collectSubschemas(item.schema, item.at, children);
    // Reversed, so that the stack pops them in document order.
    for (let i = children.length - 1; i >= 0; i--) {
      const child = children[i];
      if (child !== undefined) pending.push(child);
    }
    children.length = 0;
  }
}

/** Append the object schemas directly below `schema` to `out`. */
function collectSubschemas(
  schema: SchemaNode,
  at: PathLink | null,
  out: Pending[],
): void {
  for (const key of Object.keys(schema)) {
    const keyword = KEYWORDS.get(key);
    if (keyword === undefined || keyword.kind === "value") continue;
    const value = schema[key];
    const where = extendPath(at, key);
    switch (keyword.kind) {
      case "schema":
        if (isSchemaNode(value)) out.push({ schema: value, at: where });
        break;
      case "schemas":
        if (Array.isArray(value)) collectList(value, where, out);
        break;
      case "schemaOrSchemas":
        if (Array.isArray(value)) collectList(value, where, out);
        else if (isSchemaNode(value)) out.push({ schema: value, at: where });
        break;
      case "schemaMap":
        if (isPlainObject(value)) {
          for (const name of Object.keys(value)) {
            const entry = value[name];
            if (isSchemaNode(entry)) {
              out.push({ schema: entry, at: extendPath(where, name) });
            }
          }
        }
        break;
    }
  }
}

function collectList(
  list: readonly unknown[],
  at: PathLink,
  out: Pending[],
): void {
  for (let i = 0; i < list.length; i++) {
    const entry = list[i];
    if (isSchemaNode(entry)) {
      out.push({ schema: entry, at: extendPath(at, String(i)) });
    }
  }
}
