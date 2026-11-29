/**
 * Spec implementation. Structured access to an OpenAPI spec.
 *
 * The single facade for all OpenAPI resolution. Wraps a SchemaRegistry
 * and provides:
 * - Typed accessors: parameters, body schemas, responses
 * - Universal $ref resolution via resolveRef() (schemas, parameters,
 *   responses, headers, examples, anything)
 * - Schema registry access for schema-specific operations
 *
 * The engine works against the Spec interface, not raw OpenAPI types.
 */

import { isSchema, SchemaRegistry } from "@steady/json-schema";
import type { Schema } from "@steady/json-schema";
import {
  formatFragmentPointer,
  type FragmentPointer,
  isFragmentPointer,
  isPlainObject,
  type PointerPath,
} from "@steady/json-pointer";
import {
  essenceMatches,
  getMediaType,
  isMultipartFormData,
  type MediaTypeEssence,
} from "@steady/media-type";
import { resolvePartContentTypes } from "./multipart.ts";
import { isReference } from "./openapi.ts";
import { isIgnoredHeader } from "./ignored-headers.ts";
import { type PathEntry, readPaths } from "./paths.ts";
import { followReference } from "./references.ts";
import type {
  OpenAPIRaw,
  OperationObject,
  ParameterObject,
  PathItemObject,
  RequestBodyObject,
  ResponseObject,
} from "./openapi.ts";

// ── Local types ────────────────────────────────────────────────────
// These describe the shape of this module's output. The canonical
// contract types (Spec, ResolvedParameter, BodySchemaInfo)
// live in src/engine/diagnostic-engine.ts. A compile-time test
// verifies that OpenAPISpec satisfies Spec.

interface ResolvedParameter {
  name: string;
  in: "path" | "query" | "header" | "cookie";
  required: boolean;
  schema: Schema | null;
  schemaPath: FragmentPointer | null;
  style?: string;
  explode?: boolean;
}

interface BodySchemaInfo {
  schema: Schema;
  schemaPath: FragmentPointer;
  required: boolean;
  /**
   * Per-property content type map for multipart request bodies.
   * Populated only when the matched media type is `multipart/form-data`.
   * Values are parsed `MediaTypeEssence` so consumers classify with
   * `@steady/media-type` predicates instead of re-parsing strings.
   */
  partContentTypes?: Record<string, MediaTypeEssence>;
}

// ── Type guards ────────────────────────────────────────────────────

/**
 * Type guard for ParameterObject resolved from a $ref.
 * Checks the essential discriminating properties (name, in).
 */
function isParameterLike(value: unknown): value is ParameterObject {
  if (!isPlainObject(value)) return false;
  return typeof value["name"] === "string" && typeof value["in"] === "string";
}

/**
 * Type guard for RequestBodyObject resolved from a $ref.
 * Checks for the essential `content` property.
 */
function isRequestBodyLike(value: unknown): value is RequestBodyObject {
  if (!isPlainObject(value)) return false;
  return "content" in value && isPlainObject(value["content"]);
}

/**
 * Type guard for ResponseObject resolved from a $ref.
 */
function isResponseLike(value: unknown): value is ResponseObject {
  if (!isPlainObject(value)) return false;
  return typeof value["description"] === "string";
}

/**
 * Type guard for OpenAPIRaw shape. Used to narrow SchemaRegistry.spec
 * (which is `unknown`) to `OpenAPIRaw` without an `as` cast.
 */
function isOpenAPISpecLike(value: unknown): value is OpenAPIRaw {
  if (!isPlainObject(value)) return false;
  return typeof value["openapi"] === "string" &&
    isPlainObject(value["info"]) &&
    isPlainObject(value["paths"]);
}

// ── Implementation ─────────────────────────────────────────────────

const HTTP_METHODS = [
  "get",
  "post",
  "put",
  "delete",
  "patch",
  "head",
  "options",
  "trace",
  "query",
] as const;
type HttpMethod = (typeof HTTP_METHODS)[number];

export class OpenAPISpec {
  private readonly spec: OpenAPIRaw;
  readonly registry: SchemaRegistry;

  constructor(registry: SchemaRegistry) {
    if (!isOpenAPISpecLike(registry.spec)) {
      throw new Error("Registry spec is not a valid OpenAPI spec");
    }
    this.spec = registry.spec;
    this.registry = registry;
  }

  /** The path templates and their Path Items (`readPaths`). */
  get pathEntries(): readonly PathEntry[] {
    return readPaths(this.spec).entries;
  }

