/**
 * Tree-returning JSON Schema validator for the diagnostics engine.
 *
 * Validates data against a JSON Schema and returns a ValidationNode tree
 * preserving composition structure (oneOf/anyOf/allOf) while flattening
 * applicator keywords (properties/items).
 *
 * Three kinds of nodes in the output:
 *   1. Composition: oneOf, anyOf, allOf; have keyword + children
 *   2. Container: root, variant wrappers; have children, no keyword
 *   3. Leaf: keyword failures; no children
 *
 * Applicator keywords (properties, items, patternProperties) are
 * transparent; their child errors surface as leaves with full dotted
 * paths (e.g., "body.address.city").
 */

import {
  formatFragmentPointer,
  type FragmentPointer,
  getOwn,
  isPlainObject,
  parseFragmentPointer,
  type PointerPath,
} from "@steady/json-pointer";
import { jsonEqual, jsonKey } from "./json-equal.ts";
import type { Schema } from "./types.ts";
import { SchemaRegistry } from "./schema-registry.ts";
import { DOCUMENT_BASE } from "./schema-resources.ts";

// ── Output types ───────────────────────────────────────────────────

export interface ValidationNode {
  keyword?: string;
  path: string[];
  schemaPath: FragmentPointer;
  valid: boolean;

  // Leaf details
  message?: string;
  field?: string;
  expected?: unknown;
  actual?: unknown;

  /** True when this leaf represents a direct array item error. */
  arrayItem?: boolean;

  /**
   * On a `required` leaf: the name of the property whose value is the
   * object with the missing field, when no schema applied to the enclosing
   * object requires that property. Absent when the object is the root, an
   * array item, or the value of a required property.
   */
  optionalProperty?: string;

  /**
   * On a `dependentRequired` leaf: the property whose presence requires
   * `field`.
   */
  dependsOn?: string;

  /**
   * On an `additionalProperties` or `unevaluatedProperties` leaf inside a
   * member of an allOf: another member of that allOf evaluates the
   * property. The member does not see its siblings, so the property is
   * unknown to it although the composed schema declares it: the allOf +
   * additionalProperties pitfall.
   */
  evaluatedBySibling?: boolean;

  // Tree structure
  children?: ValidationNode[];
  variantIndex?: number;
}

// ── Options ──────────────────────────────────────────────────────

interface TreeValidatorOptions {
  /**
   * Schema registry for resolving $refs against the full document.
   * When provided, refs that can't be resolved locally within the
   * schema will be resolved via the registry.
   */
  registry?: SchemaRegistry;

  /**
   * Validation direction for readOnly/writeOnly filtering.
   * - "request": readOnly properties excluded from required checks
   * - "response": writeOnly properties excluded from required checks
   * - undefined: no filtering (all required properties enforced)
   */
  direction?: "request" | "response";
}

/**
 * Levels of nesting in a value that are validated. Validation recurses
 * along the value, so the limit has to stay well below the depth at which
 * the call stack runs out, also for schemas that add several calls per
 * level (a $ref into an allOf into properties). Content nested deeper is
 * not validated; one `depth` node says so. Real payloads nest a few dozen
 * levels.
 */
export const MAX_VALIDATION_DEPTH = 500;

/**
 * Keywords whose value is a regular expression written by the spec author.
 * The validator never compiles or runs them.
 *
 * A regular expression decides how long matching takes: `^(a+)+$` needs
 * exponential time on a string of a few dozen characters, and a mock server
 * must not be stoppable by its spec. The dialect is also not the one many
 * specs are written for, so a mismatch found by the JavaScript engine is
 * not reliable evidence either.
 *
 * - `pattern`: strings are not checked against it.
 * - `patternProperties`: which properties it covers is unknown, so an
 *   object that has it gets no additional-property errors, and the values
 *   of properties not named in `properties` are not validated.
 */
export const REGEX_KEYWORDS = ["pattern", "patternProperties"] as const;

/**
 * Keywords that make the applicable schema depend on the value. The
 * validator does not evaluate them: the schemas inside are parsed and
 * checked for shape, and never applied.
 */
export const CONDITIONAL_KEYWORDS = [
  "if",
  "then",
  "else",
  "dependentSchemas",
] as const;

/**
 * What the schemas applied to one value evaluated: the annotations that
 * `unevaluatedProperties` and `unevaluatedItems` read (JSON Schema 2020-12
 * Core, section 11). Collected only where one of them applies, by the
 * schemas applied to the same value through `$ref`, `allOf`, `anyOf` and
 * `oneOf`.
 *
 * A schema that fails evaluates nothing (section 7.7.1.2). The validator
 * drops what a variant of `anyOf` or `oneOf` evaluated when the variant
 * fails and the composition holds, because that changes the outcome. When
 * the composition fails, or a `$ref` or `allOf` member fails, the schema
 * that holds `unevaluated*` fails anyway: what they evaluated is kept, so
 * the one error that matters is not buried under an error for every
 * property they declare.
 */
class Evaluation {
  /** Every property may have been evaluated. */
  allProperties = false;
  readonly properties = new Set<string>();
  /** Every item may have been evaluated. */
  allItems = false;
  /** The items before this index were evaluated (`prefixItems`). */
  prefix = 0;
  /** Items evaluated by `contains`. */
  readonly indices = new Set<number>();

  /**
   * A keyword applies that the validator does not evaluate. It may have
   * evaluated any property and any item.
   */
  unknown(): void {
    this.allProperties = true;
    this.allItems = true;
  }

  hasProperty(name: string): boolean {
    return this.allProperties || this.properties.has(name);
  }

  hasItem(index: number): boolean {
    return this.allItems || index < this.prefix || this.indices.has(index);
  }

  add(other: Evaluation): void {
    if (other.allProperties) this.allProperties = true;
    else if (!this.allProperties) {
      for (const name of other.properties) this.properties.add(name);
    }
    if (other.allItems) this.allItems = true;
    else if (!this.allItems) {
      this.prefix = Math.max(this.prefix, other.prefix);
      for (const index of other.indices) this.indices.add(index);
    }
  }
}

/**
 * Whether a keyword the validator does not evaluate applies in `schema`, one
 * that evaluates properties or items when it is evaluated: `if` (with
 * `then` and `else`, section 10.2.2), `dependentSchemas`, and `$dynamicRef`,
 * which is not resolved.
 */
function appliesUnevaluatedKeyword(schema: Schema): boolean {
  return schema.if !== undefined || schema.dependentSchemas !== undefined ||
    schema.$dynamicRef !== undefined;
}

