/**
 * The one resolver of `$ref` (the design "find references and schemas
 * through the OpenAPI model, one resolver", stage 4).
 *
 * A reference is a URI reference (RFC 3986), resolved against a base URI:
 * the document's (`DOCUMENT_BASE`), or the one an `$id` sets inside a
 * schema resource (JSON Schema 2020-12 Core, section 8.2). The URI without
 * its fragment names a resource of the document; the fragment is empty,
 * a JSON Pointer from the resource's root, or a plain name: the `$anchor`
 * of a schema in that resource. A URI that names no resource of the
 * document names another document, which Steady does not load (SAM-959).
 */

import {
  formatFragmentPointer,
  parseFragmentPointer,
  type PointerPath,
  readFragmentPointer,
  resolvePath,
} from "@steady/json-pointer";
import { DOCUMENT_BASE, type SchemaResources } from "./schema-resources.ts";
import { resolveUriReference, splitFragment } from "./uri.ts";

export type ReferenceResolution =
  | {
    found: true;
    /** Where the target is in the document. */
    path: PointerPath;
    value: unknown;
    /** The base URI at the target, for the references inside it. */
    base: string;
  }
  | {
    found: false;
    /**
     * - `not-found`: a pointer or anchor that names nothing
     * - `other-document`: the target is in another file or at a URL
     * - `invalid`: the fragment is not a valid JSON Pointer
     * - `anchor`: a plain-name fragment where no schema resource applies
     *   (a Reference Object outside schemas)
     */
    reason: "not-found" | "other-document" | "invalid" | "anchor";
    /** What went wrong, for a message. */
    detail: string;
  };

/**
 * Resolve `ref`, found where the base URI is `base`, in `document`.
 * `resources` are the document's schema resources and anchors; without
 * them only the document itself is a resource and plain names name no
 * schema.
 */
export function resolveReferenceIn(
  document: unknown,
  resources: SchemaResources | null,
  ref: string,
  base: string = DOCUMENT_BASE,
): ReferenceResolution {
  // A reference that is only a fragment keeps the base (RFC 3986, section
  // 5.2.2: no scheme, authority or path, so the target is the base with
  // this fragment). Nearly every reference in a spec is one.
  const { absolute, fragment } = ref.startsWith("#")
    ? { absolute: base, fragment: ref.slice(1) }
    : splitFragment(resolveUriReference(ref, base));
  const root = resources
    ? resources.rootOf(absolute)
    : absolute === DOCUMENT_BASE
    ? "#"
    : undefined;
  if (root === undefined) {
    return {
      found: false,
      reason: "other-document",
      detail: `"${ref}" refers to another document`,
    };
  }
  const rootPath = parseFragmentPointer(root);

  if (fragment === undefined || fragment === "") {
    return located(document, rootPath, resources);
  }
  if (fragment.startsWith("#")) {
    return {
      found: false,
      reason: "invalid",
      detail: "The reference starts with two '#'",
    };
  }
  if (!fragment.startsWith("/") && !fragment.startsWith("%2F")) {
    if (!resources) {
      return {
        found: false,
        reason: "anchor",
        detail: `"${ref}" names a schema by its $anchor`,
      };
    }
    const anchored = resources.anchorOf(absolute, fragment);
    if (anchored === undefined) {
      return {
        found: false,
        reason: "not-found",
        detail: `No schema has "$anchor": "${fragment}"`,
      };
    }
    return located(document, parseFragmentPointer(anchored), resources);
  }

  const parsed = readFragmentPointer(`#${fragment}`);
  if (!parsed.valid) {
    return { found: false, reason: "invalid", detail: parsed.error };
  }
  return located(document, [...rootPath, ...parsed.path], resources);
}

/** The value at `path`, or why there is none. */
function located(
  document: unknown,
  path: PointerPath,
  resources: SchemaResources | null,
): ReferenceResolution {
  const result = resolvePath(document, path);
  if (result.found) {
    return {
      found: true,
      path,
      value: result.value,
      base: resources?.hasNested
        ? resources.baseOf(formatFragmentPointer(path))
        : DOCUMENT_BASE,
    };
  }
  const missing = path[result.depth] ?? "";
  const parent = result.depth === 0
    ? "The document"
    : formatFragmentPointer(path.slice(0, result.depth));
  return {
    found: false,
    reason: "not-found",
    detail: result.reason === "not-a-container"
      ? `${parent} is not an object or array, so it has no "${missing}"`
      : `${parent} has no "${missing}"`,
  };
}
