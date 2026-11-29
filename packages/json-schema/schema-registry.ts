/**
 * SchemaRegistry - Schema resolution and caching
 *
 * The registry holds a reference to the full spec and resolves
 * all JSON Pointers against it. This is THE source of truth for
 * schema resolution.
 *
 * Key principles:
 * - The spec is the root. All $refs resolve against it.
 * - Lazy processing with caching: only process what's needed
 * - Validators and generators receive registry access for ref following
 */

import {
  formatFragmentPointer,
  formatLink,
  type FragmentPointer,
  isPlainObject,
  resolve as resolvePointer,
  ROOT,
} from "@steady/json-pointer";
import { walkSchema } from "./schema-walk.ts";
import { DOCUMENT_BASE, SchemaResources } from "./schema-resources.ts";
import { resolveReferenceIn } from "./references.ts";
import { effectiveType } from "./schema-utils.ts";
import { jsonEqual } from "./json-equal.ts";
import { isSchema } from "./types.ts";
import type { GenerateOptions, Schema, SchemaType } from "./types.ts";

/** Index built from a single walk of the spec. All consumers share this. */
export interface DocIndex {
  /** Schema resources (`$id`) and anchors (`$anchor`), by base URI. */
  resources: SchemaResources;
  /** All unique $ref values found in the spec. */
  refs: Set<string>;
  /** Fragment pointer -> set of $ref targets. */
  edges: Map<FragmentPointer, Set<string>>;
  /** Number of object nodes visited (proxy for schema count). */
  pointerCount: number;
}

export interface SchemaRegistryOptions {
  /** Base URI for resolution */
  baseUri?: string;
}

/**
 * A lightweight processed schema that references the registry for ref resolution
 */
export interface RegistrySchema {
  /** The raw schema object */
  raw: Schema | boolean;
  /** Fragment pointer to this schema in the spec */
  pointer: FragmentPointer;
}

export class SchemaRegistry {
  /** The full spec. All $refs resolve against this. */
  readonly spec: unknown;
  /** Pre-computed index from a single walk */
  readonly docIndex: DocIndex;
  /** Cached processed schemas by pointer */
  private cache = new Map<FragmentPointer, RegistrySchema>();
  /** Resolved references, by base URI, then by `$ref`. */
  private references = new Map<
    string,
    Map<string, (RegistrySchema & { base: string }) | undefined>
  >();
  /** Base URI for resolution */
  readonly baseUri: string;

  constructor(
    spec: unknown,
    docIndex: DocIndex,
    options: SchemaRegistryOptions = {},
  ) {
    this.spec = spec;
    this.docIndex = docIndex;
    this.baseUri = options.baseUri ?? "";
  }

  /**
   * Build a SchemaRegistry by walking the spec to extract ref data.
   * For tests and standalone usage where a pre-computed DocIndex is not available.
   */
  static fromSpec(
    spec: unknown,
    options: SchemaRegistryOptions = {},
  ): SchemaRegistry {
    const docIndex = SchemaRegistry.extractDocIndex(spec);
    return new SchemaRegistry(spec, docIndex, options);
  }

  /**
   * Build a DocIndex for a document that is itself a schema, by walking it
   * with `walkSchema`: only schema positions count, so an `$anchor`, `$id`
   * or `$ref` inside `const`, `examples` or an unknown keyword is data. An
   * OpenAPI document is indexed by `indexDocument` in @steady/openapi.
   */
  private static extractDocIndex(spec: unknown): DocIndex {
    const resources = new SchemaResources();
    const refs = new Set<string>();
    const edges = new Map<FragmentPointer, Set<string>>();
    let pointerCount = 0;

    walkSchema(spec, ROOT, (schema, at) => {
      pointerCount++;
      const hasAnchor = typeof schema.$anchor === "string";
      const hasId = typeof schema.$id === "string";
      const hasRef = typeof schema.$ref === "string";
      if (!hasAnchor && !hasId && !hasRef) return;
      const pointer = formatLink(at);
      // $id first: an $anchor beside it belongs to the resource it starts.
      if (typeof schema.$id === "string") resources.addId(pointer, schema.$id);
      if (typeof schema.$anchor === "string") {
        resources.addAnchor(pointer, schema.$anchor);
      }
      if (typeof schema.$ref === "string") {
        refs.add(schema.$ref);
        const targets = edges.get(pointer);
        if (targets) targets.add(schema.$ref);
        else edges.set(pointer, new Set([schema.$ref]));
      }
    });

    return { resources, refs, edges, pointerCount };
  }

  /**
   * Resolve a JSON Pointer against the spec.
   * Delegates percent-decoding and "#" handling to resolvePointer().
   */
  resolve(pointer: FragmentPointer | string): unknown {
    if (pointer === "#" || pointer === "") {
      return this.spec;
    }

    try {
      return resolvePointer(this.spec, pointer);
    } catch {
      return undefined;
    }
  }

  /**
   * Get a schema by pointer. Returns undefined if not found.
   */
  get(pointer: FragmentPointer): RegistrySchema | undefined {
    // Check cache first
    const cached = this.cache.get(pointer);
    if (cached) {
      return cached;
    }

    // Resolve from spec
    const raw = this.resolve(pointer);
    if (raw === undefined) {
      return undefined;
    }

    // Validate it's a schema-like object (boolean or plain object)
    if (typeof raw !== "boolean" && !isSchema(raw)) {
      return undefined;
    }

    // Create and cache the registry schema
    const schema: RegistrySchema = {
      raw,
      pointer,
    };
    this.cache.set(pointer, schema);

    return schema;
  }

