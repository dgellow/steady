/**
 * Shape of an OpenAPI document as it comes out of a parser.
 *
 * `OpenAPIRaw` declares what every node is: a path item is an object, an
 * operation's parameters are an array, a media type's schema is a schema. A
 * parsed document promises none of that. `paths: {"/users": null}` and
 * `parameters: 5` are valid YAML.
 *
 * `normalizeSpecShape` is the boundary between the two. It visits every
 * OpenAPI object of the document with `walkDocument` and checks the type of
 * each field `DOCUMENT_MODEL` describes. A value of the wrong type is
 * reported with its location and removed, which makes it absent: the one
 * state every reader already handles. After it has run, the document has
 * the shape its type declares, and no reader has to check again.
 *
 * Schemas are checked by `normalizeSchemaShape` from @steady/json-schema,
 * which owns the types of schema keywords.
 */

import {
  extendPath,
  formatFragmentPointer,
  isFragmentPointer,
  isPlainObject,
  parseFragmentPointer,
  type PathLink,
  pathOf,
  type PointerPath,
} from "@steady/json-pointer";
import {
  describeJsonType,
  normalizeSchemaShape,
  type ShapeProblem,
} from "@steady/json-schema";
import { type Field, fieldOf, type ObjectKind } from "./document-model.ts";
import { type Holder, walkDocument } from "./document-walk.ts";

export type { ShapeProblem };

type Node = Record<string, unknown>;
type Report = (problem: ShapeProblem) => void;

const PARAMETER_LOCATIONS = ["path", "query", "header", "cookie"];

/**
 * What an object of a kind needs to be usable at all, beyond the types of
 * its fields. Returns what was expected when the object falls short; the
 * whole object is then removed.
 */
const REQUIREMENTS: Partial<
  Record<ObjectKind, (node: Node) => string | undefined>
> = {
  Parameter: (node) => {
    if (typeof node.name !== "string") return "a parameter with a string name";
    if (
      typeof node.in !== "string" || !PARAMETER_LOCATIONS.includes(node.in)
    ) {
      return 'a parameter with "in" set to path, query, header or cookie';
    }
    return undefined;
  },
  Server: (node) =>
    typeof node.url === "string"
      ? undefined
      : "a server object with a string url",
};

/** How a list entry of a kind is named in "expected an array of ...". */
const LIST_NOUNS: Partial<Record<ObjectKind, string>> = {
  Parameter: "parameters",
  Server: "servers",
  Tag: "tags",
};

/** How a list entry of a kind is named when it is not an object. */
const ENTRY_NOUNS: Partial<Record<ObjectKind, string>> = {
  Parameter: "a parameter object",
};

export function normalizeSpecShape(spec: Node): ShapeProblem[] {
  const problems: ShapeProblem[] = [];
  const report: Report = (problem) => {
    problems.push(problem);
  };

  // Removing a value leaves references to it dangling, and removing those
  // can leave a node without what makes it readable (a parameter that was
  // only a reference). Repeat until nothing more is removed. A well-formed
  // spec takes one walk and never looks for references.
  let known = -1;
  while (problems.length !== known) {
    known = problems.length;
    normalizeObjects(spec, report);
    if (problems.length > 0) dropReferencesInto(spec, problems);
  }

  return problems;
}

/** One walk over the document, checking every object it reaches. */
function normalizeObjects(spec: Node, report: Report): void {
  // Lists with removed entries are compacted after the walk, so that every
  // reported position is the one in the document.
  const lists = new Set<unknown[]>();
  walkDocument(spec, {
    object(node, kind, at, holder, key) {
      const before = Object.keys(node).length;
      for (const name of Object.keys(node)) {
        const field = fieldOf(kind, name);
        if (field === undefined) continue;
        checkValue(field, node, name, extendPath(at, name), report, lists);
      }
      return afterFields(node, kind, before, holder, key);
    },
  });
  for (const list of lists) compact(list);
}

/** Rules that apply to an object once its fields have been checked. */
function afterFields(
  node: Node,
  kind: ObjectKind,
  keysBefore: number,
  holder: Holder | null,
  key: string,
): boolean {
  switch (kind) {
    case "RequestBody":
      // `content` is required. A body without readable content has none.
      if (!isPlainObject(node.content)) node.content = {};
      return true;
    case "Responses":
      // Responses that lost every entry say no more than no responses, and
      // an empty object is itself invalid in OpenAPI 3.1. Removing a value
      // must not create a new violation.
      if (
        Object.keys(node).length < keysBefore &&
        Object.keys(node).length === 0 && holder !== null &&
        !Array.isArray(holder)
      ) {
        delete holder[key];
        return false;
      }
      return true;
    default:
      return true;
  }
}

/**
 * Check `holder[key]` against `field`. A value of the wrong type is
 * reported and removed: deleted from an object holder, or marked for
 * removal from a list holder.
 */
