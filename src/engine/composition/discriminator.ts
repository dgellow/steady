/**
 * The discriminator of a failed oneOf or anyOf: which variant the request
 * was meant for, so that its diagnostics are the ones reported.
 *
 * A value selects a variant by the rules of the Discriminator Object
 * (`discriminatedVariant` in @steady/openapi: a mapping entry, or the
 * component name). When the names select none, a variant whose schema
 * constrains the property with `const` or `enum` and accepts the value is
 * the one: validation would accept it there, whatever the name says.
 *
 * E3011 when the value selects no variant and every variant could be
 * selected by some value. Otherwise the discriminator says nothing, and the
 * composition is analysed without it: an absent property ("the behavior
 * when the property is absent is undefined", OpenAPI 3.1.1), a value that
 * is not an object, a variant no value can select.
 */

import { getOwn, isPlainObject } from "@steady/json-pointer";
import {
  effectiveProperties,
  jsonEqual,
  type Schema,
} from "@steady/json-schema";
import {
  discriminatedVariant,
  discriminatingValues,
  type Discriminator,
} from "@steady/openapi";
import type { Diagnostic } from "../../diagnostic.ts";
import { getCode } from "../../codes/registry.ts";
import type { CompositionContext, InterpretResult } from "../types.ts";

/**
 * The result of the variant the discriminator selects, an E3011, or
 * undefined when the discriminator does not decide.
 */
export function attributeDiscriminated(
  childResults: InterpretResult[],
  context: CompositionContext,
  variants: readonly (Schema | boolean)[],
): InterpretResult | undefined {
  const discriminator = context.schema.discriminator;
  if (discriminator === undefined) return undefined;
  const { propertyName } = discriminator;
  if (
    !isPlainObject(context.data) || !Object.hasOwn(context.data, propertyName)
  ) {
    return undefined;
  }
  const value = context.data[propertyName];
  const resolve = (ref: string) => context.resolveRef(ref);

  const constrained = variants.map((variant) =>
    constrainedValues(variant, propertyName, context)
  );
  let index = discriminatedVariant(discriminator, variants, value, resolve);
  index ??= indexOf(
    constrained.findIndex((values) =>
      values?.some((v) => jsonEqual(v, value)) === true
    ),
  );

  if (index !== undefined) {
    const selected = childResults[index];
    if (selected === undefined) return undefined;
    return {
      diagnostics: selected.diagnostics.map((d) => ({
        ...d,
        attribution: {
          confidence: 0.95,
          reasoning: [
            `Discriminator "${propertyName}" selected variant ${index}`,
            ...d.attribution.reasoning,
          ],
        },
      })),
      structurallyValid: selected.structurallyValid,
      structuralFailureCount: selected.structuralFailureCount,
    };
  }

  // What each variant takes: its own const or enum when it has one (the
  // only values validation accepts there), its names otherwise.
  const names = discriminatingValues(discriminator, variants, resolve);
  const accepted = variants.map((_, i) => constrained[i] ?? names[i] ?? []);
  if (accepted.some((values) => values.length === 0)) return undefined;
  return invalidValue(discriminator, value, accepted.flat(), context);
}

function indexOf(index: number): number | undefined {
  return index === -1 ? undefined : index;
}

/**
 * The values a variant's schema allows for the property, by `const` or
 * `enum`, through one `$ref` and the members of its `allOf`
 * (`effectiveProperties`); undefined when it does not say.
 */
function constrainedValues(
  variant: Schema | boolean,
  propertyName: string,
  context: CompositionContext,
): unknown[] | undefined {
  const schema = dereference(variant, context);
  if (schema === undefined) return undefined;
  const properties = effectiveProperties(schema);
  const declared = properties ? getOwn(properties, propertyName) : undefined;
  const property = declared === undefined
    ? undefined
    : dereference(declared, context);
  if (property === undefined) return undefined;
  if (property.const !== undefined) return [property.const];
  if (Array.isArray(property.enum)) return property.enum;
  return undefined;
}

function dereference(
  schema: Schema | boolean,
  context: CompositionContext,
): Schema | undefined {
  if (typeof schema === "boolean") return undefined;
  if (typeof schema.$ref !== "string") return schema;
  const target = context.resolveRef(schema.$ref);
  return typeof target === "object" ? target : undefined;
}

function invalidValue(
  discriminator: Discriminator,
  value: unknown,
  validValues: unknown[],
  context: CompositionContext,
): InterpretResult {
  const e3011 = getCode("E3011");
  const { propertyName } = discriminator;
  const diagnostic: Diagnostic = {
    code: "E3011",
    severity: e3011.severity,
    category: e3011.category,
    requestPath: [...context.path, propertyName].join("."),
    specPointer: context.schemaPath,
    message: `Invalid discriminator value ${
      JSON.stringify(value)
    } for property "${propertyName}"`,
    actual: value,
    expected: validValues,
    attribution: {
      confidence: 0.95,
      reasoning: [
        `Discriminator property "${propertyName}" has value ${
          JSON.stringify(value)
        }`,
        `Valid values: ${JSON.stringify(validValues)}`,
        "SDK should set the discriminator to one of the valid values",
      ],
    },
  };
  return {
    diagnostics: [diagnostic],
    structurallyValid: false,
    structuralFailureCount: 1,
  };
}
