/**
 * A location in a document as a chain to its parent.
 *
 * A walk over a document visits every node, and most nodes are never
 * reported. Copying the path at every node (`[...path, key]`) costs the depth
 * of the document per node, and formatting a pointer costs more. A link costs
 * one small object, whatever the depth. The full `PointerPath` is built only
 * for a node that is reported, by `pathOf`.
 *
 * Links are immutable, so siblings share their parent.
 */

import { escapeFragmentSegment, type PointerPath } from "./json-pointer.ts";
import type { FragmentPointer } from "./mod.ts";

export interface PathLink {
  /** The enclosing location, or null at the root. */
  readonly parent: PathLink | null;
  /** The key or array index leading here from the parent. */
  readonly segment: string;
}

/** The root of a document: the empty path. */
export const ROOT: PathLink | null = null;

/** The location `segment` below `parent`. */
export function extendPath(
  parent: PathLink | null,
  segment: string,
): PathLink {
  return { parent, segment };
}

/** The location of `path`, continuing from `base` (the root by default). */
export function linkPath(
  path: PointerPath,
  base: PathLink | null = ROOT,
): PathLink | null {
  let at = base;
  for (const segment of path) at = { parent: at, segment };
  return at;
}

/** The segments from the root to `at`. */
export function pathOf(at: PathLink | null): PointerPath {
  const path: string[] = [];
  for (let link = at; link !== null; link = link.parent) {
    path.push(link.segment);
  }
  return path.reverse();
}

/**
 * The fragment pointer of each link already formatted. A child's pointer is
 * its parent's plus one segment, so each link is formatted once, and
 * formatting every node of a walk costs one segment per node instead of a
 * whole path per node.
 */
const FORMATTED = new WeakMap<PathLink, FragmentPointer>();

/**
 * The fragment pointer of `at`: the same as
 * `formatFragmentPointer(pathOf(at))`, computed once per link.
 */
export function formatLink(at: PathLink | null): FragmentPointer {
  if (at === null) return "#";
  const known = FORMATTED.get(at);
  if (known !== undefined) return known;

  // The links from `at` up to the nearest one already formatted.
  const unformatted: PathLink[] = [];
  let pointer: FragmentPointer = "#";
  for (let link: PathLink | null = at; link !== null; link = link.parent) {
    const cached = FORMATTED.get(link);
    if (cached !== undefined) {
      pointer = cached;
      break;
    }
    unformatted.push(link);
  }
  for (let i = unformatted.length - 1; i >= 0; i--) {
    const link = unformatted[i];
    if (link === undefined) continue;
    pointer = `${pointer}/${escapeFragmentSegment(link.segment)}`;
    FORMATTED.set(link, pointer);
  }
  return pointer;
}
