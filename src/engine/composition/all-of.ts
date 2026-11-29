/**
 * allOf composition logic.
 *
 * allOf requires ALL children to match. Structural match is the AND of all
 * children. Unlike oneOf, there's no variant selection. Every child's
 * diagnostics are reported.
 *
 * Pitfall detection: contradictory type constraints (impossible schema).
 * A member whose additionalProperties: false rejects a property another
 * member declares is attributed at the leaf (`evaluatedBySibling`, found
 * by the validator, which sees through $ref).
 */

import type { Diagnostic } from "../../diagnostic.ts";
import type { CompositionContext, InterpretResult } from "../types.ts";
import { getCode } from "../../codes/registry.ts";

/**
 * Attribute an allOf composition node.
 */
export function attributeAllOf(
  childResults: InterpretResult[],
  context: CompositionContext,
): InterpretResult {
  // Pitfall: contradictory types. Check first since it overrides everything
  const contradictory = detectContradictoryTypes(childResults, context);
  if (contradictory) {
    return contradictory;
  }

  const diagnostics = childResults.flatMap((c) => c.diagnostics);
  const structurallyValid = childResults.every((c) => c.structurallyValid);
  const structuralFailureCount = childResults.reduce(
    (sum, c) => sum + c.structuralFailureCount,
    0,
  );

  return { diagnostics, structurallyValid, structuralFailureCount };
}

/**
 * Detect contradictory type constraints in allOf (impossible schema).
 */
function detectContradictoryTypes(
  childResults: InterpretResult[],
  context: CompositionContext,
): InterpretResult | null {
  const allOfMembers = context.schema.allOf;
  if (!allOfMembers || allOfMembers.length < 2) return null;

  const types: string[] = [];
  for (const member of allOfMembers) {
    if (typeof member === "boolean") continue;
    if (typeof member.type === "string") {
      types.push(member.type);
    } else if (Array.isArray(member.type)) {
      types.push(...member.type);
    }
  }

  if (types.length < 2) return null;

  const uniqueTypes = new Set(types);
  if (uniqueTypes.size <= 1) return null;

  const e1012 = getCode("E1012");
  const typeList = [...uniqueTypes].join(" and ");
  const structuralFailureCount = childResults.reduce(
    (sum, c) => sum + c.structuralFailureCount,
    0,
  );

  const diagnostic: Diagnostic = {
    code: "E1012",
    severity: e1012.severity,
    category: e1012.category,
    requestPath: context.path.join("."),
    specPointer: context.schemaPath,
    message: `Impossible schema: allOf requires both ${typeList}`,
    attribution: {
      confidence: 0.95,
      reasoning: [
        `allOf members have contradictory type constraints: ${
          [...uniqueTypes].join(", ")
        }`,
        "No valid input can satisfy this schema",
      ],
    },
    suggestion: "Fix the allOf to use compatible type constraints",
  };

  return {
    diagnostics: [
      diagnostic,
      ...childResults.flatMap((c) => c.diagnostics),
    ],
    structurallyValid: false,
    structuralFailureCount,
  };
}