/**
 * Where a value sits in its parent. One per value: every schema applied to
 * the value (through `$ref`, `allOf`, `oneOf`, `anyOf`) shares it.
 */
interface ValueContext {
  /** The value is an array item. */
  arrayItem?: boolean;
  /** The value is the value of a property of `owner`'s value. */
  property?: { name: string; owner: ValueContext };
  /**
   * Property names that the schemas applied to this value require. Filled
   * while the value is validated, so it is complete only when validation
   * has finished: `allOf: [{properties: ...}, {required: ...}]` descends
   * into the properties before it sees what is required.
   */
  required?: Set<string>;
}

// ── Validator ──────────────────────────────────────────────────────

export class TreeValidator {
  private readonly registry?: SchemaRegistry;
  /**
   * Without a registry: one built for the schema being validated, on the
   * first `$ref`, for the length of a `validate` call.
   */
  private localRegistry?: SchemaRegistry;
  private localRoot?: Schema | boolean;
  private readonly direction?: "request" | "response";

  /**
   * Referenced schemas that are being validated right now, each with the
   * values it is being applied to. See `enterRef`.
   */
  private readonly activeRefs = new Map<
    Schema,
    { data: unknown; depth: number }[]
  >();

  /** Length of the data path at the root of the current `validate` call. */
  private rootDepth = 0;
  /** Whether the current `validate` call has reported the depth limit. */
  private depthReported = false;

  /**
   * `required` leaves of the current `validate` call that sit in the value
   * of a property. Whether that property is optional is known only when
   * validation has finished. See `ValueContext.required`.
   */
  private missingInProperty: {
    leaf: ValidationNode;
    property: { name: string; owner: ValueContext };
  }[] = [];

  constructor(options?: TreeValidatorOptions) {
    this.registry = options?.registry;
    this.direction = options?.direction;
  }

  /**
   * Validate data against a schema, returning a validation tree.
   *
   * @param data - The value to validate
   * @param schema - JSON Schema object, or a boolean. JSON Schema 2020-12
   *   treats `true` as "accept everything" and `false` as "reject everything".
   * @param schemaPath - JSON pointer to the schema (e.g., "#/paths/.../schema")
   * @param dataPath - Location prefix for paths (e.g., "body")
   */
  validate(
    data: unknown,
    schema: Schema | boolean,
    schemaPath: FragmentPointer,
    dataPath: string[],
  ): ValidationNode {
    const errors: ValidationNode[] = [];
    const path = parseFragmentPointer(schemaPath);

    this.rootDepth = dataPath.length;
    this.depthReported = false;
    this.missingInProperty = [];
    this.localRegistry = undefined;
    this.localRoot = schema;
    const base = this.registry?.baseOf(schemaPath) ?? DOCUMENT_BASE;
    try {
      this.validateSchema(
        data,
        schema,
        path,
        dataPath,
        errors,
        base,
        {},
        undefined,
      );
    } finally {
      // Empty after a normal return. An exception can leave entries behind.
      this.activeRefs.clear();
    }

    for (const { leaf, property } of this.missingInProperty) {
      if (property.owner.required?.has(property.name) !== true) {
        leaf.optionalProperty = property.name;
      }
    }
    this.missingInProperty = [];

    if (errors.length === 0) {
      return { valid: true, path: dataPath, schemaPath };
    }

    return {
      valid: false,
      path: dataPath,
      schemaPath,
      children: errors,
    };
  }

