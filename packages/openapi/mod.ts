export { OpenAPISpec } from "./spec.ts";
export { parseSpec, parseSpecFromFile } from "./parser.ts";
export { normalizeSpecShape, type ShapeProblem } from "./shape.ts";
export type { ParseOptions, ParseResult } from "./parser.ts";
export { ParseError, SpecValidationError, SteadyError } from "./errors.ts";
// Backwards compatibility alias (deprecated)
export { SpecValidationError as ValidationError } from "./errors.ts";
export type { ErrorContext } from "./errors.ts";
export * from "./openapi.ts";
export { resolvePartContentTypes } from "./multipart.ts";
export {
  DOCUMENT_MODEL,
  type Field,
  fieldOf,
  type ObjectKind,
  type ObjectModel,
  OPERATION_METHODS,
  type ReferenceTarget,
} from "./document-model.ts";
export {
  type DocumentVisitor,
  type Holder,
  walkDocument,
} from "./document-walk.ts";
export { indexDocument } from "./document-index.ts";
export {
  followReference,
  type ReferenceResolution,
  resolveReference,
} from "./references.ts";
export { type HeaderDeclaration, isIgnoredHeader } from "./ignored-headers.ts";
export {
  type PathEntry,
  type PathsReading,
  readPaths,
  type ShadowedField,
} from "./paths.ts";
export {
  discriminatedVariant,
  discriminatingValues,
  type Discriminator,
  type ResolveReference,
} from "./discriminator.ts";
export { writeXmlDocument, type XmlResolve, xmlRootName } from "./xml.ts";
export {
  isInterimStatus,
  isNullBodyStatus,
  isRedirectStatus,
  parseResponseKey,
  type ResponseKey,
  type SelectedResponse,
  selectResponse,
  type StatusClass,
} from "./responses.ts";
import _metaschema from "./schemas/openapi-3.1.json" with { type: "json" };

/**
 * The OpenAPI 3.1 metaschema for validating OpenAPI 3.1 specs.
 * Exported with its natural JSON import type. SchemaSource.metaschema
 * accepts `unknown`, so no casting is needed at this boundary.
 * MetaschemaValidator narrows via isSchema internally.
 */
export const openapi31Metaschema = _metaschema;
