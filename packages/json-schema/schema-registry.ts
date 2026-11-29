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
  getOwn,
  isPlainObject,
  resolve as resolvePointer,
  ROOT,
} from "@steady/json-pointer";
import { walkSchema } from "./schema-walk.ts";
import { DOCUMENT_BASE, SchemaResources } from "./schema-resources.ts";
import { resolveReferenceIn } from "./references.ts";
import {
  effectiveProperties,
  effectiveRequired,
  effectiveType,
} from "./schema-utils.ts";
import { isSchema } from "./types.ts";
import type { GenerateOptions, Schema } from "./types.ts";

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
   * Recursive engine. `base` is the base URI the schema's `$ref`s resolve
   * against; it changes at an `$id` and at a `$ref`.
   */
  private generateValue(schema: Schema | boolean, base: string): unknown {
    // Handle boolean schemas
    if (typeof schema === "boolean") {
      return schema ? {} : null;
    }
    if (typeof schema.$id === "string") {
      base = this.registry.baseInside(schema.$id, base);
    }

    // Handle $ref - use registry to resolve
    if (schema.$ref) {
      const ref = schema.$ref;

      // Check for cycles. When we cannot descend further, `null` is
      // the only universally schema-valid value; a synthetic
      // `$comment` object matches no schema and pollutes SDK
      // responses.
      //
      // A reference whose target is another reference is followed in
      // this loop, not by recursion: the length of such a chain is up to
      // the spec.
      //
      // A target is known by where it is: the same $ref text names
      // different schemas under different base URIs.
      const hops: FragmentPointer[] = [];
      let target: Schema | boolean = schema;
      let targetBase = base;
      let next: string | undefined = ref;
      let dead = false;
      while (next !== undefined) {
        // Resolve via registry. A reference that does not resolve here
        // survived to generation time without being caught at startup
        // (E1004), which indicates a loader bug rather than a spec
        // author error. Return `null` for the same reason as cycles;
        // the synthetic `$comment` was worse than silence.
        //
        // FIXME: the generator has no logger injected. When a logger
        // is threaded through, emit a warning here naming the bad ref
        // so the loader bug surfaces instead of being silently swallowed.
        const resolved = this.registry.resolveRef(next, targetBase);
        if (!resolved || this.visited.has(resolved.pointer)) {
          dead = true;
          break;
        }

        this.visited.add(resolved.pointer);
        hops.push(resolved.pointer);
        target = resolved.raw;
        targetBase = resolved.base;
        next = typeof target === "boolean" ? undefined : target.$ref;
      }

      try {
        return dead ? null : this.generateValue(target, targetBase);
      } finally {
        for (const hop of hops) this.visited.delete(hop);
      }
    }

    // Priority 1: Use explicit example (skip if type doesn't match schema)
    if (schema.example !== undefined && this.options.useExamples !== false) {
      if (this.exampleMatchesType(schema.example, schema)) {
        return schema.example;
      }
    }

    // Priority 2: Use first example from examples array (skip if type doesn't match)
    if (schema.examples?.length && this.options.useExamples !== false) {
      const first = schema.examples[0];
      if (this.exampleMatchesType(first, schema)) {
        return first;
      }
    }

    // Priority 3: Use default
    if (schema.default !== undefined) {
      return schema.default;
    }

    // Priority 4: const
    if (schema.const !== undefined) {
      return schema.const;
    }

    // Priority 5: enum
    if (schema.enum?.length) {
      return this.pick(schema.enum);
    }

    // Priority 6: Handle composition keywords (anyOf, oneOf, allOf).
    //
    // FIXME: these early-returns silently abandon any sibling
    // `properties` / `required` declared at the same level as the
    // composition keyword. A schema like
    //   { properties: { a }, required: ["a"], oneOf: [...] }
    // will generate only the oneOf variant and drop `a`. This is a
    // separate latent bug from the phantom-required fix; it has not
    // been triggered by any test yet, but it is the same class of
    // "the generator ignores declared structure". The fix is to
    // merge outer properties/required into the picked variant before
    // recursing, which is blocked on unifying this with
    // `mergeAllOfInto` (see FIXME above that method).
    if (schema.anyOf?.length) {
      // Pick first non-null option, or null if only null available
      const nonNullOptions = schema.anyOf.filter(
        (s) => typeof s !== "boolean" && s.type !== "null",
      );
      const first = nonNullOptions[0] ?? schema.anyOf[0];
      if (first === undefined) return {};
      return this.generateValue(first, base);
    }

    if (schema.oneOf?.length) {
      const first = schema.oneOf[0];
      if (first === undefined) return {};
      return this.generateValue(first, base);
    }

    if (schema.allOf?.length) {
      // Merge all subschemas into one combined schema, then generate from it
      const merged: Schema = {};
      this.mergeAllOfInto(merged, schema.allOf, 0, base);
      // Generate from merged schema (remove allOf to avoid infinite recursion)
      const { allOf: _, ...mergedWithoutAllOf } = merged;
      return this.generateValue(mergedWithoutAllOf, base);
    }

    // Priority 7: Generate based on type
    const type = effectiveType(schema);

    switch (type) {
      case "null":
        return null;
      case "boolean":
        return this.random() > 0.5;
      case "integer":
        return this.generateInteger(schema);
      case "number":
        return this.generateNumber(schema);
      case "string":
        return this.generateString(schema);
      case "array":
        return this.generateArray(schema, base);
      case "object":
        return this.generateObject(schema, base);
      default:
        // Infer from structure
        if (schema.properties || schema.additionalProperties) {
          return this.generateObject(schema, base);
        }
        if (schema.items || schema.prefixItems) {
          return this.generateArray(schema, base);
        }
        // When neither structural hint nor type is available, the
        // schema is effectively "anything". `null` is the safest
        // universally schema-valid value; an empty object would be
        // fabrication.
        return null;
    }
  }

  /**
   * Recursively flatten allOf members into `merged`, resolving $refs.
   *
   * FIXME: this is a parallel composition pipeline. Every other consumer
   * in the codebase uses `effectiveProperties` / `effectiveRequired` /
   * `effectiveType` from `schema-utils.ts`. The generator still uses this
   * custom merge because `effective*` do not resolve `$ref`s. Callers
   * must pre-resolve. Eight prior `fix:` commits to this region
   * (a24a21a, c3989a3, 71cd8d9, c3029dd, de04f68, cc7bf19, 4e4cdbf,
   * bdda84d) confirm the drift. The fix is to teach `effective*` to take
   * an optional registry for ref resolution, then delete this method
   * and the `allOf` branch in `generateValue` that calls it. Do this
   * as its own PR; the blast radius is every allOf test in this file
   * plus the fuzz callers.
   */
  private mergeAllOfInto(
    merged: Schema,
    members: ReadonlyArray<Schema | boolean>,
    depth: number,
    base: string,
  ): void {
    if (depth > 10) return; // guard against pathological specs

    for (const subSchema of members) {
      if (typeof subSchema === "boolean") continue;

      // Resolve $ref to get the actual schema
      let resolved: Schema = subSchema;
      if (subSchema.$ref) {
        // The merged schema is generated with the allOf's base, so a
        // relative $ref inside a member that sits in another resource is
        // read against the allOf's base. No corpus spec has an $id.
        const refResult = this.registry.resolveRef(subSchema.$ref, base);
        if (refResult && typeof refResult.raw !== "boolean") {
          resolved = refResult.raw;
        }
      }

      // Destructure fields that need special handling.
      // - allOf/properties/required: merged with union semantics
      // - example/examples: member-scoped, not whole-schema-scoped;
      //   copying them would let a partial example from one member
      //   shadow properties contributed by other members
      const {
        allOf,
        properties,
        required,
        example: _example,
        examples: _examples,
        ...rest
      } = resolved;
      Object.assign(merged, rest);

      if (allOf) {
        this.mergeAllOfInto(merged, allOf, depth + 1, base);
      }
      if (properties) {
        merged.properties = merged.properties
          ? { ...merged.properties, ...properties }
          : { ...properties };
      }
      if (required) {
        merged.required = merged.required
          ? [...new Set([...merged.required, ...required])]
          : [...required];
      }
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

  private generateArray(schema: Schema, base: string): unknown[] {
    // The generator options give the size; the schema's bounds limit it.
    // Where they exclude every size the options allow, the schema wins.
    let length = this.sizeWithin(
      [this.arrayMin, this.arrayMax],
      schema.minItems,
      schema.maxItems,
    );

    // The items after prefixItems are those of `items`, else of
    // `unevaluatedItems`. When neither says, the array is not made longer
    // than prefixItems and minItems require: an item would say nothing.
    const prefix = schema.prefixItems ?? [];
    const declared = schema.items !== undefined && !Array.isArray(schema.items)
      ? schema.items
      : schema.unevaluatedItems;
    if (declared === false) length = Math.min(length, prefix.length);
    if (declared === undefined) {
      length = Math.min(length, Math.max(prefix.length, schema.minItems ?? 0));
    }
    const rest: Schema | boolean = declared ?? {};

    // contains: the first minContains items after the prefix match it,
    // generated from it and the schema of their position together. The
    // other items may match too, so maxContains is not guaranteed.
    const contains = schema.contains;
    const matching = contains === undefined ? 0 : schema.minContains ?? 1;
    if (matching > 0 && declared !== false) {
      length = Math.max(length, prefix.length + matching);
      if (schema.maxItems !== undefined) {
        length = Math.min(length, schema.maxItems);
      }
    }

    const array: unknown[] = [];
    for (let i = 0; i < length; i++) {
      const item = i < prefix.length ? prefix[i] : rest;
      if (item === undefined) continue;
      const matches = contains !== undefined && i >= prefix.length &&
        i < prefix.length + matching;
      array.push(
        matches
          ? this.generateMatching(item, contains, base)
          : this.generateValue(item, base),
      );
    }
    return array;
  }

  /**
   * A value of `schema` that also matches `contains`: the two merged as
   * the members of an allOf are, `contains` last, so where they disagree
   * the value matches `contains`.
   */
  private generateMatching(
    schema: Schema | boolean,
    contains: Schema | boolean,
    base: string,
  ): unknown {
    if (typeof contains === "boolean") return this.generateValue(schema, base);
    const merged: Schema = {};
    this.mergeAllOfInto(merged, [schema, contains], 0, base);
    const { allOf: _, ...mergedWithoutAllOf } = merged;
    return this.generateValue(mergedWithoutAllOf, base);
  }

  private generateObject(
    schema: Schema,
    base: string,
  ): Record<string, unknown> {
    const obj: Record<string, unknown> = {};
    const props = effectiveProperties(schema) ?? {};

    // Required properties, then those dependentRequired requires of the
    // properties generated, until none is missing. Like required, a name
    // `properties` does not declare is not made up.
    const pending = effectiveRequired(schema);
    for (
      let name = pending.shift();
      name !== undefined;
      name = pending.shift()
    ) {
      if (Object.hasOwn(obj, name)) continue;
      const propSchema = getOwn(props, name);
      if (propSchema === undefined) continue;
      obj[name] = this.generateValue(propSchema, base);
      const dependents = schema.dependentRequired
        ? getOwn(schema.dependentRequired, name)
        : undefined;
      if (dependents !== undefined) pending.push(...dependents);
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
