/**
 * Traversal of an OpenAPI document along `DOCUMENT_MODEL`.
 *
 * The walk knows what each value is from its position: an OpenAPI object of
 * a given kind, a Reference Object standing in for one, a schema, or data.
 * It reports objects, references and schemas, and never looks into data.
 * A `$ref` key inside an example, a default or an extension is therefore
 * never taken for a reference.
 *
 * A value whose type does not fit its position is skipped. The walk does
 * not report it; `normalizeSpecShape` does.
 *
 * In OpenAPI 3.0 a schema that holds `$ref` is a Reference Object: "This
 * object cannot be extended with additional properties and any properties
 * added SHALL be ignored." The walk reports the reference and does not look
 * at the other keys. In 3.1 a schema is a JSON Schema 2020-12 schema, where
 * keywords beside `$ref` apply, and the walk visits them.
 *
 * The walk is a loop over an explicit stack, in document order. Locations
 * are `PathLink`s: a visitor that reports builds the path with `pathOf`.
 */

import { extendPath, isPlainObject, type PathLink } from "@steady/json-pointer";
import { type SchemaNode, walkSchema } from "@steady/json-schema";
import {
  type Field,
  fieldOf,
  type ObjectKind,
  type ReferenceTarget,
} from "./document-model.ts";

type Node = Record<string, unknown>;

/** What holds a value: an object, or an array for a list entry. */
export type Holder = Node | unknown[];

export interface DocumentVisitor {
  /**
   * An OpenAPI object of `kind`, held at `holder[key]` (null for the root).
   * Return `false` to skip what is below it. The visitor may change the
   * object, or remove it from its holder and return `false`: the walk reads
   * its fields after the visit returns.
   */
  object?(
    node: Node,
    kind: ObjectKind,
    at: PathLink | null,
    holder: Holder | null,
    key: string,
  ): boolean | void;
  /**
   * A reference: a Reference Object, the `$ref` of a Path Item, or the
   * `$ref` of a schema. `at` is the location of the object that holds the
   * `$ref`, and `holder` is that object.
   */
  reference?(
    ref: string,
    to: ReferenceTarget,
    at: PathLink | null,
    holder: Node,
  ): void;
  /** A schema object, at an OpenAPI position or inside another schema. */
  schema?(schema: SchemaNode, at: PathLink | null): boolean | void;
}

type Pending =
  | {
    type: "object";
    node: Node;
    kind: ObjectKind;
    at: PathLink | null;
    holder: Holder | null;
    key: string;
  }
  | { type: "schema"; node: unknown; at: PathLink }
  | {
    type: "reference";
    ref: string;
    to: ReferenceTarget;
    at: PathLink | null;
    holder: Node;
  };

/** Walk `document`, an OpenAPI Object, calling `visitor` in document order. */
export function walkDocument(
  document: unknown,
  visitor: DocumentVisitor,
): void {
  if (!isPlainObject(document)) return;
  const refsReplaceSchemas = isOpenApi30(document);
  const wantsSchemas = visitor.schema !== undefined ||
    visitor.reference !== undefined;
  const pending: Pending[] = [{
    type: "object",
    node: document,
    kind: "OpenAPI",
    at: null,
    holder: null,
    key: "",
  }];
  const children: Pending[] = [];

  for (let item = pending.pop(); item !== undefined; item = pending.pop()) {
    switch (item.type) {
      case "reference":
        visitor.reference?.(item.ref, item.to, item.at, item.holder);
        continue;
      case "schema":
        if (wantsSchemas) {
          walkSchemas(item.node, item.at, refsReplaceSchemas, visitor);
        }
        continue;
      case "object": {
        const visited = visitor.object?.(
          item.node,
          item.kind,
          item.at,
          item.holder,
          item.key,
        );
        if (visited === false) continue;
        for (const key of Object.keys(item.node)) {
          const field = fieldOf(item.kind, key);
          if (field === undefined) continue;
          collect(
            field,
            item.node,
            key,
            item.node,
            extendPath(item.at, key),
            item.at,
            children,
          );
        }
        // Reversed, so that the stack pops them in document order.
        for (let i = children.length - 1; i >= 0; i--) {
          const child = children[i];
          if (child !== undefined) pending.push(child);
        }
        children.length = 0;
      }
    }
  }
}

/**
 * Queue what `holder[key]`, found at `at` in the field `field` of `owner`
 * (at `ownerAt`), holds.
 */
function collect(
  field: Field,
  holder: Holder,
  key: string,
  owner: Node,
  at: PathLink,
  ownerAt: PathLink | null,
  out: Pending[],
): void {
  const value: unknown = Array.isArray(holder)
    ? holder[Number(key)]
    : holder[key];
  switch (field.kind) {
    case "value":
      return;
    case "schema":
      out.push({ type: "schema", node: value, at });
      return;
    case "reference":
      if (typeof value === "string") {
        out.push({
          type: "reference",
          ref: value,
          to: field.to,
          at: ownerAt,
          holder: owner,
        });
      }
      return;
    case "object":
      if (!isPlainObject(value)) return;
      if (field.ref && Object.hasOwn(value, "$ref")) {
        // A Reference Object. Nothing else in it is read. One whose $ref
        // is not a string is neither a reference nor the object.
        if (typeof value.$ref === "string") {
          out.push({
            type: "reference",
            ref: value.$ref,
            to: field.of,
            at,
            holder: value,
          });
        }
        return;
      }
      out.push({
        type: "object",
        node: value,
        kind: field.of,
        at,
        holder,
        key,
      });
      return;
    case "list":
      if (!Array.isArray(value)) return;
      for (let i = 0; i < value.length; i++) {
        const index = String(i);
        collect(field.of, value, index, owner, extendPath(at, index), at, out);
      }
      return;
    case "map":
      if (!isPlainObject(value)) return;
      for (const name of Object.keys(value)) {
        collect(field.of, value, name, owner, extendPath(at, name), at, out);
      }
      return;
  }
}

/** Whether `document` declares OpenAPI 3.0. */
function isOpenApi30(document: Node): boolean {
  return typeof document.openapi === "string" &&
    document.openapi.startsWith("3.0");
}

function walkSchemas(
  root: unknown,
  at: PathLink,
  refsReplaceSchemas: boolean,
  visitor: DocumentVisitor,
): void {
  walkSchema(root, at, (schema, schemaAt) => {
    if (typeof schema.$ref === "string") {
      visitor.reference?.(schema.$ref, "Schema", schemaAt, schema);
      if (refsReplaceSchemas) return false;
    }
    return visitor.schema?.(schema, schemaAt);
  });
}
