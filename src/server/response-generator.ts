import type { ResponseObject } from "../types.ts";
import { HEADERS } from "../types.ts";
import type { ReferenceObject, SelectedResponse } from "@steady/openapi";
import {
  isNullBodyStatus,
  isRedirectStatus,
  isReference,
  OpenAPISpec,
} from "@steady/openapi";
import { RegistryResponseGenerator } from "@steady/json-schema";
import type {
  GenerateOptions,
  Schema,
  SchemaRegistry,
} from "@steady/json-schema";
import { isPlainObject, parseFragmentPointer } from "@steady/json-pointer";
import type { Logger } from "../logging/logger.ts";
import type { Diagnostic } from "../diagnostic.ts";
import type { DiagnosticCollector } from "../diagnostics/collector.ts";
import { isMinimalResponse } from "../diagnostics/response-check.ts";
import {
  createStreamingResponse,
  getStreamFormat,
  isStreamingContentType,
  type StreamingOptions,
} from "../streaming.ts";
import {
  APPLICATION_JSON,
  essenceMatches,
  getMediaType,
  isJsonMediaType,
  isMediaRange,
  negotiateMediaType,
  parseAccept,
} from "../media-type.ts";
import type { AcceptEntry, MediaTypeEssence } from "../media-type.ts";
import {
  encodeHeaderText,
  encodeHeaderTextWithin,
  encodeUriReference,
} from "../http-header.ts";
import { writeBody, writerRank } from "../body-writer.ts";

/** Location of a redirect whose spec gives none (E1017). */
const SYNTHETIC_LOCATION = "/_x-steady/redirected";

/** The Accept of a request that has none: any media type. */
const ANY_MEDIA_TYPE: readonly AcceptEntry[] = parseAccept("*/*").entries;

/**
 * Whether the client accepts a JSON body: application/json is acceptable
 * under the Accept header, or the header names another JSON type with a
 * non-zero weight (e.g. application/vnd.api+json).
 */
function acceptsJson(accept: readonly AcceptEntry[]): boolean {
  if (negotiateMediaType(accept, [APPLICATION_JSON]) !== null) return true;
  return accept.some((entry) => entry.q > 0 && isJsonMediaType(entry.range));
}

/**
 * Generate response from a resolved ResponseObject
 */
