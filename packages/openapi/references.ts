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

import type { PointerPath } from "@steady/json-pointer";
import {
  type ReferenceResolution,
  resolveReferenceIn,
} from "@steady/json-schema";

export type { ReferenceResolution };

/**
 * Resolve `ref` against `document`, the document that holds it, from a
 * position outside schema resources (a Reference Object, or a schema
 * directly under an OpenAPI object): the base URI is the document's.
 * `resolveReferenceIn` in @steady/json-schema is the resolver; a schema
 * `$ref` inside a resource is resolved there with its own base.
 */
export function resolveReference(
  document: unknown,
  ref: string,
): ReferenceResolution {
  return resolveReferenceIn(document, null, ref);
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