  /** The underlying raw spec object. */
  get rawSpec(): OpenAPIRaw {
    return this.spec;
  }

  /**
   * Resolved parameters for an operation.
   *
   * Merges path-level and operation-level parameters. Operation-level
   * overrides path-level when name+in match; a header's name matches
   * without case, as HTTP field names do. Resolves $refs.
   * Path parameters have required=true (implicit per OpenAPI spec).
   * Header parameters named Accept, Content-Type or Authorization are left
   * out: OpenAPI says they SHALL be ignored (`isIgnoredHeader`).
   */
  getParameters(pathPattern: string, method: string): ResolvedParameter[] {
    const located = this.locateOperation(pathPattern, method);
    if (!located) return [];
    const { entry, operation, path } = located;

    // Path-level first, then operation-level, each $ref followed.
    const resolvedPathLevel = this.resolveParameters(
      entry.item.parameters ?? [],
      entry.fieldPath("parameters"),
    );
    const resolvedOpLevel = this.resolveParameters(
      operation.parameters ?? [],
      [...path, "parameters"],
    );

    // Merge: operation overrides path-level (by name + in)
    const merged = new Map<
      string,
      { param: ParameterObject; path: PointerPath }
    >();

    for (const entry of [...resolvedPathLevel, ...resolvedOpLevel]) {
      const { param } = entry;
      if (param.in === "header") {
        if (isIgnoredHeader("parameter", param.name)) continue;
        merged.set(`header:${param.name.toLowerCase()}`, entry);
      } else {
        merged.set(`${param.in}:${param.name}`, entry);
      }
    }

    // Map to ResolvedParameter (resolving schema $refs via registry)
    return Array.from(merged.values()).map(({ param, path }) => {
      const { schema, schemaPath } = this.resolveSchemaRef(
        param.schema,
        formatFragmentPointer([...path, "schema"]),
      );

      return {
        name: param.name,
        in: param.in,
        // Path parameters are implicitly required per OpenAPI spec
        required: param.in === "path" ? true : param.required === true,
        schema,
        schemaPath,
        style: param.style,
        explode: param.explode,
      };
    });
  }

  /**
   * Body schema for an operation at a specific content type.
   * null if no requestBody or no matching content type entry.
   */
  getBodySchema(
    pathPattern: string,
    method: string,
    contentType: string,
  ): BodySchemaInfo | null {
    const located = this.locateOperation(pathPattern, method);
    if (!located?.operation.requestBody) return null;

    const body = this.follow(located.operation.requestBody, [
      ...located.path,
      "requestBody",
    ]);
    if (!body || !isRequestBodyLike(body.value)) return null;
    const requestBody = body.value;

    // Parse the request content type and match against spec keys using
    // essence matching, so a spec key of */* correctly matches any request type.
    // Exact matches take priority over wildcards.
    const requestEssence = getMediaType(contentType);
    if (!requestEssence) return null;

    let matchedKey: string | null = null;
    let matchedEssence: MediaTypeEssence | null = null;
    for (const key of Object.keys(requestBody.content)) {
      const keyEssence = getMediaType(key);
      if (!keyEssence) continue;
      if (keyEssence === requestEssence) {
        matchedKey = key;
        matchedEssence = keyEssence;
        break;
      }
      if (!matchedKey && essenceMatches(requestEssence, keyEssence)) {
        matchedKey = key;
        matchedEssence = keyEssence;
      }
    }
    if (!matchedKey || !matchedEssence) return null;

    const mediaContent = requestBody.content[matchedKey];
    if (!mediaContent?.schema) return null;

    const inlinePointer = formatFragmentPointer([
      ...body.path,
      "content",
      matchedKey,
      "schema",
    ]);

    const { schema, schemaPath } = this.resolveSchemaRef(
      mediaContent.schema,
      inlinePointer,
    );
    if (!schema) return null;

    const partContentTypes = isMultipartFormData(matchedEssence)
      ? resolvePartContentTypes(mediaContent, this.registry)
      : undefined;

    return {
      schema,
      schemaPath: schemaPath ?? inlinePointer,
      required: requestBody.required === true,
      partContentTypes,
    };
  }

  /**
   * Accepted content types for a request body.
   * Returns the keys of requestBody.content, or null if no requestBody.
   */
  getAcceptedContentTypes(
    pathPattern: string,
    method: string,
  ): string[] | null {
    const located = this.locateOperation(pathPattern, method);
    if (!located?.operation.requestBody) return null;

    const body = this.follow(located.operation.requestBody, [
      ...located.path,
      "requestBody",
    ]);
    if (!body || !isRequestBodyLike(body.value)) return null;
    const requestBody = body.value;

    const keys = Object.keys(requestBody.content).filter((k) =>
      getMediaType(k) !== null
    );
    return keys.length > 0 ? keys : null;
  }