export function generateResponseFromObject(
  specDoc: OpenAPISpec,
  logger: Logger,
  collector: DiagnosticCollector,
  requestAcceptHeader: string | null,
  responseObj: ResponseObject,
  selected: SelectedResponse,
  path: string,
  method: string,
  pathPattern: string,
  generatorOptions: GenerateOptions,
  streamingOptions: StreamingOptions,
): {
  response: Response;
  body?: unknown;
  minimal?: boolean;
  nullBodyStripped?: boolean;
  /** A structured body sent as JSON text in a media type that is not JSON. */
  serializedAsJson?: boolean;
} {
  const registry = specDoc.registry;
  const { status } = selected;
  const nullBody = isNullBodyStatus(status);
  let body: unknown = null;
  /** The schema of the media type the body is sent as. */
  let mediaTypeSchema: unknown = undefined;
  let contentType: string | null = null;
  let minimal = false;
  let nullBodyStripped = false;

  const accept = requestAcceptHeader
    ? parseAccept(requestAcceptHeader).entries
    : [];

  if (responseObj.content) {
    // Build parallel arrays of raw keys and parsed essences, skipping
    // entries where the content type key is unparseable.
    const contentKeys: string[] = [];
    const contentEssences: MediaTypeEssence[] = [];
    for (const k of Object.keys(responseObj.content)) {
      const e = getMediaType(k);
      if (e) {
        contentKeys.push(k);
        contentEssences.push(e);
      }
    }

    if (contentKeys.length === 0) {
      logger.warning(
        `Response for ${method.toUpperCase()} ${path} has no parseable content types.`,
      );
    }

    // Select content type by negotiating the Accept header against the
    // spec's content keys (RFC 9110 section 12.5.1). When nothing is
    // acceptable the first content type in the spec is used: a mock server
    // must always return something. When no parseable keys exist,
    // selectedContentType stays undefined and we default to application/json
    // below.
    // A request without Accept accepts any media type (RFC 9110, section
    // 12.5.1). Among the types the client weighs alike, the one Steady can
    // write a structured value in comes first (`writerRank`): the order of
    // a `content` map means nothing in OpenAPI.
    let selectedContentType: string | undefined = contentKeys[0];
    let responseContentType: string | undefined;
    const negotiated = negotiateMediaType(
      requestAcceptHeader === null ? ANY_MEDIA_TYPE : accept,
      contentEssences,
      writerRank,
    );
    if (negotiated) {
      selectedContentType = contentKeys[negotiated.index];
      const selectedEssence = contentEssences[negotiated.index];
      // When the spec key is a range (e.g. */*), the response still needs
      // a concrete type: the client's, when it asked for one; else JSON,
      // when the range covers it.
      if (selectedEssence !== undefined && isMediaRange(selectedEssence)) {
        if (!isMediaRange(negotiated.range)) {
          responseContentType = negotiated.range;
        } else if (essenceMatches(APPLICATION_JSON, selectedEssence)) {
          responseContentType = APPLICATION_JSON;
        }
      }
    }

    // Check if selected content type is streaming. A null-body status
    // cannot carry a stream; it takes the path below, which strips the
    // body (E1018).
    if (
      !nullBody && selectedContentType &&
      isStreamingContentType(selectedContentType)
    ) {
      const mediaType = responseObj.content[selectedContentType];
      if (mediaType?.schema || mediaType?.example) {
        // Pass example to streaming options for SSE event sequences
        if (mediaType.example !== undefined) {
          streamingOptions.example = mediaType.example;
        }
        // Streaming responses need a schema to generate from
        if (mediaType.schema) {
          return {
            response: generateStreamingResponse(
              registry,
              logger,
              mediaType.schema,
              pathPattern,
              status,
              selectedContentType,
              streamingOptions,
            ),
            body: "[streaming]",
          };
        }
      }
    }

    const mediaType = selectedContentType
      ? responseObj.content[selectedContentType]
      : Object.values(responseObj.content)[0];

    if (mediaType) {
      mediaTypeSchema = mediaType.schema;
      contentType = responseContentType ?? selectedContentType ??
        "application/json";

      // Priority 1: Explicit example
      if (mediaType.example !== undefined) {
        body = mediaType.example;
      } // Priority 2: First example from examples map
      else if (
        mediaType.examples && Object.keys(mediaType.examples).length > 0
      ) {
        const firstExampleOrRef = Object.values(mediaType.examples)[0];
        if (firstExampleOrRef) {
          if (isReference(firstExampleOrRef)) {
            // Resolve $ref to ExampleObject and extract .value
            const resolved = specDoc.resolveRef(firstExampleOrRef.$ref);
            if (isPlainObject(resolved) && "value" in resolved) {
              body = resolved.value;
            }
          } else if (firstExampleOrRef.value !== undefined) {
            body = firstExampleOrRef.value;
          }
        }
      }

      // Priority 3: Generate from schema (also serves as fallback when
      // examples were all unresolvable $refs)
      if (body === null && mediaType.schema) {
        body = generateFromSchemaObject(
          registry,
          mediaType.schema,
          generatorOptions,
        );

        if (isMinimalResponse(body, mediaType.schema)) {
          collector.trackGenerationWarning(method, pathPattern);
          minimal = true;
        }
      }

      // Generator returns null when the schema gives it no shape to
      // infer (e.g. `schema: {}` or `true`, which per JSON Schema
      // accept any instance). An empty body is not valid JSON for
      // the client, so at the HTTP boundary fall back to {}. Mirrors
      // the "no content object" branch below.
      if (
        body === null &&
        contentType &&
        !nullBody
      ) {
        const essence = getMediaType(contentType);
        if (essence && isJsonMediaType(essence)) {
          body = {};
        }
      }
    }
  } else if (
    acceptsJson(accept) && !nullBody
  ) {
    // No content defined in spec, but client accepts JSON - return empty object
    // (except for null-body statuses which must not have a body)
    contentType = "application/json";
    body = {};
  }

  const headers = new Headers({
    [HEADERS.MATCHED_PATH]: encodeHeaderText(pathPattern),
    [HEADERS.EXAMPLE_SOURCE]: body !== null ? "generated" : "none",
  });
  if (contentType) {
    headers.set("Content-Type", contentType);
  }

  // Location of a 3xx: the header example, else its schema default. A
  // client follows a redirect status (301, 302, 303, 307, 308) to
  // Location, so one without a value from the spec gets a synthetic one
  // (E1017 at startup). 300 and 304 carry Location only when the spec
  // gives one (RFC 9110, sections 15.4.1 and 15.4.5).
  if (status >= 300 && status < 400) {
    const location = declaredLocation(specDoc, responseObj) ??
      (isRedirectStatus(status) ? SYNTHETIC_LOCATION : null);
    if (location !== null) {
      headers.set("Location", encodeUriReference(location));
    }
  }

  // Null-body status codes must not have a body per HTTP semantics.
  // Some specs incorrectly define content for these. Strip it to avoid crashes.
  if (nullBody && body !== null) {
    body = null;
    contentType = null;
    headers.delete("Content-Type");
    nullBodyStripped = true;
  }

  // Write the body in the media type it is sent as (`writeBody`).
  let bodyString: string | null = null;
  let serializedAsJson = false;
  if (body !== null) {
    const essence = contentType ? getMediaType(contentType) : null;
    try {
      const written = writeBody(body, essence, {
        schema: mediaTypeSchema,
        resolve: (ref) => {
          const target = registry.resolveRef(ref);
          return target === undefined
            ? undefined
            : { value: target.raw, path: parseFragmentPointer(target.pointer) };
        },
      });
      bodyString = written.text;
      serializedAsJson = written.asJson;
    } catch (error) {
      // Handle non-serializable values (circular refs, BigInt, etc.)
      const errorMessage = error instanceof Error
        ? error.message
        : "Unknown serialization error";
      logger.warning(
        `Failed to serialize response body: ${errorMessage}`,
        {
          hint:
            "Response contains non-serializable values (circular references, BigInt, etc.)",
        },
      );
      bodyString = JSON.stringify(
        {
          error: "Response serialization failed",
          reason: errorMessage,
          hint:
            "The generated response contains non-serializable values (circular references, BigInt, etc.)",
        },
        null,
        2,
      );
      headers.set(HEADERS.SERIALIZATION_ERROR, "true");
    }
  }

  return {
    response: new Response(
      bodyString,
      {
        status,
        headers,
      },
    ),
    body,
    minimal,
    nullBodyStripped,
    serializedAsJson,
  };
}