  /** The base URI at a location of the document. */
  baseOf(pointer: FragmentPointer): string {
    return this.docIndex.resources.baseOf(pointer);
  }

  /** The base URI inside a schema with `$id: id` (`SchemaResources`). */
  baseInside(id: string, base: string): string {
    return this.docIndex.resources.baseInside(id, base);
  }

  /**
   * Resolve a schema `$ref`, a URI reference, against `base`: the base URI
   * of the schema that holds it (`baseOf` its location, or the base the
   * caller carries). The target is a resource of the document and, after
   * "#", a JSON Pointer from the resource root or an `$anchor` in it. The
   * result carries the base URI at the target, against which references
   * inside it resolve. Undefined when the target is not in the document or
   * is not a schema.
   */
  resolveRef(
    ref: string,
    base: string = DOCUMENT_BASE,
  ): (RegistrySchema & { base: string }) | undefined {
    // Validation and generation follow the same references on every
    // request; the document does not change, so each is resolved once.
    let byRef = this.references.get(base);
    if (byRef === undefined) {
      byRef = new Map();
      this.references.set(base, byRef);
    }
    if (byRef.has(ref)) return byRef.get(ref);
    const target = this.resolveRefOnce(ref, base);
    byRef.set(ref, target);
    return target;
  }

  private resolveRefOnce(
    ref: string,
    base: string,
  ): (RegistrySchema & { base: string }) | undefined {
    const resolution = resolveReferenceIn(
      this.spec,
      this.docIndex.resources,
      ref,
      base,
    );
    if (!resolution.found) return undefined;
    const schema = this.get(formatFragmentPointer(resolution.path));
    if (!schema) return undefined;
    return { ...schema, base: resolution.base };
  }

  /**
   * Get all component schemas (for OpenAPI specs)
   */
  getComponentSchemas(): Map<string, RegistrySchema> {
    const result = new Map<string, RegistrySchema>();
    const components = this.resolve("#/components/schemas");

    if (isPlainObject(components)) {
      for (const name of Object.keys(components)) {
        const pointer = formatFragmentPointer(["components", "schemas", name]);
        const schema = this.get(pointer);
        if (schema) {
          result.set(name, schema);
        }
      }
    }

    return result;
  }

  /**
   * Get statistics about the registry
   */
  getStats(): {
    totalRefs: number;
    totalPointers: number;
    cachedSchemas: number;
  } {
    return {
      totalRefs: this.docIndex.refs.size,
      totalPointers: this.docIndex.pointerCount,
      cachedSchemas: this.cache.size,
    };
  }
}

/**
 * Response generator that uses the registry for ref resolution
 */
const MS_PER_YEAR = 365 * 24 * 60 * 60 * 1000;

/** Generated date and date-time values lie in the year before this. */
const GENERATED_INSTANTS_END = Date.UTC(2026, 0, 1);

/**
 * Lengths a generated string is drawn from, within the schema's
 * `minLength` and `maxLength`.
 */
const GENERATED_STRING_LENGTH = [1, 10] as const;

export class RegistryResponseGenerator {
  private visited = new Set<FragmentPointer>();
  private initialSeed: number;
  private seed: number;
  private arrayMin: number;
  private arrayMax: number;

  constructor(
    private registry: SchemaRegistry,
    private options: GenerateOptions = {},
  ) {
    this.initialSeed = options.seed ?? Math.random() * 1000000;
    this.seed = this.initialSeed;
    // Default to exactly 1 item (no randomness)
    // If only min is set: exact count (min=max=value)
    // If only max is set: range from default 1 to max
    const minVal = options.arrayMin;
    const maxVal = options.arrayMax;
    if (minVal !== undefined && maxVal !== undefined) {
      this.arrayMin = minVal;
      this.arrayMax = maxVal;
    } else if (minVal !== undefined) {
      // Only min set: exact count
      this.arrayMin = minVal;
      this.arrayMax = minVal;
    } else if (maxVal !== undefined) {
      // Only max set: range from 1 to max
      this.arrayMin = 1;
      this.arrayMax = maxVal;
    } else {
      // Neither set: exactly 1 item
      this.arrayMin = 1;
      this.arrayMax = 1;
    }
  }

  /** Generate data for the schema at a pointer in the registry. */
  generate(pointer: FragmentPointer): unknown {
    const schema = this.registry.get(pointer);
    if (!schema) {
      return null;
    }
    // Reset RNG state for deterministic output per-call
    this.seed = this.initialSeed;
    this.visited.clear();
    return this.generateValue(schema.raw, this.registry.baseOf(pointer));
  }

  /**
   * Generate data from a schema object that is not looked up in the
   * registry (an inline schema, at an OpenAPI position outside any schema
   * resource). Its `$ref`s are resolved through the registry, against the
   * document's base URI.
   */
  generateFromSchema(schema: Schema | boolean): unknown {
    return this.generateValue(schema, DOCUMENT_BASE);
  }

