/**
 * Schema resources of one document, and the base URI at each location.
 *
 * JSON Schema 2020-12 Core, section 8.2: `$id` identifies a schema
 * resource and sets the base URI of the schemas inside it, resolved
 * against the base URI of the enclosing resource; `$anchor` names a
 * location within its resource, as the plain-name fragment `#name`
 * (section 8.2.2). A `$ref` is a URI reference resolved against the base
 * URI of the schema that holds it (section 8.2.3).
 *
 * Steady reads one document. It has the base `DOCUMENT_BASE`; a reference
 * that resolves to a URI no resource of the document has names another
 * document.
 */

import type { FragmentPointer } from "@steady/json-pointer";
import { resolveUriReference, splitFragment } from "./uri.ts";

/**
 * The base URI of the document itself. Hierarchical, so a relative
 * reference such as "other.yaml" resolves to a URI of its own
 * ("steady:/other.yaml"), which is not this document.
 */
export const DOCUMENT_BASE = "steady:/document";

/** A schema resource: its base URI and where its root is. */
interface Resource {
  base: string;
  pointer: FragmentPointer;
}

/**
 * The resources and anchors of a document, built during a walk that visits
 * a schema before the schemas inside it.
 */
export class SchemaResources {
  /** Absolute URI (no fragment) to the pointer of the resource root. */
  private readonly roots = new Map<string, FragmentPointer>();
  /** `${base}#${name}` to the pointer of the schema with that `$anchor`. */
  private readonly anchors = new Map<string, FragmentPointer>();
  /** Resources other than the document, longest pointer first. */
  private readonly nested: Resource[] = [];

  constructor() {
    this.roots.set(DOCUMENT_BASE, "#");
  }

  /** Whether the document has resources other than itself. */
  get hasNested(): boolean {
    return this.nested.length > 0;
  }

  /**
   * Record the `$id` of the schema at `pointer`. Its base is the `$id`
   * resolved against the base where the schema is. An `$id` with a
   * non-empty fragment sets no base (2020-12 Core, section 8.2.1: it "MUST
   * NOT contain a non-empty fragment").
   */
  addId(pointer: FragmentPointer, id: string): void {
    const { absolute, fragment } = splitFragment(
      resolveUriReference(id, this.baseOf(pointer)),
    );
    if (fragment !== undefined && fragment !== "") return;
    if (!this.roots.has(absolute)) this.roots.set(absolute, pointer);
    this.nested.push({ base: absolute, pointer });
    this.nested.sort((a, b) => b.pointer.length - a.pointer.length);
  }

  /** Record the `$anchor` of the schema at `pointer`, in its resource. */
  addAnchor(pointer: FragmentPointer, name: string): void {
    const key = `${this.baseOf(pointer)}#${name}`;
    if (!this.anchors.has(key)) this.anchors.set(key, pointer);
  }

  /**
   * The base URI at `pointer`: that of the innermost resource whose root
   * is `pointer` or contains it.
   */
  baseOf(pointer: FragmentPointer): string {
    for (const { base, pointer: root } of this.nested) {
      if (pointer === root || pointer.startsWith(`${root}/`)) return base;
    }
    return DOCUMENT_BASE;
  }

  /**
   * The base URI inside a schema with `$id: id`, found where the base was
   * `base`: the `$id` resolved, when the index recorded that resource, and
   * `base` otherwise (a document whose version has no `$id`, an `$id` with
   * a fragment).
   */
  baseInside(id: string, base: string): string {
    const { absolute, fragment } = splitFragment(resolveUriReference(id, base));
    if (fragment !== undefined && fragment !== "") return base;
    return this.roots.has(absolute) && absolute !== DOCUMENT_BASE
      ? absolute
      : base;
  }

  /** The pointer of the resource root a URI (without fragment) names. */
  rootOf(absolute: string): FragmentPointer | undefined {
    return this.roots.get(absolute);
  }

  /** The pointer of the schema with `$anchor: name` in resource `base`. */
  anchorOf(base: string, name: string): FragmentPointer | undefined {
    return this.anchors.get(`${base}#${name}`);
  }
}
