// Core components
export {
  RegistryResponseGenerator,
  SchemaRegistry,
} from "./schema-registry.ts";
export type {
  DocIndex,
  RegistrySchema,
  SchemaRegistryOptions,
} from "./schema-registry.ts";

// Re-export FragmentPointer from json-pointer for convenience
export type { FragmentPointer } from "@steady/json-pointer";

// Tree validation
export {
  CONDITIONAL_KEYWORDS,
  REGEX_KEYWORDS,
  TreeValidator,
} from "./tree-validator.ts";
export type { ValidationNode } from "./tree-validator.ts";

// Types
export type {
  ComplexityMetrics,
  GenerateContext,
  GenerateOptions,
  JsonSchemaDialect,
  JsonSchemaDialects,
  ProcessedSchema,
  Schema,
  SchemaError,
  SchemaMetadata,
  SchemaProcessResult,
  SchemaSource,
  SchemaType,
  SchemaValidationError,
  SchemaValidationResult,
  SchemaWarning,
  ValidatorOptions,
} from "./types.ts";
export { isSchema } from "./types.ts";

// Core processing components
export { JsonSchemaProcessor } from "./processor.ts";

// Schema inspection and coercion utilities
export {
  coerceDeep,
  coerceFormValue,
  coerceScalar,
  effectiveItems,
  effectiveProperties,
  effectiveRequired,
  effectiveType,
  isArraySchema,
  isObjectSchema,
} from "./schema-utils.ts";

// Equality of JSON values (2020-12 Core section 4.2.2)
export { jsonEqual, jsonKey } from "./json-equal.ts";

// What each keyword holds, and the traversal that follows it
export { type Keyword, KEYWORDS, type ValueRule } from "./schema-keywords.ts";
export {
  isSchemaNode,
  type SchemaNode,
  type SchemaVisitor,
  walkSchema,
} from "./schema-walk.ts";

// Shape of parsed schemas: the boundary between parsed JSON and `Schema`
export {
  describeJsonType,
  normalizeSchemaShape,
  type ReportShapeProblem,
  type ShapeProblem,
} from "./schema-shape.ts";

// URI references and schema resources (`$id`, `$anchor`), the resolver
export { type ReferenceResolution, resolveReferenceIn } from "./references.ts";
export { DOCUMENT_BASE, SchemaResources } from "./schema-resources.ts";
export {
  formatUri,
  parseUriReference,
  removeDotSegments,
  resolveUriReference,
  splitFragment,
  type UriParts,
} from "./uri.ts";