  /**
   * Core recursive validation. Collects error nodes into `errors`.
   * `base` is the base URI the schema's `$ref`s resolve against; it changes
   * at an `$id` and at each `$ref` (JSON Schema 2020-12 Core, 8.2).
   *
   * `schemaPath` is the structured position inside the schema tree. It
   * is a `PointerPath`, not a `FragmentPointer`: new segments are
   * appended via `[...schemaPath, segment]`, and the only time a
   * `FragmentPointer` is produced is when it leaves this module via a
   * `ValidationNode`, at which point we call `formatFragmentPointer`.
   *
   * `evaluation` is where what this schema evaluates is recorded, when a
   * schema applied to the same value has `unevaluatedProperties` or
   * `unevaluatedItems`; `undefined` otherwise.
   */
  private validateSchema(
    data: unknown,
    schema: Schema | boolean,
    schemaPath: PointerPath,
    dataPath: string[],
    errors: ValidationNode[],
    base: string,
    context: ValueContext,
    evaluation: Evaluation | undefined,
  ): void {
    if (dataPath.length - this.rootDepth > MAX_VALIDATION_DEPTH) {
      if (!this.depthReported) {
        this.depthReported = true;
        errors.push({
          valid: false,
          keyword: "depth",
          path: dataPath,
          schemaPath: formatFragmentPointer(schemaPath),
          message:
            `Value is nested deeper than ${MAX_VALIDATION_DEPTH} levels. Content below this point was not validated`,
          expected: MAX_VALIDATION_DEPTH,
        });
      }
      return;
    }

    // Boolean schema (JSON Schema 2020-12: false rejects all, true accepts all)
    if (typeof schema === "boolean") {
      if (!schema) {
        errors.push({
          valid: false,
          keyword: "false",
          path: dataPath,
          schemaPath: formatFragmentPointer(schemaPath),
          message: "Schema is false; no value is valid",
        });
      }
      return;
    }

    // An $id starts a schema resource: the base URI inside it is its own.
    // Which $id counts (none in an OpenAPI 3.0 document) is the index's to
    // say.
    if (typeof schema.$id === "string") {
      base = this.resolver().baseInside(schema.$id, base);
    }

    // A schema with unevaluated* sees what its own keywords and the schemas
    // applied through it evaluated, and nothing else: not its siblings
    // (2020-12 Core, section 11). The others record where their caller
    // asked them to.
    const own = schema.unevaluatedProperties !== undefined ||
        schema.unevaluatedItems !== undefined
      ? new Evaluation()
      : undefined;
    const evaluated = own ?? evaluation;
    if (evaluated !== undefined && appliesUnevaluatedKeyword(schema)) {
      evaluated.unknown();
    }

    // $ref: an in-place applicator. In JSON Schema 2020-12, the keywords
    // beside it apply too; they are validated below like those of any
    // schema.
    if (schema.$ref) {
      this.applyRef(
        data,
        schema.$ref,
        dataPath,
        errors,
        base,
        context,
        evaluated,
      );
    }

    // Composition keywords, create tree nodes
    if (schema.oneOf) {
      this.validateOneOf(
        data,
        schema.oneOf,
        schemaPath,
        dataPath,
        errors,
        base,
        context,
        evaluated,
      );
    }
    if (schema.anyOf) {
      this.validateAnyOf(
        data,
        schema.anyOf,
        schemaPath,
        dataPath,
        errors,
        base,
        context,
        evaluated,
      );
    }
    if (schema.allOf) {
      this.validateAllOf(
        data,
        schema.allOf,
        schemaPath,
        dataPath,
        errors,
        base,
        context,
        evaluated,
      );
    }

    // not: data must NOT validate against the inner schema.
    // No inner errors means the data matched, so `not` rejects. What the
    // inner schema evaluates never counts: when `not` holds, it failed.
    if (schema.not !== undefined) {
      const innerErrors: ValidationNode[] = [];
      this.validateSchema(
        data,
        schema.not,
        [...schemaPath, "not"],
        dataPath,
        innerErrors,
        base,
        context,
        undefined,
      );
      if (innerErrors.length === 0) {
        errors.push({
          keyword: "not",
          path: dataPath,
          schemaPath: formatFragmentPointer(schemaPath),
          valid: false,
          message: "Value must not match the schema in 'not'",
        });
      }
    }

    // type
    if (schema.type !== undefined) {
      this.validateType(data, schema, schemaPath, dataPath, errors, context);
    }

    // enum
    if (schema.enum !== undefined) {
      this.validateEnum(data, schema.enum, schemaPath, dataPath, errors);
    }

    // const
    if (schema.const !== undefined) {
      this.validateConst(data, schema.const, schemaPath, dataPath, errors);
    }

    // Object validation
    if (isPlainObject(data)) {
      const obj = data;

      if (schema.required) {
        const required = this.filterRequired(
          schema.required,
          schema.properties,
        );
        if (required.length > 0) {
          context.required ??= new Set();
          for (const field of required) context.required.add(field);
          this.validateRequired(
            obj,
            required,
            schemaPath,
            dataPath,
            errors,
            context,
          );
        }
      }

      if (schema.dependentRequired) {
        this.validateDependentRequired(
          obj,
          schema,
          schemaPath,
          dataPath,
          errors,
          context,
        );
      }

      // properties (applicator, flattened)
      const evaluatedProps = new Set<string>();
      if (schema.properties) {
        this.validateProperties(
          obj,
          schema.properties,
          schemaPath,
          dataPath,
          errors,
          base,
          evaluatedProps,
          context,
          evaluated,
        );
      }

      // patternProperties is not evaluated: see `REGEX_KEYWORDS`. Any
      // property name may match one of its patterns, so no property of
      // this object can be called additional, or unevaluated.
      const anyNameMayBeCovered = schema.patternProperties !== undefined &&
        Object.keys(schema.patternProperties).length > 0;
      if (anyNameMayBeCovered && evaluated !== undefined) {
        evaluated.allProperties = true;
      }

      // additionalProperties
      if (schema.additionalProperties !== undefined && !anyNameMayBeCovered) {
        this.validateAdditionalProperties(
          obj,
          schema,
          schemaPath,
          dataPath,
          errors,
          base,
          evaluatedProps,
          context,
        );
        // It applies to every property `properties` does not name.
        if (evaluated !== undefined) evaluated.allProperties = true;
      }

      if (schema.propertyNames !== undefined) {
        this.validatePropertyNames(
          obj,
          schema.propertyNames,
          schemaPath,
          dataPath,
          errors,
          base,
        );
      }

      // minProperties / maxProperties
      if (
        schema.minProperties !== undefined &&
        Object.keys(obj).length < schema.minProperties
      ) {
        errors.push({
          valid: false,
          keyword: "minProperties",
          path: dataPath,
          schemaPath: formatFragmentPointer(schemaPath),
          expected: schema.minProperties,
          actual: Object.keys(obj).length,
        });
      }
      if (
        schema.maxProperties !== undefined &&
        Object.keys(obj).length > schema.maxProperties
      ) {
        errors.push({
          valid: false,
          keyword: "maxProperties",
          path: dataPath,
          schemaPath: formatFragmentPointer(schemaPath),
          expected: schema.maxProperties,
          actual: Object.keys(obj).length,
        });
      }
    }

    // String validation
    if (typeof data === "string") {
      this.validateString(data, schema, schemaPath, dataPath, errors);
    }

    // Numeric validation
    if (typeof data === "number") {
      this.validateNumber(data, schema, schemaPath, dataPath, errors);
    }

    // Array validation
    if (Array.isArray(data)) {
      this.validateArray(
        data,
        schema,
        schemaPath,
        dataPath,
        errors,
        base,
        evaluated,
      );
    }

    if (own !== undefined) {
      if (schema.unevaluatedProperties !== undefined && isPlainObject(data)) {
        this.validateUnevaluatedProperties(
          data,
          schema.unevaluatedProperties,
          own,
          schemaPath,
          dataPath,
          errors,
          base,
          context,
        );
      }
      if (schema.unevaluatedItems !== undefined && Array.isArray(data)) {
        this.validateUnevaluatedItems(
          data,
          schema.unevaluatedItems,
          own,
          schemaPath,
          dataPath,
          errors,
          base,
        );
      }
      // unevaluated* apply to what is left, so after them everything is
      // evaluated.
      if (evaluation !== undefined) {
        evaluation.add(own);
        if (schema.unevaluatedProperties !== undefined) {
          evaluation.allProperties = true;
        }
        if (schema.unevaluatedItems !== undefined) evaluation.allItems = true;
      }
    }
  }

  // ── Type validation ──────────────────────────────────────────────

  private validateType(
    data: unknown,
    schema: Schema,
    schemaPath: PointerPath,
    dataPath: string[],
    errors: ValidationNode[],
    context: ValueContext,
  ): void {
    const actualType = getJsonType(data);
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];

    // OpenAPI 3.0 nullable support
    if (schema.nullable === true && data === null) return;

    const matches = types.some((t) => {
      if (t === actualType) return true;
      // "integer" also accepts numbers that are integers
      if (
        t === "integer" && actualType === "number" && Number.isInteger(data)
      ) return true;
      return false;
    });