/**
 * Generate a streaming response (NDJSON or SSE)
 */
function generateStreamingResponse(
  registry: SchemaRegistry,
  logger: Logger,
  schema: Schema | ReferenceObject,
  pathPattern: string,
  status: number,
  contentType: string,
  streamingOptions: StreamingOptions,
): Response {
  const format = getStreamFormat(contentType);
  if (!format) {
    // Fallback to JSON if format detection fails
    throw new Error(`Unknown streaming format: ${contentType}`);
  }

  const { stream, warnings } = createStreamingResponse(
    registry,
    schema,
    format,
    streamingOptions,
  );
  for (const w of warnings) {
    logger.warning(w);
  }

  const headers = new Headers({
    "Content-Type": contentType,
    [HEADERS.MATCHED_PATH]: encodeHeaderText(pathPattern),
    [HEADERS.EXAMPLE_SOURCE]: "generated",
    [HEADERS.STREAMING]: "true",
    "Cache-Control": "no-cache",
    "Connection": "keep-alive",
  });

  // For SSE, add specific headers
  if (format === "sse") {
    headers.set("X-Accel-Buffering", "no"); // Disable nginx buffering
  }

  return new Response(stream, {
    status,
    headers,
  });
}

/**
 * Generate data from a schema object using the registry
 */