  /**
   * Generate a value of one schema. `base` is the base URI its `$ref`s
   * resolve against; it changes at an `$id` and at a `$ref`.
   */
  private generateValue(schema: Schema | boolean, base: string): unknown {
    return this.generateParts([{ schema, base }]);
  }

  /**
   * Generate a value that every one of `parts` accepts, such as the
   * schemas one property has in the members of an allOf. Null when no
   * value can be generated (`expand`).
   */
  private generateParts(parts: readonly Part[]): unknown {
    const value = this.tryParts(parts);
    return value === UNSATISFIABLE ? null : value;
  }

  /** As `generateParts`, but says when no value can be generated. */
  private tryParts(parts: readonly Part[]): unknown {
    const expanded = this.expand(parts);
    try {
      return expanded.unsatisfiable
        ? UNSATISFIABLE
        : this.generateExpanded(expanded);
    } finally {
      for (const pointer of expanded.entered) this.visited.delete(pointer);
    }
  }

  /**
   * The schemas that apply to a value of `parts`: each part, the target
   * of its `$ref`, the members of its `allOf`, and one alternative of its
   * `oneOf` and of its `anyOf` (`chooseAlternative`), each with the base
   * URI its references resolve against. These keywords apply beside the
   * other keywords of their schema (JSON Schema 2020-12 Core, section
   * 10.2), as the validator applies them, so no keyword of a schema is
   * dropped because it has one of them.
   *
   * A reference followed stays in `visited` while the value is generated,
   * so one back to a schema being generated is a cycle. A cycle, a
   * reference that does not resolve and `false` make the value
   * unsatisfiable. A reference already followed for this value is not
   * followed again: applying a schema twice changes nothing.
   */
  private expand(parts: readonly Part[]): Expanded {
    const atoms: Atom[] = [];
    const entered: FragmentPointer[] = [];
    const followed = new Set<FragmentPointer>();
    const wrapped = new Map<Schema, Schema | boolean>();
    const choices: Atom[] = [];
    let unsatisfiable = false;

    // Depth first, in the order the schemas are written; a schema after
    // what it applies (its $ref target, its allOf members), as a base
    // comes before what extends it.
    const pending: Step[] = [...parts].reverse().map((part) => ({ part }));
    const drain = () => {
      for (let step = pending.pop(); step !== undefined; step = pending.pop()) {
        if ("atom" in step) {
          atoms.push(step.atom);
          continue;
        }
        const { part } = step;
        const { schema } = part;
        if (typeof schema === "boolean") {
          if (!schema) unsatisfiable = true;
          continue;
        }
        const base = typeof schema.$id === "string"
          ? this.registry.baseInside(schema.$id, part.base)
          : part.base;
        pending.push({ atom: { schema, base } });
        const next: Part[] = [];
        if (typeof schema.$ref === "string") {
          const target = this.registry.resolveRef(schema.$ref, base);
          // Unresolved: survived startup without E1004, a loader bug.
          // Visited, and not for this value: a cycle.
          //
          // FIXME: the generator has no logger injected. When a logger
          // is threaded through, emit a warning for an unresolved
          // reference naming it, so the loader bug surfaces instead of
          // being silently swallowed.
          if (
            target === undefined ||
            (!followed.has(target.pointer) && this.visited.has(target.pointer))
          ) {
            unsatisfiable = true;
            continue;
          }
          if (!followed.has(target.pointer)) {
            followed.add(target.pointer);
            this.visited.add(target.pointer);
            entered.push(target.pointer);
            next.push({ schema: target.raw, base: target.base });
          }
          if (wraps(schema) === "$ref") wrapped.set(schema, target.raw);
        }
        if (schema.allOf) {
          for (const member of schema.allOf) {
            next.push({ schema: member, base });
          }
          const [only] = schema.allOf;
          if (only !== undefined && wraps(schema) === "allOf") {
            wrapped.set(schema, only);
          }
        }
        if (schema.oneOf?.length || schema.anyOf?.length) {
          choices.push({ schema, base });
        }
        pending.push(...next.reverse().map((part) => ({ part })));
      }
    };

    drain();
    // An alternative is chosen once the schemas beside it are known, so
    // that it can be one they allow.
    for (
      let atom = choices.shift();
      atom !== undefined;
      atom = choices.shift()
    ) {
      for (const keyword of ["oneOf", "anyOf"] as const) {
        const options = atom.schema[keyword];
        if (!options?.length) continue;
        const chosen = this.chooseAlternative(
          options,
          atoms,
          atom.base,
          keyword,
        );
        if (wraps(atom.schema) === keyword) wrapped.set(atom.schema, chosen);
        pending.push({ part: { schema: chosen, base: atom.base } });
        drain();
      }
    }

    return {
      atoms,
      heads: parts.map((part) => headOf(part.schema, wrapped)),
      unsatisfiable,
      entered,
    };
  }

  /**
   * The alternative of a oneOf or anyOf to generate: the first whose type
   * the schemas already applying allow. For anyOf, one that is not only
   * `null` comes first.
   */
  private chooseAlternative(
    options: readonly (Schema | boolean)[],
    atoms: readonly Atom[],
    base: string,
    keyword: "oneOf" | "anyOf",
  ): Schema | boolean {
    const allowed = declaredTypes(atoms);
    const typed = options.map((option) => ({
      option,
      type: this.alternativeType(option, base),
    }));
    const fits = typed.filter(({ type }) =>
      type === null || allowed === undefined || allows(allowed, type)
    );
    const preferred = keyword === "anyOf"
      ? fits.filter(({ type }) => type !== "null")
      : fits;
    const [first] = preferred.length > 0 ? preferred : fits;
    return first?.option ?? options[0] ?? true;
  }

