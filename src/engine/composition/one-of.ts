/**
 * oneOf composition logic.
 *
 * Uses structural match (not JSON Schema validity) to determine which variant
 * the request was intended for. This is the key improvement over standard
 * JSON Schema evaluation.
 *
 * Cases:
 * 1. A discriminator selects the variant (`attributeDiscriminated`)
 * 2. One structural match → variant identified, report its content diagnostics
 * 3. Zero structural matches → variant identification via analyzeAllFailed
 * 4. Multiple structural matches → ambiguous (E3012)
 */

import type { Diagnostic } from "../../diagnostic.ts";
import type { CompositionContext, InterpretResult } from "../types.ts";
import { getCode } from "../../codes/registry.ts";
import { attributeDiscriminated } from "./discriminator.ts";
import { analyzeAllFailed } from "./variant-analysis.ts";

/**
 * Attribute a oneOf composition node.
 *
 * @param childResults - Interpreted results from each oneOf variant
 * @param context - Composition context with schema, data, and paths
 */
export function attributeOneOf(
  childResults: InterpretResult[],
  context: CompositionContext,
): InterpretResult {
  // 1. The variant the discriminator selects, when it decides
  const discriminated = attributeDiscriminated(
    childResults,
    context,
    context.schema.oneOf ?? [],
  );
  if (discriminated !== undefined) return discriminated;

  const structuralMatches = childResults.filter((c) => c.structurallyValid);

  // 2. One structural match → variant identified
  if (structuralMatches.length === 1) {
    const match = structuralMatches[0];
    if (match) return match;
  }

  // 3. Zero structural matches → analyze pattern
  if (structuralMatches.length === 0) {
    return analyzeAllFailed(childResults, context);
  }

  // 4. Multiple structural matches → ambiguous
  return reportMultipleMatches(structuralMatches, context);
}

/**
 * Report ambiguity when multiple variants structurally match.
 */
function reportMultipleMatches(
  structuralMatches: InterpretResult[],
  context: CompositionContext,
): InterpretResult {
  const e3012 = getCode("E3012");

  const diagnostic: Diagnostic = {
    code: "E3012",
    severity: e3012.severity,
    category: e3012.category,
    requestPath: context.path.join("."),
    specPointer: context.schemaPath,
    message:
      `${structuralMatches.length} variants structurally match, ambiguous`,
    attribution: {
      confidence: 0.4,
      reasoning: [
        `${structuralMatches.length} variants structurally match`,
        "Cannot determine intended variant without additional context",
      ],
    },
  };

  // Include content diagnostics from matching variants
  const contentDiagnostics = structuralMatches.flatMap((c) => c.diagnostics);

  return {
    diagnostics: [diagnostic, ...contentDiagnostics],
    structurallyValid: true,
    structuralFailureCount: 0,
  };
}
