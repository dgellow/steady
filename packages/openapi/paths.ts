/**
 * The path templates of a document and their Path Items, read once.
 *
 * Paths Object (OpenAPI 3.0.3 and 3.1.0): a field name "MUST begin with a
 * forward slash (/)", and the object "MAY be extended with Specification
 * Extensions" (`x-`). A Path Item may hold `$ref`, "a referenced definition
 * of this path item"; 3.1 adds `components.pathItems` to hold them. "In
 * case a Path Item Object field appears both in the defined object and
 * the referenced object, the behavior is undefined."
 *
 * Every consumer of paths (the router, the spec facade, the startup
 * analysis, the fuzzer) reads them here, so an extension is never taken for
 * a template and a referenced Path Item is served like an inline one.
 */

import { isPlainObject, type PointerPath } from "@steady/json-pointer";
import type { PathItemObject } from "./openapi.ts";
import { resolveReference } from "./references.ts";

/** A path template and the Path Item that serves it. */
export interface PathEntry {
  /** The key in the Paths Object. */
  readonly template: string;
  /**
   * The Path Item, with a `$ref` followed: the fields of the referenced
   * Path Item, and those beside the `$ref` that it does not have.
   */
  readonly item: PathItemObject;
  /** Where a field of `item` is in the document. */
  fieldPath(field: string): PointerPath;
}

/** A field beside a Path Item `$ref` that the referenced one also has. */
export interface ShadowedField {
  readonly template: string;
  readonly field: string;
  /** The field beside the `$ref`, which is not used. */
  readonly path: PointerPath;
  /** The field of the referenced Path Item, which is used. */
  readonly usedPath: PointerPath;
}

export interface PathsReading {
  /** In document order. */
  readonly entries: readonly PathEntry[];
  readonly byTemplate: ReadonlyMap<string, PathEntry>;
  readonly shadowed: readonly ShadowedField[];
  /** Keys that are neither a template (starting with "/") nor an extension. */
  readonly invalidKeys: readonly string[];
}

/** One Path Item object and where it is. */
interface Layer {
  readonly node: PathItemObject;
  readonly path: PointerPath;
}

/**
 * A value read as a Path Item. Values at Path Item positions had their
 * shape checked when the spec was parsed (`normalizeSpecShape`); a `$ref`
 * that names something else is read as a Path Item only if it is an
 * object.
 */
function isPathItemLike(value: unknown): value is PathItemObject {
  return isPlainObject(value);
}

const READINGS = new WeakMap<object, PathsReading>();

/**
 * Read the Paths Object of `document`. The reading is computed once per
 * Paths Object and shared by every caller.
 */
export function readPaths(
  document: { paths: Readonly<Record<string, unknown>> },
): PathsReading {
  const cached = READINGS.get(document.paths);
  if (cached) return cached;
  const reading = computeReading(document);
  READINGS.set(document.paths, reading);
  return reading;
}

function computeReading(
  document: { paths: Readonly<Record<string, unknown>> },
): PathsReading {
  const entries: PathEntry[] = [];
  const byTemplate = new Map<string, PathEntry>();
  const shadowed: ShadowedField[] = [];
  const invalidKeys: string[] = [];

  for (const [template, value] of Object.entries(document.paths)) {
    if (template.startsWith("x-")) continue;
    if (!template.startsWith("/")) {
      invalidKeys.push(template);
      continue;
    }
    if (!isPathItemLike(value)) continue;

    const layers = followReferences(document, {
      node: value,
      path: ["paths", template],
    });

    // The referenced Path Item (the last layer) wins over the fields beside
    // its $ref; each layer adds only the fields the ones after it lack.
    const locations = new Map<string, PointerPath>();
    let merged: PathItemObject = {};
    for (let i = layers.length - 1; i >= 0; i--) {
      const layer = layers[i];
      if (layer === undefined) continue;
      for (const field of Object.keys(layer.node)) {
        if (field === "$ref") continue;
        const path = [...layer.path, field];
        const usedPath = locations.get(field);
        if (usedPath === undefined) locations.set(field, path);
        else shadowed.push({ template, field, path, usedPath });
      }
      merged = { ...layer.node, ...merged };
    }
    const { $ref: _ref, ...item } = merged;

    const base: PointerPath = ["paths", template];
    const entry: PathEntry = {
      template,
      item,
      fieldPath: (field) => locations.get(field) ?? [...base, field],
    };
    entries.push(entry);
    byTemplate.set(template, entry);
  }

  return { entries, byTemplate, shadowed, invalidKeys };
}

/**
 * The Path Item at `start`, then the one each `$ref` names, in order. Stops
 * at a reference that does not resolve to an object (reported at startup as
 * E1004) and at one that comes back to a Path Item already visited.
 */
function followReferences(document: unknown, start: Layer): Layer[] {
  const layers: Layer[] = [start];
  const visited = new Set<string>([JSON.stringify(start.path)]);
  let layer = start;
  while (typeof layer.node.$ref === "string") {
    const resolution = resolveReference(document, layer.node.$ref);
    if (!resolution.found || !isPathItemLike(resolution.value)) break;
    const key = JSON.stringify(resolution.path);
    if (visited.has(key)) break;
    visited.add(key);
    layer = { node: resolution.value, path: resolution.path };
    layers.push(layer);
  }
  return layers;
}