  /** The type of an alternative, through its `$ref`s. */
  private alternativeType(option: Schema | boolean, base: string) {
    let schema = option;
    let at = base;
    for (let hops = 0; hops < 64; hops++) {
      if (typeof schema === "boolean" || typeof schema.$ref !== "string") break;
      const target = this.registry.resolveRef(schema.$ref, at);
      if (target === undefined) return null;
      schema = target.raw;
      at = target.base;
    }
    return effectiveType(schema);
  }

  /**
   * The example, the first of the examples, or the default of a schema,
   * when its type is the schema's; UNSATISFIABLE when it gives none.
   */
  private givenValue(schema: Schema): unknown {
    if (this.options.useExamples !== false) {
      if (
        schema.example !== undefined &&
        this.exampleMatchesType(schema.example, schema)
      ) {
        return schema.example;
      }
      const [first] = schema.examples ?? [];
      if (
        schema.examples?.length && this.exampleMatchesType(first, schema)
      ) {
        return first;
      }
    }
    if (
      schema.default !== undefined &&
      this.exampleMatchesType(schema.default, schema)
    ) {
      return schema.default;
    }
    return UNSATISFIABLE;
  }

  /** A value of the schemas `expand` found to apply. */
  private generateExpanded({ atoms, heads }: Expanded): unknown {
    // The example, the first of the examples or the default of the schema
    // that stands for the whole value, when its type is the schema's.
    // Those of a schema that applies beside others (an allOf member)
    // describe part of the value only. Where several schemas apply to the
    // value, a string, number or boolean one of them gives is the value
    // when all of them allow it; of the members of an allOf, a later one
    // first: it is the more specific in the specs seen.
    const [head] = heads;
    if (heads.length === 1 && head !== undefined) {
      const given = this.givenValue(head);
      if (given !== UNSATISFIABLE) return given;
    }
    if (heads.length > 1) {
      for (const each of [...heads].reverse()) {
        if (each === undefined) continue;
        const given = this.givenValue(each);
        if (given !== UNSATISFIABLE && allAllow(given, atoms)) return given;
      }
    }

    for (const { schema } of atoms) {
      if (schema.const !== undefined) return schema.const;
    }

    const values = enumValues(atoms);
    if (values !== undefined) return this.pick(values);

    const type = combinedType(atoms);

    switch (type) {
      case "null":
        return null;
      case "boolean":
        return this.random() > 0.5;
      case "integer":
        return this.generateInteger(scalarSchema(atoms));
      case "number":
        return this.generateNumber(scalarSchema(atoms));
      case "string":
        return this.generateString(scalarSchema(atoms));
      case "array":
        return this.generateArray(atoms);
      case "object":
        return this.generateObject(atoms);
      default:
        // When neither structural hint nor type is available, the
        // schema is effectively "anything". `null` is the safest
        // universally schema-valid value; an empty object would be
        // fabrication.
        return null;
    }
  }

  /**
   * Check whether a candidate example value is type-compatible with the schema.
   * Returns true when the schema has no declared type (permissive) or when
   * the JS runtime type of the value matches the JSON Schema type.
   * This prevents returning e.g. a plain object for an array-typed schema
   * when the spec author put item-level examples in the `examples` array.
   */
  private exampleMatchesType(value: unknown, schema: Schema): boolean {
    const type = effectiveType(schema);
    if (type === null) return true;

    switch (type) {
      case "array":
        return Array.isArray(value);
      case "object":
        return typeof value === "object" && value !== null &&
          !Array.isArray(value);
      case "string":
        return typeof value === "string";
      case "number":
      case "integer":
        return typeof value === "number";
      case "boolean":
        return typeof value === "boolean";
      case "null":
        return value === null;
      default:
        return true;
    }
  }

  // FIXME: scalar generation falls back to hardcoded bounds when the
  // schema is silent (minimum ?? 0, maximum ?? 100 for numeric types;
  // minLength ?? 1, maxLength ?? 10 for strings). These produce
  // schema-valid values, so they do not violate the "no fabrication"
  // principle in the letter, but they do in the spirit: "0..100" is a
  // guess, not a derivation. An "unbounded scalar strategy" deserves
  // its own design pass. Candidates: pick from a schema-aware default
  // distribution, draw from format-specific ranges, or refuse to
  // generate unbounded scalars entirely and require schema authors to
  // declare bounds.
  private generateInteger(schema: Schema): number {
    const min = typeof schema.exclusiveMinimum === "number"
      ? schema.exclusiveMinimum + 1
      : schema.exclusiveMinimum === true
      ? (schema.minimum ?? 0) + 1
      : (schema.minimum ?? 0);
    const max = typeof schema.exclusiveMaximum === "number"
      ? schema.exclusiveMaximum - 1
      : schema.exclusiveMaximum === true
      ? (schema.maximum ?? 100) - 1
      : (schema.maximum ?? 100);
    let num = Math.floor(min + this.random() * (max - min + 1));
    if (schema.multipleOf && schema.multipleOf > 0) {
      num = Math.floor(num / schema.multipleOf) * schema.multipleOf;
    }
    return num;
  }