function checkValue(
  field: Field,
  holder: Holder,
  key: string,
  at: PathLink,
  report: Report,
  lists: Set<unknown[]>,
): void {
  const value: unknown = Array.isArray(holder)
    ? holder[Number(key)]
    : holder[key];

  const remove = (
    expected: string,
    actual: string = describeJsonType(value),
  ) => {
    report({ path: pathOf(at), expected, actual });
    if (Array.isArray(holder)) {
      holder[Number(key)] = REMOVED;
      lists.add(holder);
    } else {
      delete holder[key];
    }
  };

  switch (field.kind) {
    case "value":
      if (field.rule !== undefined && !field.rule.check(value)) {
        remove(field.rule.expected);
      }
      return;
    case "reference":
      if (typeof value !== "string") remove("a string");
      return;
    case "schema":
      if (Array.isArray(holder)) return;
      checkSchema(holder, key, at, report);
      return;
    case "object": {
      if (!isPlainObject(value)) {
        remove(
          Array.isArray(holder)
            ? ENTRY_NOUNS[field.of] ?? "an object"
            : "an object",
        );
        return;
      }
      if (field.ref && Object.hasOwn(value, "$ref")) {
        // A reference: nothing else in it is read. One whose $ref is not a
        // string makes the whole node unreadable. It is reported at the
        // node, which is what is removed: references to it are then
        // recognised as references to a removed value.
        if (typeof value.$ref !== "string") {
          remove(
            "a reference whose $ref is a string",
            `object with a $ref of type ${describeJsonType(value.$ref)}`,
          );
        }
        return;
      }
      const problem = REQUIREMENTS[field.of]?.(value);
      if (problem !== undefined) remove(problem, "object");
      return;
    }
    case "list":
      if (!Array.isArray(value)) {
        const noun = field.of.kind === "object"
          ? LIST_NOUNS[field.of.of]
          : undefined;
        remove(noun === undefined ? "an array" : `an array of ${noun}`);
        return;
      }
      for (let i = 0; i < value.length; i++) {
        const index = String(i);
        checkValue(
          field.of,
          value,
          index,
          extendPath(at, index),
          report,
          lists,
        );
      }
      return;
    case "map":
      if (!isPlainObject(value)) {
        remove("an object");
        return;
      }
      for (const name of Object.keys(value)) {
        checkValue(field.of, value, name, extendPath(at, name), report, lists);
      }
      return;
  }
}

/**
 * The schema of a parameter, header, media type or component.
 *
 * JSON Schema 2020-12 allows `true` and `false` as schemas. The OpenAPI
 * types declare these positions as objects, and their readers look for
 * `$ref` in them. A boolean is rewritten to the object that means the
 * same: `true` is `{}`, `false` is `{not: {}}`. Schemas nested inside
 * another schema keep their booleans; the validator handles those.
 */
function checkSchema(
  holder: Node,
  key: string,
  at: PathLink,
  report: Report,
): void {
  if (!normalizeSchemaShape(holder, key, pathOf(at), report)) return;
  if (holder[key] === true) holder[key] = {};
  else if (holder[key] === false) holder[key] = { not: {} };
}

/** Marks a list entry that is removed when the walk has finished. */
const REMOVED: unique symbol = Symbol("removed");

function compact(list: unknown[]): void {
  let write = 0;
  for (let read = 0; read < list.length; read++) {
    const entry = list[read];
    if (entry !== REMOVED) list[write++] = entry;
  }
  list.length = write;
}

/**
 * Remove references whose target was removed.
 *
 * A removed value leaves the references into it dangling. A dangling
 * reference is fatal (E1004), which would turn one unreadable value into a
 * spec that does not load. The reference can no more be read than its
 * target, so it is reported and removed the same way. What remains is the
 * object without `$ref`, which states nothing.
 *
 * Only real references are considered: `walkDocument` reports them by
 * position, so a `$ref` key inside an example is left alone.
 */
function dropReferencesInto(spec: Node, problems: ShapeProblem[]): void {
  // A dropped reference is reported at its `$ref` key. That key is gone,
  // but nothing can refer into a string, so it is harmless in this list.
  const removed = problems.map((p) => p.path);
  const targetOf = (ref: string): PointerPath | undefined => {
    if (!isFragmentPointer(ref)) return undefined;
    try {
      return parseFragmentPointer(ref);
    } catch {
      // Not a valid pointer. The analyzer reports it.
      return undefined;
    }
  };
  const removedAncestor = (target: PointerPath): PointerPath | undefined =>
    removed.find((path) =>
      path.length <= target.length &&
      path.every((segment, i) => segment === target[i])
    );

  walkDocument(spec, {
    reference(ref, _to, at, holder) {
      const target = targetOf(ref);
      const ancestor = target && removedAncestor(target);
      if (ancestor === undefined) return;
      problems.push({
        path: [...pathOf(at), "$ref"],
        expected: "a reference to a value Steady can read",
        actual: "string",
        message: `Reference to ${ref}, which is inside ${
          formatFragmentPointer(ancestor)
        }, a value Steady ignores. Steady ignores this reference too`,
      });
      delete holder.$ref;
    },
  });
}