  /**
   * The Response Object of an operation under a key of its Responses
   * Object (a key `selectResponse` chose), with a `$ref` resolved. Null when
   * there is none.
   */
  getResponseObject(
    pathPattern: string,
    method: string,
    key: string,
  ): ResponseObject | null {
    const responses = this.locateOperation(pathPattern, method)?.operation
      .responses;
    if (!responses || !Object.hasOwn(responses, key)) return null;

    const response = this.follow(responses[key], []);
    return response && isResponseLike(response.value) ? response.value : null;
  }

  /**
   * Resolve a schema by its fragment pointer in the spec.
   * Returns empty schema {} if the pointer can't be resolved.
   */
  resolveSchema(schemaPath: string): Schema {
    if (!isFragmentPointer(schemaPath)) return {};
    const result = this.registry.get(schemaPath);
    if (result && typeof result.raw === "object" && result.raw !== null) {
      return result.raw;
    }
    return {};
  }

  /**
   * Resolve any $ref in the spec. Works for schemas, parameters,
   * responses, headers, examples, or any other referenceable object.
   */
  /** The schema a schema `$ref` names, against the document's base URI. */
  resolveReferencedSchema(ref: string): Schema | boolean | undefined {
    return this.registry.resolveRef(ref)?.raw;
  }

  resolveRef(ref: string): unknown {
    const result = this.registry.resolveRef(ref);
    if (result) return result.raw;
    return undefined;
  }

  // ── Private helpers ──────────────────────────────────────────────

  private getOperation(
    pathItem: PathItemObject,
    method: string,
  ): OperationObject | undefined {
    const lower = method.toLowerCase();
    if (!isHttpMethod(lower)) return undefined;
    const ops: Pick<PathItemObject, HttpMethod> = pathItem;
    return ops[lower];
  }

  /**
   * The operation of `method` at a path template, with the Path Item entry
   * and where the operation is in the document (in a referenced Path Item,
   * that is not under the template).
   */
  private locateOperation(
    pathPattern: string,
    method: string,
  ):
    | { entry: PathEntry; operation: OperationObject; path: PointerPath }
    | null {
    const entry = readPaths(this.spec).byTemplate.get(pathPattern);
    if (!entry) return null;
    const lower = method.toLowerCase();
    const operation = this.getOperation(entry.item, lower);
    if (!operation) return null;
    return { entry, operation, path: entry.fieldPath(lower) };
  }

  /** `followReference` in this document. */
  private follow(
    value: unknown,
    path: PointerPath,
  ): { value: unknown; path: PointerPath } | null {
    return followReference(this.spec, value, path);
  }

  /** The Parameter Objects of a list, `$ref`s followed, with where each is. */
  private resolveParameters(
    list: readonly unknown[],
    listPath: PointerPath,
  ): { param: ParameterObject; path: PointerPath }[] {
    const resolved: { param: ParameterObject; path: PointerPath }[] = [];
    list.forEach((item, index) => {
      const followed = this.follow(item, [...listPath, String(index)]);
      if (followed && isParameterLike(followed.value)) {
        resolved.push({ param: followed.value, path: followed.path });
      }
    });
    return resolved;
  }

  /**
   * Resolve a schema that may be a $ref, following the reference
   * through the registry. Used for parameter and body schemas.
   */
  private resolveSchemaRef(
    rawSchema: ParameterObject["schema"],
    inlinePointer: FragmentPointer,
  ): { schema: Schema | null; schemaPath: FragmentPointer | null } {
    if (!rawSchema) return { schema: null, schemaPath: null };

    // A $ref: the schema it names, located where it is. The $ref text is
    // not a location ("#Named" names an $anchor).
    if (isReference(rawSchema)) {
      const target = this.registry.resolveRef(rawSchema.$ref);
      if (target && isSchema(target.raw)) {
        return { schema: target.raw, schemaPath: target.pointer };
      }
      return { schema: null, schemaPath: null };
    }

    // Inline schema
    if (!isSchema(rawSchema)) return { schema: null, schemaPath: null };
    return { schema: rawSchema, schemaPath: inlinePointer };
  }
}

// ── Utility functions ──────────────────────────────────────────────

function isHttpMethod(method: string): method is HttpMethod {
  return (HTTP_METHODS as readonly string[]).includes(method);
}