  private generateNumber(schema: Schema): number {
    const min = typeof schema.exclusiveMinimum === "number"
      ? schema.exclusiveMinimum + Number.EPSILON
      : schema.exclusiveMinimum === true
      ? (schema.minimum ?? 0) + Number.EPSILON
      : (schema.minimum ?? 0);
    const max = typeof schema.exclusiveMaximum === "number"
      ? schema.exclusiveMaximum - Number.EPSILON
      : schema.exclusiveMaximum === true
      ? (schema.maximum ?? 100) - Number.EPSILON
      : (schema.maximum ?? 100);
    let num = min + this.random() * (max - min);
    if (schema.multipleOf && schema.multipleOf > 0) {
      num = Math.floor(num / schema.multipleOf) * schema.multipleOf;
    }
    return num;
  }

  private generateString(schema: Schema): string {
    // Format-specific generation
    if (schema.format) {
      const formatted = this.generateFormat(schema.format);
      if (formatted !== null) return formatted;
    }

    const length = this.sizeWithin(
      GENERATED_STRING_LENGTH,
      schema.minLength,
      schema.maxLength,
    );
    return this.randomString(length);
  }

  /**
   * The length of a generated string or array: drawn from `desired`
   * within the schema's bounds. A bound is a limit, not a size to aim
   * for: `maxLength: 2147483647` does not ask for a long string. When the
   * bounds exclude the whole desired range, the nearest bound.
   */
  private sizeWithin(
    desired: readonly [number, number],
    min: number | undefined,
    max: number | undefined,
  ): number {
    const [desiredMin, desiredMax] = desired;
    if (min !== undefined && min > desiredMax) return min;
    if (max !== undefined && max < desiredMin) return max;
    const lo = Math.max(desiredMin, min ?? 0);
    const hi = Math.min(desiredMax, max ?? Infinity);
    return lo + Math.floor(this.random() * (hi - lo + 1));
  }

  /**
   * An instant in the year before GENERATED_INSTANTS_END. Not relative to
   * the clock: a generated value depends on the schema, the seed and the
   * options only, so the same seed gives the same response at any time.
   */
  private generateInstant(): Date {
    return new Date(
      GENERATED_INSTANTS_END - Math.floor(this.random() * MS_PER_YEAR),
    );
  }