    if (!matches) {
      errors.push({
        valid: false,
        keyword: "type",
        path: dataPath,
        schemaPath: formatFragmentPointer(schemaPath),
        expected: Array.isArray(schema.type) ? schema.type : schema.type,
        actual: data === null ? null : actualType,
        arrayItem: context?.arrayItem || undefined,
      });
    }
  }

  // ── Required validation ──────────────────────────────────────────

  /**
   * Filter required fields based on validation direction.
   * In request direction, readOnly properties are excluded.
   * In response direction, writeOnly properties are excluded.
   */
  private filterRequired(
    required: string[],
    properties: Record<string, Schema | boolean> | undefined,
  ): string[] {
    if (!this.direction || !properties) return required;

    return required.filter((field) => {
      const propSchema = getOwn(properties, field);
      if (!propSchema || typeof propSchema !== "object") return true;

      if (this.direction === "request" && propSchema.readOnly === true) {
        return false;
      }
      if (this.direction === "response" && propSchema.writeOnly === true) {
        return false;
      }
      return true;
    });
  }

  private validateRequired(
    obj: Record<string, unknown>,
    required: string[],
    schemaPath: PointerPath,
    dataPath: string[],
    errors: ValidationNode[],
    context: ValueContext,
  ): void {
    for (const field of required) {
      if (!Object.hasOwn(obj, field)) {
        const leaf: ValidationNode = {
          valid: false,
          keyword: "required",
          path: dataPath,
          schemaPath: formatFragmentPointer(schemaPath),
          field,
          expected: field,
        };
        errors.push(leaf);
        if (context.property !== undefined) {
          this.missingInProperty.push({ leaf, property: context.property });
        }
      }
    }
  }

  /**
   * dependentRequired (2020-12 Validation, section 6.5.4): when a property
   * is present, the properties it names are required. Filtered by
   * direction like `required`.
   */
  private validateDependentRequired(
    obj: Record<string, unknown>,
    schema: Schema,
    schemaPath: PointerPath,
    dataPath: string[],
    errors: ValidationNode[],
    context: ValueContext,
  ): void {
    for (
      const [trigger, dependents] of Object.entries(
        schema.dependentRequired ?? {},
      )
    ) {
      if (!Object.hasOwn(obj, trigger)) continue;
      const required = this.filterRequired(dependents, schema.properties);
      if (required.length === 0) continue;
      context.required ??= new Set();
      for (const field of required) {
        context.required.add(field);
        if (Object.hasOwn(obj, field)) continue;
        const leaf: ValidationNode = {
          valid: false,
          keyword: "dependentRequired",
          path: dataPath,
          schemaPath: formatFragmentPointer(schemaPath),
          field,
          expected: field,
          dependsOn: trigger,
          message: `Missing property ${JSON.stringify(field)}, required when ${
            JSON.stringify(trigger)
          } is present`,
        };
        errors.push(leaf);
        if (context.property !== undefined) {
          this.missingInProperty.push({ leaf, property: context.property });
        }
      }
    }
  }

  // ── Properties (applicator, flattened) ──────────────────────────

  private validateProperties(
    obj: Record<string, unknown>,
    properties: Record<string, Schema | boolean>,
    schemaPath: PointerPath,
    dataPath: string[],
    errors: ValidationNode[],
    base: string,
    evaluatedProps: Set<string>,
    owner: ValueContext,
    evaluated: Evaluation | undefined,
  ): void {
    for (const [propName, propSchema] of Object.entries(properties)) {
      evaluatedProps.add(propName);
      if (Object.hasOwn(obj, propName)) {
        evaluated?.properties.add(propName);
        this.validateSchema(
          obj[propName],
          propSchema,
          [...schemaPath, "properties", propName],
          [...dataPath, propName],
          errors,
          base,
          { property: { name: propName, owner } },
          undefined,
        );
      }
    }
  }

  /**
   * propertyNames (2020-12 Core, section 10.3.2.4): every property name,
   * as a string, is valid against the schema. One leaf per name that is
   * not, on the object: the name is wrong, not its value.
   */
  private validatePropertyNames(
    obj: Record<string, unknown>,
    names: Schema | boolean,
    schemaPath: PointerPath,
    dataPath: string[],
    errors: ValidationNode[],
    base: string,
  ): void {
    const namesPath: PointerPath = [...schemaPath, "propertyNames"];
    for (const name of Object.keys(obj)) {
      const nameErrors: ValidationNode[] = [];
      this.validateSchema(
        name,
        names,
        namesPath,
        dataPath,
        nameErrors,
        base,
        {},
        undefined,
      );
      const first = nameErrors[0];
      if (first === undefined) continue;
      errors.push({
        valid: false,
        keyword: "propertyNames",
        path: dataPath,
        schemaPath: formatFragmentPointer(schemaPath),
        field: name,
        actual: name,
        message: `Property name ${
          JSON.stringify(name)
        } is not allowed by propertyNames: ${describeNameFailure(first)}`,
      });
    }
  }

  /**
   * unevaluatedProperties (2020-12 Core, section 11.3): applies to every
   * property that none of the schemas applied to the object evaluated.
   */
  private validateUnevaluatedProperties(
    obj: Record<string, unknown>,
    unevaluated: Schema | boolean,
    evaluation: Evaluation,
    schemaPath: PointerPath,
    dataPath: string[],
    errors: ValidationNode[],
    base: string,
    owner: ValueContext,
  ): void {
    if (unevaluated === true || evaluation.allProperties) return;
    for (const name of Object.keys(obj)) {
      if (evaluation.hasProperty(name)) continue;
      if (unevaluated === false) {
        errors.push({
          valid: false,
          keyword: "unevaluatedProperties",
          path: dataPath,
          schemaPath: formatFragmentPointer(schemaPath),
          field: name,
          expected: false,
        });
        continue;
      }
      this.validateSchema(
        obj[name],
        unevaluated,
        [...schemaPath, "unevaluatedProperties"],
        [...dataPath, name],
        errors,
        base,
        { property: { name, owner } },
        undefined,
      );
    }
  }

  /**
   * unevaluatedItems (2020-12 Core, section 11.2): applies to every item
   * that none of the schemas applied to the array evaluated. With `false`,
   * one leaf on the array names them all.
   */
  private validateUnevaluatedItems(
    array: unknown[],
    unevaluated: Schema | boolean,
    evaluation: Evaluation,
    schemaPath: PointerPath,
    dataPath: string[],
    errors: ValidationNode[],
    base: string,
  ): void {
    if (unevaluated === true || evaluation.allItems) return;
    const indices: number[] = [];
    for (let i = 0; i < array.length; i++) {
      if (!evaluation.hasItem(i)) indices.push(i);
    }
    if (indices.length === 0) return;
    if (unevaluated === false) {
      const list = indices.join(", ");
      errors.push({
        valid: false,
        keyword: "unevaluatedItems",
        path: dataPath,
        schemaPath: formatFragmentPointer(schemaPath),
        expected: false,
        actual: indices,
        message: indices.length === 1
          ? `Item at ${list} is not evaluated by any schema, and unevaluatedItems is false`
          : `Items at ${list} are not evaluated by any schema, and unevaluatedItems is false`,
      });
      return;
    }
    for (const i of indices) {
      this.validateSchema(
        array[i],
        unevaluated,
        [...schemaPath, "unevaluatedItems"],
        [...dataPath, String(i)],
        errors,
        base,
        { arrayItem: true },
        undefined,
      );
    }
  }

  // ── Additional Properties ────────────────────────────────────────

  private validateAdditionalProperties(
    obj: Record<string, unknown>,
    schema: Schema,
    schemaPath: PointerPath,
    dataPath: string[],
    errors: ValidationNode[],
    base: string,
    evaluatedProps: Set<string>,
    owner: ValueContext,
  ): void {
    for (const propName of Object.keys(obj)) {
      if (evaluatedProps.has(propName)) continue;

      if (schema.additionalProperties === false) {
        errors.push({
          valid: false,
          keyword: "additionalProperties",
          path: dataPath,
          schemaPath: formatFragmentPointer(schemaPath),
          field: propName,
          expected: false,
        });
      } else if (
        typeof schema.additionalProperties === "object" &&
        schema.additionalProperties !== null
      ) {
        this.validateSchema(
          obj[propName],
          schema.additionalProperties,
          [...schemaPath, "additionalProperties"],
          [...dataPath, propName],
          errors,
          base,
          { property: { name: propName, owner } },
          undefined,
        );
      }
    }
  }

  // ── Enum / Const ─────────────────────────────────────────────────

  private validateEnum(
    data: unknown,
    enumValues: unknown[],
    schemaPath: PointerPath,
    dataPath: string[],
    errors: ValidationNode[],
  ): void {
    if (!enumValues.some((v) => jsonEqual(v, data))) {
      errors.push({
        valid: false,
        keyword: "enum",
        path: dataPath,
        schemaPath: formatFragmentPointer(schemaPath),
        expected: enumValues,
        actual: data,
      });
    }
  }

  private validateConst(
    data: unknown,
    constValue: unknown,
    schemaPath: PointerPath,
    dataPath: string[],
    errors: ValidationNode[],
  ): void {
    if (!jsonEqual(data, constValue)) {
      errors.push({
        valid: false,
        keyword: "const",
        path: dataPath,
        schemaPath: formatFragmentPointer(schemaPath),
        expected: constValue,
        actual: data,
      });
    }
  }

  // ── String validation ────────────────────────────────────────────

  private validateString(
    data: string,
    schema: Schema,
    schemaPath: PointerPath,
    dataPath: string[],
    errors: ValidationNode[],
  ): void {
    if (schema.minLength !== undefined || schema.maxLength !== undefined) {
      const length = characterCount(data);

      if (schema.minLength !== undefined && length < schema.minLength) {
        errors.push({
          valid: false,
          keyword: "minLength",
          path: dataPath,
          schemaPath: formatFragmentPointer(schemaPath),
          expected: schema.minLength,
          actual: length,
        });
      }

      if (schema.maxLength !== undefined && length > schema.maxLength) {
        errors.push({
          valid: false,
          keyword: "maxLength",
          path: dataPath,
          schemaPath: formatFragmentPointer(schemaPath),
          expected: schema.maxLength,
          actual: length,
        });
      }
    }

    // `pattern` is not evaluated: see `REGEX_KEYWORDS`.

    if (schema.format !== undefined) {
      if (!validateFormat(data, schema.format)) {
        errors.push({
          valid: false,
          keyword: "format",
          path: dataPath,
          schemaPath: formatFragmentPointer(schemaPath),
          expected: schema.format,
          actual: data,
        });
      }
    }
  }

  // ── Numeric validation ───────────────────────────────────────────

  private validateNumber(
    data: number,
    schema: Schema,
    schemaPath: PointerPath,
    dataPath: string[],
    errors: ValidationNode[],
  ): void {
    if (schema.minimum !== undefined && data < schema.minimum) {
      errors.push({
        valid: false,
        keyword: "minimum",
        path: dataPath,
        schemaPath: formatFragmentPointer(schemaPath),
        expected: schema.minimum,
        actual: data,
      });
    }
    if (schema.maximum !== undefined && data > schema.maximum) {
      errors.push({
        valid: false,
        keyword: "maximum",
        path: dataPath,
        schemaPath: formatFragmentPointer(schemaPath),
        expected: schema.maximum,
        actual: data,
      });
    }
    if (
      typeof schema.exclusiveMinimum === "number" &&
      data <= schema.exclusiveMinimum
    ) {
      errors.push({
        valid: false,
        keyword: "exclusiveMinimum",
        path: dataPath,
        schemaPath: formatFragmentPointer(schemaPath),
        expected: schema.exclusiveMinimum,
        actual: data,
      });
    } else if (
      schema.exclusiveMinimum === true && schema.minimum !== undefined &&
      data <= schema.minimum
    ) {
      errors.push({
        valid: false,
        keyword: "exclusiveMinimum",
        path: dataPath,
        schemaPath: formatFragmentPointer(schemaPath),
        expected: schema.minimum,
        actual: data,
      });
    }
    if (
      typeof schema.exclusiveMaximum === "number" &&
      data >= schema.exclusiveMaximum
    ) {
      errors.push({
        valid: false,
        keyword: "exclusiveMaximum",
        path: dataPath,
        schemaPath: formatFragmentPointer(schemaPath),
        expected: schema.exclusiveMaximum,
        actual: data,
      });
    } else if (
      schema.exclusiveMaximum === true && schema.maximum !== undefined &&
      data >= schema.maximum
    ) {
      errors.push({
        valid: false,
        keyword: "exclusiveMaximum",
        path: dataPath,
        schemaPath: formatFragmentPointer(schemaPath),
        expected: schema.maximum,
        actual: data,
      });
    }
    if (schema.multipleOf !== undefined && schema.multipleOf > 0) {
      const division = data / schema.multipleOf;
      const rounded = Math.round(division);
      const isMultiple = Math.abs(division - rounded) <
        Number.EPSILON * Math.max(Math.abs(division), Math.abs(rounded));

      if (!isMultiple && data !== 0) {
        errors.push({
          valid: false,
          keyword: "multipleOf",
          path: dataPath,
          schemaPath: formatFragmentPointer(schemaPath),
          expected: schema.multipleOf,
          actual: data,
        });
      }
    }
  }

  // ── Array validation ─────────────────────────────────────────────

  private validateArray(
    data: unknown[],
    schema: Schema,
    schemaPath: PointerPath,
    dataPath: string[],
    errors: ValidationNode[],
    base: string,
    evaluated: Evaluation | undefined,
  ): void {
    if (schema.minItems !== undefined && data.length < schema.minItems) {
      errors.push({
        valid: false,
        keyword: "minItems",
        path: dataPath,
        schemaPath: formatFragmentPointer(schemaPath),
        expected: schema.minItems,
        actual: data.length,
      });
    }

    if (schema.maxItems !== undefined && data.length > schema.maxItems) {
      errors.push({
        valid: false,
        keyword: "maxItems",
        path: dataPath,
        schemaPath: formatFragmentPointer(schemaPath),
        expected: schema.maxItems,
        actual: data.length,
      });
    }

    // prefixItems: the item at each position against the schema at that
    // position (2020-12 Core, section 10.3.1.1).
    const prefixItems = schema.prefixItems ?? [];
    for (let i = 0; i < prefixItems.length && i < data.length; i++) {
      const itemSchema = prefixItems[i];
      if (itemSchema === undefined) continue;
      this.validateSchema(
        data[i],
        itemSchema,
        [...schemaPath, "prefixItems", String(i)],
        [...dataPath, String(i)],
        errors,
        base,
        { arrayItem: true },
        undefined,
      );
    }
    if (evaluated !== undefined) {
      evaluated.prefix = Math.max(evaluated.prefix, prefixItems.length);
    }

    // items: the items after those of prefixItems (section 10.3.1.2). The
    // array form of earlier drafts is not read; OpenAPI does not allow it.
    const items = schema.items;
    if (items !== undefined && evaluated !== undefined) {
      evaluated.allItems = true;
    }
    if (items === false) {
      if (data.length > prefixItems.length) {
        errors.push({
          valid: false,
          keyword: "items",
          path: dataPath,
          schemaPath: formatFragmentPointer(schemaPath),
          expected: prefixItems.length,
          actual: data.length,
          message:
            `Array has ${data.length} items. The schema allows at most ${prefixItems.length} (items: false)`,
        });
      }
    } else if (
      items !== undefined && items !== true && !Array.isArray(items)
    ) {
      for (let i = prefixItems.length; i < data.length; i++) {
        this.validateSchema(
          data[i],
          items,
          [...schemaPath, "items"],
          [...dataPath, String(i)],
          errors,
          base,
          { arrayItem: true },
          undefined,
        );
      }
    }

    if (schema.contains !== undefined) {
      this.validateContains(
        data,
        schema,
        schema.contains,
        schemaPath,
        dataPath,
        errors,
        base,
        evaluated,
      );
    }

    if (schema.uniqueItems === true) {
      const seen = new Set<string>();
      for (let i = 0; i < data.length; i++) {
        const key = jsonKey(data[i]);
        if (seen.has(key)) {
          errors.push({
            valid: false,
            keyword: "uniqueItems",
            path: dataPath,
            schemaPath: formatFragmentPointer(schemaPath),
            message: `Duplicate item at index ${i}`,
            expected: true,
            actual: false,
          });
          break;
        }
        seen.add(key);
      }
    }
  }

  /**
   * contains, with minContains and maxContains (2020-12 Core, section
   * 10.3.1.3; Validation, sections 6.4.4 and 6.4.5): how many items are
   * valid against the schema. The items that are count as evaluated.
   * Whether one item matches is not an error of the item, so the errors
   * of the items are not reported; one leaf on the array gives the count.
   */
  private validateContains(
    data: unknown[],
    schema: Schema,
    contains: Schema | boolean,
    schemaPath: PointerPath,
    dataPath: string[],
    errors: ValidationNode[],
    base: string,
    evaluated: Evaluation | undefined,
  ): void {
    const min = schema.minContains ?? 1;
    const max = schema.maxContains;
    // Every item has to be tried when the count is bounded above or the
    // matches are evaluated items; otherwise up to `min` matches.
    const countAll = max !== undefined || evaluated !== undefined;
    const containsPath: PointerPath = [...schemaPath, "contains"];
    let matches = 0;
    for (let i = 0; i < data.length; i++) {
      if (!countAll && matches >= min) break;
      const itemErrors: ValidationNode[] = [];
      this.validateSchema(
        data[i],
        contains,
        containsPath,
        [...dataPath, String(i)],
        itemErrors,
        base,
        { arrayItem: true },
        undefined,
      );
      if (itemErrors.length > 0) continue;
      matches++;
      evaluated?.indices.add(i);
    }

    if (matches < min) {
      errors.push({
        valid: false,
        keyword: schema.minContains !== undefined ? "minContains" : "contains",
        path: dataPath,
        schemaPath: formatFragmentPointer(schemaPath),
        expected: min,
        actual: matches,
        message:
          `Array has ${matches} items that match contains. At least ${min} must`,
      });
    }
    if (max !== undefined && matches > max) {
      errors.push({
        valid: false,
        keyword: "maxContains",
        path: dataPath,
        schemaPath: formatFragmentPointer(schemaPath),
        expected: max,
        actual: matches,
        message:
          `Array has ${matches} items that match contains. At most ${max} may`,
      });
    }
  }

  // ── Composition ──────────────────────────────────────────────────

  /**
   * Which variants' evaluations count: those of the variants that hold,
   * when the composition holds; all of them when it fails (see
   * `Evaluation`).
   */
  private static addVariantEvaluations(
    evaluation: Evaluation | undefined,
    variants: { node: ValidationNode; evaluation: Evaluation | undefined }[],
    holds: boolean,
  ): void {
    if (evaluation === undefined) return;
    for (const variant of variants) {
      if (variant.evaluation === undefined) continue;
      if (holds && !variant.node.valid) continue;
      evaluation.add(variant.evaluation);
    }
  }

  private validateOneOf(
    data: unknown,
    variants: (Schema | boolean)[],
    schemaPath: PointerPath,
    dataPath: string[],
    errors: ValidationNode[],
    base: string,
    context: ValueContext,
    evaluation: Evaluation | undefined,
  ): void {
    const variantResults: ValidationNode[] = [];
    const evaluations: {
      node: ValidationNode;
      evaluation: Evaluation | undefined;
    }[] = [];

    for (let i = 0; i < variants.length; i++) {
      const variant = variants[i];
      if (variant === undefined) continue;

      const variantPath: PointerPath = [...schemaPath, "oneOf", String(i)];
      const variantErrors: ValidationNode[] = [];
      const variantEvaluation = evaluation !== undefined
        ? new Evaluation()
        : undefined;
      this.validateSchema(
        data,
        variant,
        variantPath,
        dataPath,
        variantErrors,
        base,
        context,
        variantEvaluation,
      );

      const valid = variantErrors.length === 0;
      const variantNode: ValidationNode = {
        valid,
        path: dataPath,
        schemaPath: formatFragmentPointer(variantPath),
        variantIndex: i,
        children: variantErrors.length > 0 ? variantErrors : undefined,
      };
      variantResults.push(variantNode);
      evaluations.push({ node: variantNode, evaluation: variantEvaluation });
    }

    const matchCount = variantResults.filter((v) => v.valid).length;
    TreeValidator.addVariantEvaluations(
      evaluation,
      evaluations,
      matchCount === 1,
    );

    // Exactly one match → valid (standard oneOf)
    if (matchCount === 1) return;

    // Zero or multiple matches → composition failure.
    // schemaPath points to the schema containing `oneOf`, matching the
    // leaf keyword convention (the `keyword` field carries "oneOf").
    errors.push({
      valid: false,
      keyword: "oneOf",
      path: dataPath,
      schemaPath: formatFragmentPointer(schemaPath),
      children: variantResults,
    });
  }

  private validateAnyOf(
    data: unknown,
    variants: (Schema | boolean)[],
    schemaPath: PointerPath,
    dataPath: string[],
    errors: ValidationNode[],
    base: string,
    context: ValueContext,
    evaluation: Evaluation | undefined,
  ): void {
    const variantResults: ValidationNode[] = [];
    const evaluations: {
      node: ValidationNode;
      evaluation: Evaluation | undefined;
    }[] = [];

    for (let i = 0; i < variants.length; i++) {
      const variant = variants[i];
      if (variant === undefined) continue;

      const variantPath: PointerPath = [...schemaPath, "anyOf", String(i)];
      const variantErrors: ValidationNode[] = [];
      const variantEvaluation = evaluation !== undefined
        ? new Evaluation()
        : undefined;
      this.validateSchema(
        data,
        variant,
        variantPath,
        dataPath,
        variantErrors,
        base,
        context,
        variantEvaluation,
      );

      const valid = variantErrors.length === 0;
      const variantNode: ValidationNode = {
        valid,
        path: dataPath,
        schemaPath: formatFragmentPointer(variantPath),
        variantIndex: i,
        children: variantErrors.length > 0 ? variantErrors : undefined,
      };
      variantResults.push(variantNode);
      evaluations.push({ node: variantNode, evaluation: variantEvaluation });
    }

    const hasMatch = variantResults.some((v) => v.valid);
    TreeValidator.addVariantEvaluations(evaluation, evaluations, hasMatch);

    if (hasMatch) return;

    // schemaPath points to the schema containing `anyOf`, matching the
    // leaf keyword convention (the `keyword` field carries "anyOf").
    errors.push({
      valid: false,
      keyword: "anyOf",
      path: dataPath,
      schemaPath: formatFragmentPointer(schemaPath),
      children: variantResults,
    });
  }

  private validateAllOf(
    data: unknown,
    subschemas: (Schema | boolean)[],
    schemaPath: PointerPath,
    dataPath: string[],
    errors: ValidationNode[],
    base: string,
    context: ValueContext,
    evaluation: Evaluation | undefined,
  ): void {
    const childResults: ValidationNode[] = [];
    const members: {
      schema: Schema | boolean;
      path: PointerPath;
      errors: ValidationNode[];
    }[] = [];
    let allValid = true;

    for (let i = 0; i < subschemas.length; i++) {
      const sub = subschemas[i];
      if (sub === undefined) continue;

      // Every member records into the same evaluation: when one fails, so
      // does the allOf (see `Evaluation`).
      const subPath: PointerPath = [...schemaPath, "allOf", String(i)];
      const subErrors: ValidationNode[] = [];
      this.validateSchema(
        data,
        sub,
        subPath,
        dataPath,
        subErrors,
        base,
        context,
        evaluation,
      );

      const valid = subErrors.length === 0;
      if (!valid) allValid = false;

      childResults.push({
        valid,
        path: dataPath,
        schemaPath: formatFragmentPointer(subPath),
        children: subErrors.length > 0 ? subErrors : undefined,
      });
      members.push({ schema: sub, path: subPath, errors: subErrors });
    }

    if (allValid) return;

    if (isPlainObject(data) && members.length > 1) {
      this.markSiblingEvaluations(data, members, dataPath, base);
    }

    // schemaPath points to the schema containing `allOf`, matching the
    // leaf keyword convention (the `keyword` field carries "allOf").
    errors.push({
      valid: false,
      keyword: "allOf",
      path: dataPath,
      schemaPath: formatFragmentPointer(schemaPath),
      children: childResults,
    });
  }

  /**
   * Mark the closing leaves of each member of a failed allOf (an
   * `additionalProperties` or `unevaluatedProperties` leaf about the
   * allOf's own value) whose property another member evaluates
   * (`evaluatedBySibling`). What a member evaluates is found by applying
   * it again, with an evaluation; only for an allOf that failed with such
   * a leaf, so valid requests pay nothing.
   */
  private markSiblingEvaluations(
    data: Record<string, unknown>,
    members: {
      schema: Schema | boolean;
      path: PointerPath;
      errors: ValidationNode[];
    }[],
    dataPath: string[],
    base: string,
  ): void {
    const closing = members.map((member) =>
      closingLeaves(member.errors, dataPath.length)
    );
    if (closing.every((leaves) => leaves.length === 0)) return;

    const evaluations = members.map((member) => {
      const evaluation = new Evaluation();
      this.validateSchema(
        data,
        member.schema,
        member.path,
        dataPath,
        [],
        base,
        {},
        evaluation,
      );
      return evaluation;
    });

    closing.forEach((leaves, i) => {
      for (const leaf of leaves) {
        const name = leaf.field;
        if (name === undefined) continue;
        if (
          evaluations.some((evaluation, j) =>
            j !== i && evaluation.hasProperty(name)
          )
        ) {
          leaf.evaluatedBySibling = true;
        }
      }
    });
  }

  // ── $ref resolution ──────────────────────────────────────────────

  /**
   * Apply the schema `ref` names to `data`, at the location the schema is
   * at and with the base URI there. A reference that does not resolve
   * states no constraint: the startup analysis reports it (E1004). What
   * the schema it names would evaluate is not known.
   */
  private applyRef(
    data: unknown,
    ref: string,
    dataPath: string[],
    errors: ValidationNode[],
    base: string,
    context: ValueContext,
    evaluation: Evaluation | undefined,
  ): void {
    const target = this.followRef(ref, base);
    if (target === undefined) {
      evaluation?.unknown();
      return;
    }
    const refPath: PointerPath = parseFragmentPointer(target.pointer);
    if (typeof target.schema === "boolean") {
      this.validateSchema(
        data,
        target.schema,
        refPath,
        dataPath,
        errors,
        target.base,
        context,
        evaluation,
      );
      return;
    }
    if (!this.enterRef(target.schema, data, dataPath.length)) {
      // The application in progress records what the schema evaluates,
      // possibly elsewhere than here. Nothing may be called unevaluated
      // for want of it.
      evaluation?.unknown();
      return;
    }
    try {
      this.validateSchema(
        data,
        target.schema,
        refPath,
        dataPath,
        errors,
        target.base,
        context,
        evaluation,
      );
    } finally {
      this.leaveRef(target.schema);
    }
  }

  /**
   * Resolve a $ref against `base`, and keep resolving while the result is
   * nothing but another $ref. Returns the first schema that says
   * something, where it is, and the base URI there.
   *
   * A loop instead of recursion: the length of such a chain is up to the
   * spec. `undefined` when a reference does not resolve, or when the chain
   * leads back to itself. A chain that only refers to itself states no
   * constraint, so the caller treats it like an unresolved reference: it
   * accepts.
   */
  private followRef(
    ref: string,
    base: string,
  ):
    | { schema: Schema | boolean; pointer: FragmentPointer; base: string }
    | undefined {
    const resolver = this.resolver();
    let current = resolver.resolveRef(ref, base);
    let seen: Set<FragmentPointer> | undefined;
    while (current !== undefined) {
      const { raw } = current;
      if (
        typeof raw === "boolean" || typeof raw.$ref !== "string" ||
        Object.keys(raw).length !== 1
      ) {
        return { schema: raw, pointer: current.pointer, base: current.base };
      }
      seen ??= new Set();
      if (seen.has(current.pointer)) return undefined;
      seen.add(current.pointer);
      current = resolver.resolveRef(raw.$ref, current.base);
    }
    return undefined;
  }

  /**
   * The registry references resolve through: the one given, or one built
   * for the schema of this `validate` call.
   */
  private resolver(): SchemaRegistry {
    if (this.registry) return this.registry;
    this.localRegistry ??= SchemaRegistry.fromSpec(this.localRoot ?? {});
    return this.localRegistry;
  }

  /**
   * Note that `schema` is about to be applied to `data` through a $ref.
   * Returns false when that same application is already in progress, which
   * means references lead back to the schema without having moved to a
   * child of the value: `A: {allOf: [{$ref: A}]}`. Validating again would
   * never end, and repeating a check that is already running adds nothing,
   * so the caller skips it. Everything else the schema says is checked by
   * the application that is in progress.
   *
   * `depth` is the length of the data path. A recursive schema that moves
   * into the value (a tree of nodes) reaches the schema again at a greater
   * depth and is validated normally.
   */
  private enterRef(schema: Schema, data: unknown, depth: number): boolean {
    const active = this.activeRefs.get(schema);
    if (active === undefined) {
      this.activeRefs.set(schema, [{ data, depth }]);
      return true;
    }
    for (const entry of active) {
      if (entry.depth === depth && entry.data === data) return false;
    }
    active.push({ data, depth });
    return true;
  }

  private leaveRef(schema: Schema): void {
    const active = this.activeRefs.get(schema);
    if (active === undefined) return;
    active.pop();
    if (active.length === 0) this.activeRefs.delete(schema);
  }
}