function generateFromSchemaObject(
  registry: SchemaRegistry,
  schema: Schema | ReferenceObject,
  generatorOptions: GenerateOptions,
): unknown {
  // A $ref is resolved by the generator, as any reference: its text is
  // not a location ("#Named" names an $anchor).
  return new RegistryResponseGenerator(registry, generatorOptions)
    .generateFromSchema(schema);
}

/**
 * Resolve a Location header value for 3xx responses.
 * Priority: 1) header example, 2) schema default, 3) /_x-steady/redirected.
 */
function declaredLocation(
  specDoc: OpenAPISpec,
  responseObj: ResponseObject,
): string | null {
  if (responseObj.headers) {
    // Find Location header (case-insensitive)
    const locationKey = Object.keys(responseObj.headers).find(
      (h) => h.toLowerCase() === "location",
    );
    if (locationKey) {
      let headerDef = responseObj.headers[locationKey];

      // Resolve header-level $ref
      if (headerDef && isReference(headerDef)) {
        const resolved = specDoc.resolveRef(headerDef.$ref);
        if (isPlainObject(resolved)) {
          headerDef = resolved;
        }
      }

      if (headerDef && !isReference(headerDef)) {
        // 1) Explicit example on the header
        if (headerDef.example !== undefined) {
          return String(headerDef.example);
        }
        // 2) Default from the schema
        if (headerDef.schema) {
          let schemaDef = headerDef.schema;

          // Resolve schema-level $ref
          if (isReference(schemaDef)) {
            const resolved = specDoc.resolveRef(schemaDef.$ref);
            if (isPlainObject(resolved)) {
              schemaDef = resolved;
            }
          }

          if (!isReference(schemaDef) && schemaDef.default !== undefined) {
            return String(schemaDef.default);
          }
        }
      }
    }
  }
  return null;
}

/**
 * Add X-Steady-* diagnostic headers to a response.
 * X-Steady-Request-Valid is false when any sdk-issue diagnostic is present.
 *
 * Path and message can quote the request, so they go through
 * encodeHeaderText. Clients read them back with a percent-decoder.
 */
/**
 * Diagnostics described in headers, and the length of a path and of a
 * message there. HTTP clients bound the response head: Python's
 * http.client refuses more than 100 header lines, Node's fetch (undici)
 * more than 16 KiB. Ten diagnostics are 30 lines and at most about 7 KiB.
 * X-Steady-Error-Count is the true count; the full list is in the body of
 * a rejection, the session report and the log.
 */
const MAX_DIAGNOSTIC_HEADERS = 10;
const MAX_PATH_LENGTH = 256;
const MAX_MESSAGE_LENGTH = 384;

export function addDiagnosticHeaders(
  response: Response,
  diagnostics: Diagnostic[],
): Response {
  const newHeaders = new Headers(response.headers);
  const hasSdkIssues = diagnostics.some((d) => d.category === "sdk-issue");

  newHeaders.set("X-Steady-Request-Valid", hasSdkIssues ? "false" : "true");
  newHeaders.set("X-Steady-Error-Count", String(diagnostics.length));

  diagnostics.slice(0, MAX_DIAGNOSTIC_HEADERS).forEach((d, i) => {
    const n = i + 1;
    newHeaders.set(`X-Steady-Error-${n}-Code`, d.code);
    newHeaders.set(
      `X-Steady-Error-${n}-Path`,
      encodeHeaderTextWithin(d.requestPath, MAX_PATH_LENGTH),
    );
    newHeaders.set(
      `X-Steady-Error-${n}-Message`,
      encodeHeaderTextWithin(d.message, MAX_MESSAGE_LENGTH),
    );
  });

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: newHeaders,
  });
}