  private generateFormat(format: string): string | null {
    switch (format) {
      case "date-time":
        return this.generateInstant().toISOString();
      case "date": {
        const iso = this.generateInstant().toISOString();
        return iso.split("T")[0] ?? iso;
      }
      case "time": {
        const h = Math.floor(this.random() * 24).toString().padStart(2, "0");
        const m = Math.floor(this.random() * 60).toString().padStart(2, "0");
        const s = Math.floor(this.random() * 60).toString().padStart(2, "0");
        return `${h}:${m}:${s}`;
      }
      case "email":
        return `user${Math.floor(this.random() * 1000)}@example.com`;
      case "hostname":
        return `host${Math.floor(this.random() * 1000)}.example.com`;
      case "ipv4":
        return Array(4).fill(0).map(() => Math.floor(this.random() * 256)).join(
          ".",
        );
      case "ipv6":
        return Array(8).fill(0).map(() =>
          Math.floor(this.random() * 65536).toString(16).padStart(4, "0")
        ).join(":");
      case "uri":
        return `https://example.com/path${Math.floor(this.random() * 1000)}`;
      case "uuid":
        return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
          const r = Math.floor(this.random() * 16);
          const v = c === "x" ? r : (r & 0x3 | 0x8);
          return v.toString(16);
        });
      default:
        return null;
    }
  }

  private generateArray(atoms: readonly Atom[]): unknown[] {
    const minItems = maxOf(atoms.map(({ schema }) => schema.minItems));
    const maxItems = minOf(atoms.map(({ schema }) => schema.maxItems));

    // The generator options give the size; the schema's bounds limit it.
    // Where they exclude every size the options allow, the schema wins.
    let length = this.sizeWithin(
      [this.arrayMin, this.arrayMax],
      minItems,
      maxItems,
    );

    // The items after a schema's prefixItems are those of its `items`,
    // else of its `unevaluatedItems`. `false` there ends the array after
    // the prefix. When no schema says, the array is not made longer than
    // prefixItems and minItems require: an item would say nothing.
    const prefixLength = Math.max(
      0,
      ...atoms.map(({ schema }) => schema.prefixItems?.length ?? 0),
    );
    let declared = false;
    for (const { schema } of atoms) {
      const rest = restItems(schema);
      if (rest === undefined) continue;
      declared = true;
      if (rest === false) {
        length = Math.min(length, schema.prefixItems?.length ?? 0);
      }
    }
    if (!declared) {
      length = Math.min(length, Math.max(prefixLength, minItems ?? 0));
    }
    const closed = atoms.some(({ schema }) => restItems(schema) === false);

    // contains: the first minContains items after the prefix match it,
    // generated from it and the schemas of their position together. The
    // other items may match too, so maxContains is not guaranteed.
    const contains: Part[] = [];
    let matching = 0;
    for (const { schema, base } of atoms) {
      if (schema.contains === undefined) continue;
      contains.push({ schema: schema.contains, base });
      matching = Math.max(matching, schema.minContains ?? 1);
    }
    if (matching > 0 && !closed) {
      length = Math.max(length, prefixLength + matching);
      if (maxItems !== undefined) length = Math.min(length, maxItems);
    }

    const array: unknown[] = [];
    for (let i = 0; i < length; i++) {
      const parts = atoms.flatMap(({ schema, base }) => {
        const prefix = schema.prefixItems ?? [];
        const item = i < prefix.length ? prefix[i] : restItems(schema);
        return item === undefined ? [] : [{ schema: item, base }];
      });
      const matches = i >= prefixLength && i < prefixLength + matching;
      const item = this.tryParts(matches ? [...parts, ...contains] : parts);
      if (item === UNSATISFIABLE) {
        // An item that cannot be generated (it refers back to a schema
        // being generated): the array ends here when it may.
        if (array.length >= (minItems ?? 0)) break;
        array.push(null);
        continue;
      }
      array.push(item);
    }
    return array;
  }

  private generateObject(atoms: readonly Atom[]): Record<string, unknown> {
    // The schemas of each property, required and dependentRequired, from
    // every schema that applies to the object.
    const properties = new Map<string, Part[]>();
    const required: string[] = [];
    const dependentRequired = new Map<string, string[]>();
    for (const { schema, base } of atoms) {
      for (const [name, property] of Object.entries(schema.properties ?? {})) {
        const parts = properties.get(name);
        if (parts) parts.push({ schema: property, base });
        else properties.set(name, [{ schema: property, base }]);
      }
      for (const name of schema.required ?? []) {
        if (!required.includes(name)) required.push(name);
      }
      for (
        const [name, names] of Object.entries(schema.dependentRequired ?? {})
      ) {
        dependentRequired.set(name, [
          ...dependentRequired.get(name) ?? [],
          ...names,
        ]);
      }
    }

    // Required properties, then those dependentRequired requires of the
    // properties generated, until none is missing. A name no schema
    // declares in `properties` is not made up (E1016).
    const obj: Record<string, unknown> = {};
    const pending = [...required];
    for (
      let name = pending.shift();
      name !== undefined;
      name = pending.shift()
    ) {
      if (Object.hasOwn(obj, name)) continue;
      const parts = properties.get(name);
      if (parts === undefined) continue;
      obj[name] = this.generateParts(parts);
      pending.push(...dependentRequired.get(name) ?? []);
    }

    // FIXME: Revisit optional property generation strategy. Optional
    // properties are omitted to keep responses minimal and deterministic.
    // This was originally a workaround for flaky SDK pagination tests;
    // now that fabrication is gone, it is easier to reason about. Options:
    // - Always include arrays (even empty) but skip other optionals
    // - Add a "minimal" vs "full" generation mode
    // - Let users configure which optional fields to include

    return obj;
  }

  // Simple seeded random
  private random(): number {
    this.seed = (this.seed * 1103515245 + 12345) & 0x7fffffff;
    return this.seed / 0x7fffffff;
  }

  private randomString(length: number): string {
    const chars =
      "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
    let result = "";
    for (let i = 0; i < length; i++) {
      result += chars[Math.floor(this.random() * chars.length)];
    }
    return result;
  }

  private pick<T>(array: T[]): T {
    const index = Math.floor(this.random() * array.length);
    const picked = array[index];
    if (picked === undefined) {
      throw new Error("pick() called on empty array");
    }
    return picked;
  }
}

/** A schema that applies to a value, and the base URI its references resolve against. */
interface Part {
  schema: Schema | boolean;
  base: string;
}

/** A schema object that applies to a value (see `expand`). */
interface Atom {
  schema: Schema;
  base: string;
}

/** A part `expand` is to visit, or a schema object it has visited. */
type Step = { part: Part } | { atom: Atom };

/** What `expand` found to apply to one value. */
interface Expanded {
  /** The schema objects; a schema after the schemas it applies. */
  atoms: Atom[];
  /** For each part, the schema whose example and default stand for it (`headOf`). */
  heads: (Schema | undefined)[];
  /** No value can be generated: a cycle, an unresolved reference, `false`. */
  unsatisfiable: boolean;
  /** The references followed, left once the value is generated. */
  entered: FragmentPointer[];
}

/** A value that could not be generated (`tryParts`). */
const UNSATISFIABLE = Symbol("unsatisfiable");

/**
 * Keywords that do not restrict the values a schema accepts, or that the
 * schema a wrapper wraps answers for (`wraps`). `nullable` and
 * `discriminator` are OpenAPI's.
 */
const ANNOTATIONS = new Set([
  "$id",
  "$anchor",
  "$schema",
  "$comment",
  "$defs",
  "definitions",
  "title",
  "description",
  "summary",
  "deprecated",
  "readOnly",
  "writeOnly",
  "externalDocs",
  "xml",
  "discriminator",
  "nullable",
  "example",
  "examples",
  "default",
]);

/**
 * The one applicator a schema is, beside annotations only: `{ $ref }`,
 * an allOf of one member, a oneOf or an anyOf. Its value is a value of
 * what it wraps.
 */