// ── Utilities ──────────────────────────────────────────────────────

/**
 * The `additionalProperties` and `unevaluatedProperties` leaves of `errors`
 * about the value at data path length `depth`: those of the schema itself
 * and of the compositions inside it, not those of the values below.
 */
function closingLeaves(
  errors: ValidationNode[],
  depth: number,
): ValidationNode[] {
  const found: ValidationNode[] = [];
  const pending = [...errors];
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    if (node.path.length !== depth) continue;
    if (
      node.keyword === "additionalProperties" ||
      node.keyword === "unevaluatedProperties"
    ) {
      found.push(node);
    }
    if (node.children !== undefined) pending.push(...node.children);
  }
  return found;
}

/**
 * Why a property name failed `propertyNames`, from the first leaf of its
 * validation, as the end of a sentence.
 */
function describeNameFailure(leaf: ValidationNode): string {
  switch (leaf.keyword) {
    case "maxLength":
      return `longer than ${String(leaf.expected)} characters`;
    case "minLength":
      return `shorter than ${String(leaf.expected)} characters`;
    case "enum":
      return `not one of ${JSON.stringify(leaf.expected)}`;
    case "const":
      return `not ${JSON.stringify(leaf.expected)}`;
    case "format":
      return `not a valid ${String(leaf.expected)}`;
    case "false":
      return "no property name is allowed";
    case "type": {
      const types = Array.isArray(leaf.expected)
        ? leaf.expected.join(" or ")
        : String(leaf.expected);
      return `a property name is a string, and the schema requires ${types}`;
    }
    default:
      return `it fails ${leaf.keyword ?? "the schema"}`;
  }
}

function getJsonType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

/**
 * Length of a string for minLength / maxLength: the number of characters as
 * defined by RFC 8259, i.e. Unicode code points (JSON Schema Validation
 * section 6.3). `String.length` counts UTF-16 code units and reports 2 for
 * every character outside the Basic Multilingual Plane.
 */
function characterCount(value: string): number {
  let count = 0;
  for (const _ of value) count++;
  return count;
}

/**
 * Basic format validation. Returns true if the value passes.
 * Only validates formats where validation is unambiguous.
 */
function validateFormat(value: string, format: string): boolean {
  switch (format) {
    case "email":
      return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
    case "uri":
    case "uri-reference":
      try {
        new URL(value, "http://example.com");
        return true;
      } catch {
        return false;
      }
    case "uuid":
      return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
        .test(value);
    case "date-time":
      return !isNaN(Date.parse(value)) && /T/.test(value);
    case "date":
      return /^\d{4}-\d{2}-\d{2}$/.test(value);
    case "ipv4":
      return /^(\d{1,3}\.){3}\d{1,3}$/.test(value);
    case "ipv6":
      return value.includes(":");
    default:
      // Unknown format, pass (conservative)
      return true;
  }
}
