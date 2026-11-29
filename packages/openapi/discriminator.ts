/**
 * Which variant of a `oneOf` or `anyOf` a discriminating value names
 * (OpenAPI 3.0.4 and 3.1.1, Discriminator Object, "Options for Mapping
 * Values to Schemas"):
 *
 * - "The value of the property named in `propertyName` is used as the name
 *   of the associated schema under the Components Object, _unless_ a
 *   `mapping` is present for that value."
 * - "The `mapping` entry maps a specific property value to either a
 *   different schema component name, or to a schema identified by a URI."
 *   An entry that is a valid component name is a name, as RECOMMENDED;
 *   `"./foo"` is a URI reference.
 * - "When using implicit or explicit schema component names, inline
 *   `oneOf` or `anyOf` subschemas are not considered." Only a variant that
 *   is a reference can be named: the one whose reference resolves to the
 *   schema the value names.
 * - "Mapping keys MUST be string values, but tooling MAY convert response
 *   values to strings for comparison." Numbers and booleans are compared
 *   as their JSON text; other values name nothing.
 *
 * The discriminator "MUST NOT change the validation outcome of the
 * schema". This only says which variant a value was meant for.
 */

import {
  formatFragmentPointer,
  getOwn,
  isFragmentPointer,
  isPlainObject,
  readFragmentPointer,
} from "@steady/json-pointer";

export interface Discriminator {
  propertyName: string;
  mapping?: Record<string, string>;
}

/**
 * The schema a reference names, the same value for the same location, or
 * undefined when it names none.
 */
export type ResolveReference = (ref: string) => unknown;

/** Keys of the Components Object (Components Object, Fixed Fields). */
const COMPONENT_NAME = /^[a-zA-Z0-9.\-_]+$/;

/** The reference a component schema name stands for. */
function componentReference(name: string): string {
  return formatFragmentPointer(["components", "schemas", name]);
}

/** The text a discriminating value is compared as. */
function discriminatingKey(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return undefined;
}

/** What a value names: its mapping entry, or its own name. */
function namedSchema(
  discriminator: Discriminator,
  key: string,
  resolve: ResolveReference,
): unknown {
  const entry = discriminator.mapping !== undefined
    ? getOwn(discriminator.mapping, key)
    : undefined;
  if (entry !== undefined) {
    return resolve(
      COMPONENT_NAME.test(entry) ? componentReference(entry) : entry,
    );
  }
  return COMPONENT_NAME.test(key)
    ? resolve(componentReference(key))
    : undefined;
}

/** The schema a variant refers to, when it is a reference. */
function referencedSchema(
  variant: unknown,
  resolve: ResolveReference,
): unknown {
  if (!isPlainObject(variant) || typeof variant.$ref !== "string") {
    return undefined;
  }
  return resolve(variant.$ref);
}

/**
 * The index of the variant `value` names, or undefined when it names none
 * of them.
 */
export function discriminatedVariant(
  discriminator: Discriminator,
  variants: readonly unknown[],
  value: unknown,
  resolve: ResolveReference,
): number | undefined {
  const key = discriminatingKey(value);
  if (key === undefined) return undefined;
  const target = namedSchema(discriminator, key, resolve);
  if (target === undefined) return undefined;
  const index = variants.findIndex((variant) =>
    referencedSchema(variant, resolve) === target
  );
  return index === -1 ? undefined : index;
}

/**
 * For each variant, the values that name it: the mapping keys whose entry
 * names it, then its component name unless a mapping entry takes that
 * value elsewhere. Empty for a variant no value names, such as an inline
 * schema.
 */
export function discriminatingValues(
  discriminator: Discriminator,
  variants: readonly unknown[],
  resolve: ResolveReference,
): string[][] {
  const mapping = discriminator.mapping ?? {};
  const mapped = Object.keys(mapping).map((key) => ({
    key,
    target: namedSchema(discriminator, key, resolve),
  }));
  return variants.map((variant) => {
    const target = referencedSchema(variant, resolve);
    if (target === undefined) return [];
    const values = mapped
      .filter((entry) => entry.target === target)
      .map((entry) => entry.key);
    const name = componentName(variant);
    if (
      name !== undefined && !Object.hasOwn(mapping, name) &&
      namedSchema(discriminator, name, resolve) === target
    ) {
      values.push(name);
    }
    return values;
  });
}

/** The component name of a variant `{$ref: "#/components/schemas/X"}`. */
function componentName(variant: unknown): string | undefined {
  if (!isPlainObject(variant) || typeof variant.$ref !== "string") {
    return undefined;
  }
  const ref = variant.$ref;
  if (!isFragmentPointer(ref)) return undefined;
  const parsed = readFragmentPointer(ref);
  if (!parsed.valid) return undefined;
  const [components, schemas, name, ...rest] = parsed.path;
  if (
    components !== "components" || schemas !== "schemas" ||
    name === undefined || rest.length > 0 || !COMPONENT_NAME.test(name)
  ) {
    return undefined;
  }
  return name;
}