function wraps(
  schema: Schema,
): "$ref" | "allOf" | "oneOf" | "anyOf" | undefined {
  let applicator: "$ref" | "allOf" | "oneOf" | "anyOf" | undefined;
  for (const key of Object.keys(schema)) {
    if (ANNOTATIONS.has(key) || key.startsWith("x-")) continue;
    if (
      key !== "$ref" && key !== "allOf" && key !== "oneOf" && key !== "anyOf"
    ) {
      return undefined;
    }
    if (applicator !== undefined) return undefined;
    applicator = key;
  }
  if (applicator === "allOf" && schema.allOf?.length !== 1) return undefined;
  return applicator;
}

/**
 * The schema whose `example`, `examples` and `default` stand for the
 * whole value: the schema itself, or, while it has none and only wraps
 * another (`wraps`), the one it wraps. Those of an allOf member, or of a
 * `$ref` target beside other keywords, describe part of the value.
 */
function headOf(
  schema: Schema | boolean | undefined,
  wrapped: ReadonlyMap<Schema, Schema | boolean>,
): Schema | undefined {
  let head = schema;
  for (let hops = 0; hops < 64; hops++) {
    if (head === undefined || typeof head === "boolean") return undefined;
    if (
      head.example !== undefined || head.examples?.length ||
      head.default !== undefined
    ) {
      return head;
    }
    const inner = wrapped.get(head);
    if (inner === undefined) return head;
    head = inner;
  }
  return undefined;
}

/** The types a schema declares (`type`, and `nullable` of OpenAPI 3.0). */
function typesOf(schema: Schema): SchemaType[] | undefined {
  if (schema.type === undefined) return undefined;
  const types = Array.isArray(schema.type) ? [...schema.type] : [schema.type];
  if (schema.nullable === true && !types.includes("null")) types.push("null");
  return types;
}

/** Whether a value of `type` can be one of `allowed`. */
function allows(allowed: readonly SchemaType[], type: SchemaType): boolean {
  if (allowed.includes(type)) return true;
  if (type === "integer") return allowed.includes("number");
  if (type === "number") return allowed.includes("integer");
  return false;
}

/**
 * The types every atom that declares one allows, in the order of the
 * first; undefined when none declares one. An integer is a number.
 */
function declaredTypes(atoms: readonly Atom[]): SchemaType[] | undefined {
  let allowed: SchemaType[] | undefined;
  for (const { schema } of atoms) {
    const own = typesOf(schema);
    if (own === undefined) continue;
    allowed = allowed === undefined
      ? own
      : allowed.flatMap<SchemaType>((type) => {
        if (own.includes(type)) return [type];
        // An integer and a number: an integer.
        if (allows(own, type)) return ["integer"];
        return [];
      });
  }
  return allowed;
}

/**
 * The type to generate for the atoms of a value: one they all declare,
 * not `null` when another is possible; else what their keywords imply.
 */
function combinedType(atoms: readonly Atom[]): SchemaType | null {
  const allowed = declaredTypes(atoms);
  if (allowed !== undefined && allowed.length > 0) {
    return allowed.find((type) => type !== "null") ?? "null";
  }
  if (allowed !== undefined) {
    // Types no value has together, a spec issue: the last declared, as
    // the later of the members of an allOf is the more specific in the
    // specs seen.
    for (const { schema } of [...atoms].reverse()) {
      const own = typesOf(schema);
      if (own !== undefined) return own.find((t) => t !== "null") ?? null;
    }
  }
  // No type: what the keywords of an atom imply.
  for (const { schema } of atoms) {
    const type = ownType(schema);
    if (type !== null) return type;
  }
  return null;
}

/**
 * The type a schema's own keywords give or imply. Its allOf, anyOf and
 * oneOf are atoms of their own (`expand`), so they are not read here.
 */
function ownType(schema: Schema): SchemaType | null {
  const { allOf: _allOf, anyOf: _anyOf, oneOf: _oneOf, ...own } = schema;
  return effectiveType(own);
}

/** The values every atom's `enum` allows; undefined when none has one. */
function enumValues(atoms: readonly Atom[]): unknown[] | undefined {
  let values: unknown[] | undefined;
  let first: unknown[] | undefined;
  for (const { schema } of atoms) {
    const own = schema.enum;
    if (!own?.length) continue;
    first ??= own;
    values = values === undefined
      ? [...own]
      : values.filter((value) => own.some((other) => jsonEqual(value, other)));
  }
  // No value is in every enum: the first enum, as no value is valid.
  if (values === undefined || values.length === 0) return first;
  // Of those, the ones the other keywords of the atoms allow.
  const fitting = values.filter((value) => withinScalars(value, atoms));
  return fitting.length > 0 ? fitting : values;
}

/**
 * Whether `value`, a string, number, boolean or null, is one every atom
 * allows: its const, its enum, its type and bounds.
 */
function allAllow(value: unknown, atoms: readonly Atom[]): boolean {
  if (typeof value === "object" && value !== null) return false;
  for (const { schema } of atoms) {
    if (schema.const !== undefined && !jsonEqual(schema.const, value)) {
      return false;
    }
    if (
      schema.enum?.length && !schema.enum.some((e) => jsonEqual(e, value))
    ) {
      return false;
    }
  }
  return withinScalars(value, atoms);
}

/** The type of a JSON value, as `type` names it. */
function jsonType(value: unknown): SchemaType {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  switch (typeof value) {
    case "boolean":
      return "boolean";
    case "number":
      return Number.isInteger(value) ? "integer" : "number";
    case "string":
      return "string";
    default:
      return "object";
  }
}

