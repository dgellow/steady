/**
 * Resolution of a `$ref` within the document.
 *
 * Every consumer that has to follow a reference (the startup analysis, the
 * spec facade, the schema registry) asks here, so a reference has one
 * outcome everywhere, and an unresolvable one is a value to report, never
 * an exception.
 *
 * Steady reads one document. A reference to another document, a file or a
 * URL, is not followed: that is a decision of the project, for security
 * (SAM-959). It is reported as such, so the author knows to bundle the spec.
 */

import {
  formatFragmentPointer,
  isFragmentPointer,
  type PointerPath,
  readFragmentPointer,
  resolvePath,
} from "@steady/json-pointer";

export type ReferenceResolution =
  | { found: true; path: PointerPath; value: unknown }
  | {
    found: false;
    /**
     * - `not-found`: a pointer into the document that names nothing
     * - `other-document`: the target is in another file or at a URL
     * - `invalid`: the fragment is not a valid JSON Pointer
     * - `anchor`: a plain-name fragment (`#Name`), which names a schema by
     *   its `$anchor`. Not resolved yet (SAM-958).
     */
    reason: "not-found" | "other-document" | "invalid" | "anchor";
    /** What went wrong, for a message. */
    detail: string;
  };

/** Resolve `ref` against `document`, the document that holds it. */
export function resolveReference(
  document: unknown,
  ref: string,
): ReferenceResolution {
  // A URI reference that is only a fragment refers into this document.
  // Anything before "#" (a path, a file name, a scheme) names another one.
  if (!isFragmentPointer(ref)) {
    return {
      found: false,
      reason: "other-document",
      detail: `"${ref}" refers to another document`,
    };
  }
  if (ref === "#") return { found: true, path: [], value: document };

  const fragment = ref.slice(1);
  if (!fragment.startsWith("/") && !fragment.startsWith("%2F")) {
    if (fragment.startsWith("#")) {
      return {
        found: false,
        reason: "invalid",
        detail: "The reference starts with two '#'",
      };
    }
    return {
      found: false,
      reason: "anchor",
      detail: `"${ref}" names a schema by its $anchor`,
    };
  }

  const parsed = readFragmentPointer(ref);
  if (!parsed.valid) {
    return { found: false, reason: "invalid", detail: parsed.error };
  }
  const result = resolvePath(document, parsed.path);
  if (result.found) {
    return { found: true, path: parsed.path, value: result.value };
  }
  const missing = parsed.path[result.depth] ?? "";
  const parent = result.depth === 0
    ? "The document"
    : formatFragmentPointer(parsed.path.slice(0, result.depth));
  return {
    found: false,
    reason: "not-found",
    detail: result.reason === "not-a-container"
      ? `${parent} is not an object or array, so it has no "${missing}"`
      : `${parent} has no "${missing}"`,
  };
}

/**
 * `value`, found at `path`, or, when it is a Reference Object, what it
 * names and where that is. Null when the reference does not resolve
 * (reported at startup, E1004).
 */
export function followReference(
  document: unknown,
  value: unknown,
  path: PointerPath,
): { value: unknown; path: PointerPath } | null {
  if (
    value === null || typeof value !== "object" || !("$ref" in value) ||
    typeof value.$ref !== "string"
  ) {
    return { value, path };
  }
  const resolution = resolveReference(document, value.$ref);
  return resolution.found
    ? { value: resolution.value, path: resolution.path }
    : null;
}
