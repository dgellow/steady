/**
 * The index of a document that `SchemaRegistry` resolves against: the
 * schemas named by `$anchor` and `$id`, and the references the document
 * makes. Built from one `walkDocument`, so only positions OpenAPI and JSON
 * Schema define count: an `$anchor` or a `$ref` inside an example is data.
 */

import { formatLink, type FragmentPointer } from "@steady/json-pointer";
import type { DocIndex } from "@steady/json-schema";
import { type DocumentVisitor, walkDocument } from "./document-walk.ts";

/**
 * Index `document`. `also` sees every event of the same walk, so a caller
 * that needs more than the index does not walk the document twice.
 */
export function indexDocument(
  document: unknown,
  also: DocumentVisitor = {},
): DocIndex {
  const anchors = new Map<string, FragmentPointer>();
  const ids = new Map<string, FragmentPointer>();
  const refs = new Set<string>();
  const edges = new Map<FragmentPointer, Set<string>>();
  let pointerCount = 0;

  walkDocument(document, {
    object(node, kind, at, holder, key) {
      pointerCount++;
      return also.object?.(node, kind, at, holder, key);
    },
    reference(ref, to, at, holder) {
      refs.add(ref);
      const pointer = formatLink(at);
      const targets = edges.get(pointer);
      if (targets) targets.add(ref);
      else edges.set(pointer, new Set([ref]));
      also.reference?.(ref, to, at, holder);
    },
    schema(schema, at) {
      pointerCount++;
      if (typeof schema.$anchor === "string") {
        anchors.set(schema.$anchor, formatLink(at));
      }
      if (typeof schema.$id === "string") {
        ids.set(schema.$id, formatLink(at));
      }
      return also.schema?.(schema, at);
    },
  });

  return { anchors, ids, refs, edges, pointerCount };
}