/**
 * Whether `value` has a type every atom allows and is within their
 * bounds, multipleOf and lengths.
 */
function withinScalars(value: unknown, atoms: readonly Atom[]): boolean {
  const allowed = declaredTypes(atoms);
  if (allowed !== undefined && !allows(allowed, jsonType(value))) return false;
  for (const { schema } of atoms) {
    if (typeof value === "number") {
      const lower = lowerBound(schema);
      if (
        lower !== undefined &&
        (lower.exclusive ? value <= lower.value : value < lower.value)
      ) {
        return false;
      }
      const upper = upperBound(schema);
      if (
        upper !== undefined &&
        (upper.exclusive ? value >= upper.value : value > upper.value)
      ) {
        return false;
      }
      if (
        schema.multipleOf !== undefined &&
        !Number.isInteger(value / schema.multipleOf)
      ) {
        return false;
      }
    }
    if (typeof value === "string") {
      const length = [...value].length;
      if (schema.minLength !== undefined && length < schema.minLength) {
        return false;
      }
      if (schema.maxLength !== undefined && length > schema.maxLength) {
        return false;
      }
    }
  }
  return true;
}

/** A bound on a number: its value, and whether the value itself is excluded. */
interface Bound {
  value: number;
  exclusive: boolean;
}

function lowerBound(schema: Schema): Bound | undefined {
  const bounds: Bound[] = [];
  if (typeof schema.exclusiveMinimum === "number") {
    bounds.push({ value: schema.exclusiveMinimum, exclusive: true });
  }
  if (schema.minimum !== undefined) {
    // OpenAPI 3.0: exclusiveMinimum: true excludes the minimum.
    bounds.push({
      value: schema.minimum,
      exclusive: schema.exclusiveMinimum === true,
    });
  }
  return bounds.reduce<Bound | undefined>(
    (a, b) => tighter(a, b, 1),
    undefined,
  );
}

function upperBound(schema: Schema): Bound | undefined {
  const bounds: Bound[] = [];
  if (typeof schema.exclusiveMaximum === "number") {
    bounds.push({ value: schema.exclusiveMaximum, exclusive: true });
  }
  if (schema.maximum !== undefined) {
    bounds.push({
      value: schema.maximum,
      exclusive: schema.exclusiveMaximum === true,
    });
  }
  return bounds.reduce<Bound | undefined>(
    (a, b) => tighter(a, b, -1),
    undefined,
  );
}

/** The tighter of two lower (`sign` 1) or upper (`sign` -1) bounds. */
function tighter(
  a: Bound | undefined,
  b: Bound | undefined,
  sign: 1 | -1,
): Bound | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  if (a.value !== b.value) return (a.value - b.value) * sign > 0 ? a : b;
  return a.exclusive ? a : b;
}

function greatestCommonDivisor(a: number, b: number): number {
  return b === 0 ? a : greatestCommonDivisor(b, a % b);
}

/** A multiple of both; for integers the least. */
function commonMultiple(a: number, b: number): number {
  if (Number.isInteger(a) && Number.isInteger(b)) {
    return (a / greatestCommonDivisor(a, b)) * b;
  }
  if (Number.isInteger(a / b)) return a;
  if (Number.isInteger(b / a)) return b;
  return a;
}

function maxOf(values: readonly (number | undefined)[]): number | undefined {
  const defined = values.filter((value) => value !== undefined);
  return defined.length > 0 ? Math.max(...defined) : undefined;
}

function minOf(values: readonly (number | undefined)[]): number | undefined {
  const defined = values.filter((value) => value !== undefined);
  return defined.length > 0 ? Math.min(...defined) : undefined;
}

/**
 * The bounds, format and multipleOf of a string or number every atom
 * allows, as one schema the scalar generators read. One atom is itself.
 */
function scalarSchema(atoms: readonly Atom[]): Schema {
  const [only] = atoms;
  if (atoms.length === 1 && only !== undefined) return only.schema;
  const merged: Schema = {};
  let lower: Bound | undefined;
  let upper: Bound | undefined;
  for (const { schema } of atoms) {
    lower = tighter(lower, lowerBound(schema), 1);
    upper = tighter(upper, upperBound(schema), -1);
    merged.format ??= schema.format;
    if (schema.multipleOf !== undefined) {
      merged.multipleOf = merged.multipleOf === undefined
        ? schema.multipleOf
        : commonMultiple(merged.multipleOf, schema.multipleOf);
    }
  }
  const minLength = maxOf(atoms.map(({ schema }) => schema.minLength));
  const maxLength = minOf(atoms.map(({ schema }) => schema.maxLength));
  if (minLength !== undefined) merged.minLength = minLength;
  if (maxLength !== undefined) merged.maxLength = maxLength;
  if (lower !== undefined) {
    if (lower.exclusive) merged.exclusiveMinimum = lower.value;
    else merged.minimum = lower.value;
  }
  if (upper !== undefined) {
    if (upper.exclusive) merged.exclusiveMaximum = upper.value;
    else merged.maximum = upper.value;
  }
  return merged;
}

/** The schema of the items after a schema's prefixItems, if it says. */
function restItems(schema: Schema): Schema | boolean | undefined {
  if (schema.items !== undefined && !Array.isArray(schema.items)) {
    return schema.items;
  }
  return schema.unevaluatedItems;
}
