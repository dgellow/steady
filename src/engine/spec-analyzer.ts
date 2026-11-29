/**
 * Startup spec analyzer. Detects spec issues before serving requests.
 *
 * Single-pass analysis of a parsed OpenAPI spec, producing E1xxx diagnostics.
 * Runs at startup (before the server accepts requests) to catch spec problems
 * like unresolved $refs, circular references, duplicate paths, etc.
 */

import type {
  ComponentsObject,
  OpenAPIRaw,
  OperationObject,
  ReferenceTarget,
  ShapeProblem,
} from "@steady/openapi";
import {
  followReference,
  type HeaderDeclaration,
  indexDocument,
  isIgnoredHeader,
  isInterimStatus,
  isNullBodyStatus,
  isRedirectStatus,
  parseResponseKey,
  type PathsReading,
  readPaths,
  type ReferenceResolution,
  resolveReference,
  selectResponse,
  type XmlResolve,
  xmlRootName,
} from "@steady/openapi";
import {
  formatFragmentPointer,
  formatLink,
  linkPath,
  type PointerPath,
} from "@steady/json-pointer";
import {
  CONDITIONAL_KEYWORDS,
  DOCUMENT_BASE,
  jsonEqual,
  jsonKey,
  REGEX_KEYWORDS,
  resolveReferenceIn,
  type SchemaResources,
} from "@steady/json-schema";
import type { Diagnostic, DiagnosticDisplay } from "../diagnostic.ts";
import { type ECode, getCode, hasCode } from "../codes/registry.ts";
import {
  getMediaType,
  isStreamingMediaType,
  isXmlMediaType,
} from "../media-type.ts";
import { writesStructured } from "../body-writer.ts";
import type { PipelineTimer } from "../timing.ts";
import { HTTP_METHODS, type HttpMethod } from "../types.ts";

// ── Public interface ────────────────────────────────────────────────

import type { DocIndex } from "@steady/json-schema";
import type { FragmentPointer } from "@steady/json-pointer";

export interface SpecAnalysisResult {
  diagnostics: Diagnostic[];
  /** True if any diagnostic has fatal: true in the registry. */
  fatal: boolean;
  /** Document index for SchemaRegistry (from a single walk). */
  docIndex: DocIndex;
}

export interface AnalyzeSpecOptions {
  /** Fields where the parser applied defaults (triggers E1003 diagnostics). */
  defaultedFields?: string[];
  /** Values the parser removed because they had the wrong type (E1023). */
  shapeProblems?: ShapeProblem[];
  /** Optional timer for startup instrumentation. */
  timer?: PipelineTimer;
}

/**
 * Analyze a parsed OpenAPI spec for structural issues.
 * Returns diagnostics and whether any are fatal (spec cannot be served).
 */
export function analyzeSpec(
  spec: OpenAPIRaw,
  options?: AnalyzeSpecOptions,
): SpecAnalysisResult {
  const diagnostics: Diagnostic[] = [];
  const timer = options?.timer;

  // E1003: Missing metadata fields (parser applied defaults)
  timer?.start("metadata");
  if (options?.defaultedFields && options.defaultedFields.length > 0) {
    diagnostics.push(...checkMissingMetadata(options.defaultedFields));
  }
  if (options?.shapeProblems) {
    diagnostics.push(...checkShapeProblems(options.shapeProblems));
  }
  timer?.stop("metadata");

  timer?.start("structural");
  const paths = readPaths(spec);
  diagnostics.push(...checkPathKeys(paths));
  diagnostics.push(...checkFragmentInPath(paths));
  diagnostics.push(...checkMultipleQuestionMarks(paths));
  diagnostics.push(...checkQuestionMarkInParams(spec, paths));
  diagnostics.push(...checkDuplicatePathPatterns(paths));
  diagnostics.push(...checkDuplicatePathParamNames(paths));
  diagnostics.push(...checkResponses(spec, paths));
  diagnostics.push(...checkUnwritableBodies(spec, paths));
  diagnostics.push(...checkInvalidComponentNames(spec));
  diagnostics.push(...checkUnconventionalRequestBody(paths));
  diagnostics.push(...checkInvalidContentTypeKeys(spec, paths));
  timer?.stop("structural");

  // Single tree walk collects $ref info and schema pointers
  timer?.start("walk");
  const walkResult = walkSpec(spec);
  timer?.stop("walk");

  timer?.start("refs");
  diagnostics.push(...checkRefSiblings(spec, walkResult.refs));
  timer?.start("refs-unresolved");
  diagnostics.push(
    ...checkUnresolvedRefs(
      spec,
      walkResult.refs,
      walkResult.docIndex.resources,
    ),
  );
  timer?.stop("refs-unresolved");
  timer?.start("refs-circular");
  diagnostics.push(...checkCircularRefs(walkResult.refs, spec));
  timer?.stop("refs-circular");
  timer?.stop("refs");

  timer?.start("constraints");
  diagnostics.push(
    ...checkImpossibleConstraints(walkResult.schemas),
  );
  diagnostics.push(
    ...checkRequiredNotInProperties(walkResult.schemas),
  );
  diagnostics.push(
    ...checkNonStandardUsage(walkResult.schemas, spec.openapi),
  );
  diagnostics.push(...checkKeywordsNotEvaluated(walkResult.schemas));
  diagnostics.push(...checkIgnoredHeaders(walkResult.ignoredHeaders));
  diagnostics.push(...checkMisplacedStyles(walkResult.misplacedStyles));
  timer?.stop("constraints");

  const fatal = diagnostics.some((d) => {
    if (!hasCode(d.code)) return false;
    return getCode(d.code).fatal === true;
  });

  return { diagnostics, fatal, docIndex: walkResult.docIndex };
}

// ── Utilities ───────────────────────────────────────────────────────

/** An operation of a path template, with where it is in the document. */
interface LocatedOperation {
  template: string;
  method: HttpMethod;
  operation: OperationObject;
  /** In a referenced Path Item, this is not under the template. */
  at: PointerPath;
}

/** Every operation of every path template (`readPaths`), in order. */
function* operationsOf(paths: PathsReading): Generator<LocatedOperation> {
  for (const entry of paths.entries) {
    for (const method of HTTP_METHODS) {
      const operation = entry.item[method];
      if (!operation) continue;
      yield {
        template: entry.template,
        method,
        operation,
        at: entry.fieldPath(method),
      };
    }
  }
}

/** The path templates (`readPaths`): extensions are not among them. */
function templatesOf(paths: PathsReading): string[] {
  return paths.entries.map((entry) => entry.template);
}

/** Type guard: value is a plain object (not array, not null). */
function isObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** Safely read a numeric property from an unknown object. */
function numProp(
  obj: Record<string, unknown>,
  key: string,
): number | undefined {
  const v = obj[key];
  return typeof v === "number" ? v : undefined;
}

function specDiagnostic(
  code: ECode,
  specPointer: string,
  message: string,
  opts?: {
    suggestion?: string;
    expected?: unknown;
    actual?: unknown;
    confidence?: number;
    reasoning?: string[];
    display?: DiagnosticDisplay;
  },
): Diagnostic {
  const def = getCode(code);
  return {
    code,
    severity: def.severity,
    category: def.category,
    requestPath: "",
    specPointer,
    message,
    ...(opts?.expected !== undefined ? { expected: opts.expected } : {}),
    ...(opts?.actual !== undefined ? { actual: opts.actual } : {}),
    ...(opts?.suggestion ? { suggestion: opts.suggestion } : {}),
    ...(opts?.display ? { display: opts.display } : {}),
    attribution: {
      confidence: opts?.confidence ?? 1.0,
      reasoning: opts?.reasoning ?? [
        "Detected during spec analysis at startup",
      ],
    },
  };
}

// ── E1003: Missing required metadata ─────────────────────────────────

function checkMissingMetadata(defaultedFields: string[]): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];

  for (const field of defaultedFields) {
    diagnostics.push(
      specDiagnostic(
        "E1003",
        `#/${field.replace(/\./g, "/")}`,
        `Missing required field "${field}". Steady applied a default`,
        {
          suggestion: `Add the "${field}" field to your spec`,
          expected: field,
        },
      ),
    );
  }

  return diagnostics;
}

// ── E1024: Keywords the validator does not evaluate ─────────────────

/**
 * One note per kind of keyword, with how often the spec uses it and where
 * it first does. A note per occurrence would bury everything else: some
 * published specs use `pattern` thousands of times.
 */
function checkKeywordsNotEvaluated(
  schemas: Array<{ schema: Record<string, unknown>; pointer: FragmentPointer }>,
): Diagnostic[] {
  const kinds = [
    {
      keywords: REGEX_KEYWORDS,
      what: "regular expressions",
      effect:
        "Strings are not checked against pattern, and an object with patternProperties gets no additional-property errors",
    },
    {
      keywords: CONDITIONAL_KEYWORDS,
      what: "conditional schemas",
      effect: "The schemas under these keywords are not applied to requests",
    },
  ];

  const diagnostics: Diagnostic[] = [];
  for (const kind of kinds) {
    let count = 0;
    let first: FragmentPointer | undefined;
    const used = new Set<string>();
    for (const { schema, pointer } of schemas) {
      for (const keyword of kind.keywords) {
        if (!Object.hasOwn(schema, keyword)) continue;
        count++;
        used.add(keyword);
        first ??= pointer;
      }
    }
    if (count === 0 || first === undefined) continue;

    const names = kind.keywords.filter((k) => used.has(k)).join(", ");
    diagnostics.push(
      specDiagnostic(
        "E1024",
        first,
        `The spec uses ${names} in ${count} ${
          count === 1 ? "place" : "places"
        }. Steady does not evaluate ${kind.what}`,
        {
          suggestion: `No action needed. ${kind.effect}`,
          expected: names,
          actual: count,
        },
      ),
    );
  }
  return diagnostics;
}

// ── E1023: Value of the wrong type ───────────────────────────────────

function checkShapeProblems(problems: ShapeProblem[]): Diagnostic[] {
  return problems.map((problem) =>
    specDiagnostic(
      "E1023",
      formatFragmentPointer(problem.path),
      problem.message ??
        `Expected ${problem.expected}, found ${problem.actual}. Steady ignores this value`,
      {
        suggestion: `Change the value to ${problem.expected}, or remove it`,
        expected: problem.expected,
        actual: problem.actual,
      },
    )
  );
}

// ── E1027, E1007: the keys and Path Items of the Paths Object ────────

/**
 * A key of the Paths Object that is neither a template nor an extension
 * (E1027), and a field beside a Path Item `$ref` that the referenced Path
 * Item also has (E1007): OpenAPI leaves that undefined, and Steady serves
 * the referenced one (`readPaths`).
 */
function checkPathKeys(paths: PathsReading): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  for (const key of paths.invalidKeys) {
    diagnostics.push(
      specDiagnostic(
        "E1027",
        formatFragmentPointer(["paths", key]),
        `Path ${
          JSON.stringify(key)
        } does not start with "/", so no request reaches it`,
        {
          suggestion:
            `Start the path with "/", e.g. "/${key}". A key of paths is a path template or an extension (x-...)`,
        },
      ),
    );
  }
  for (const { template, field, path, usedPath } of paths.shadowed) {
    diagnostics.push(
      specDiagnostic(
        "E1007",
        formatFragmentPointer(path),
        `"${field}" beside the $ref of path ${template} is ignored: the referenced Path Item has "${field}" too, and Steady uses that one`,
        {
          suggestion:
            `OpenAPI leaves a field on both sides undefined. Keep "${field}" in one place: here or at ${
              formatFragmentPointer(usedPath)
            }`,
        },
      ),
    );
  }
  return diagnostics;
}

// ── E1021: URI fragment in path ──────────────────────────────────────

function checkFragmentInPath(paths: PathsReading): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];

  for (const path of templatesOf(paths)) {
    if (path.includes("#")) {
      diagnostics.push(
        specDiagnostic(
          "E1021",
          formatFragmentPointer(["paths", path]),
          `Path "${path}" contains a URI fragment (#). Fragments are stripped by HTTP clients and cannot be routed.`,
          {
            suggestion:
              "Steady will skip this path during validation and fuzzing",
          },
        ),
      );
    }
  }

  return diagnostics;
}

// ── E1013: Multiple question marks in path ──────────────────────────

function checkMultipleQuestionMarks(paths: PathsReading): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];

  for (const path of templatesOf(paths)) {
    const qCount = path.split("?").length - 1;
    if (qCount > 1) {
      diagnostics.push(
        specDiagnostic(
          "E1013",
          formatFragmentPointer(["paths", path]),
          `Path "${path}" contains ${qCount} question marks`,
          {
            suggestion:
              "A path should have at most one '?' separating the path from query parameters",
          },
        ),
      );
    }
  }

  return diagnostics;
}

// ── E1014: Question mark in query parameter name/enum ───────────────

interface ResolvedParamInfo {
  name: string;
  in: string;
  schema?: { enum?: unknown[] };
}

function isResolvedParamInfo(v: unknown): v is ResolvedParamInfo {
  if (!isObject(v)) return false;
  return typeof v.name === "string" && typeof v.in === "string";
}

/**
 * Resolve a $ref within the spec. Returns null when it does not resolve;
 * that is reported once, by `checkUnresolvedRefs`.
 */
function resolveLocalRef(spec: OpenAPIRaw, ref: string): unknown {
  const result = resolveReference(spec, ref);
  return result.found ? result.value : null;
}

// ── E1029: Structured bodies Steady cannot write ────────────────────

/**
 * A structured body (an object or an array, by schema or example) in a
 * media type Steady has no writer for, in the response it serves for an
 * operation. One note per media type, with how often and where first.
 */
function checkUnwritableBodies(
  spec: OpenAPIRaw,
  paths: PathsReading,
): Diagnostic[] {
  const byType = new Map<string, { count: number; first: FragmentPointer }>();
  const resolveXml: XmlResolve = (ref) => {
    const target = resolveReference(spec, ref);
    return target.found
      ? { value: target.value, path: target.path }
      : undefined;
  };
  for (const located of operationsOf(paths)) {
    const responses = located.operation.responses ?? {};
    const selected = selectResponse(responses);
    if (selected.key === null) continue;
    const response = resolveIfReference(spec, responses[selected.key]);
    if (!isObject(response) || !isObject(response.content)) continue;
    for (const [key, mediaType] of Object.entries(response.content)) {
      const essence = getMediaType(key);
      if (essence === null || writesStructured(essence)) continue;
      if (isStreamingMediaType(essence) || !isObject(mediaType)) continue;
      if (!declaresStructuredBody(spec, mediaType)) continue;
      // XML is written when the schema names the root element.
      if (
        isXmlMediaType(essence) &&
        xmlRootName(mediaType.schema, resolveXml) !== undefined
      ) continue;
      const entry = byType.get(essence);
      if (entry) entry.count++;
      else {
        byType.set(essence, {
          count: 1,
          first: formatFragmentPointer([
            ...located.at,
            "responses",
            selected.key,
            "content",
            key,
          ]),
        });
      }
    }
  }
  return [...byType].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map((
    [essence, { count, first }],
  ) =>
    specDiagnostic(
      "E1029",
      first,
      `The spec declares an object or array body for ${essence} in ${count} ${
        count === 1 ? "response" : "responses"
      }. Steady sends it as JSON text`,
      {
        suggestion:
          `No action needed. A client that asks for ${essence} gets JSON text, marked with X-Steady-Response-Warning: serialized-as-json; without Accept, Steady picks a JSON or YAML type the response offers`,
        expected: essence,
        actual: count,
      },
    )
  );
}

/** Whether a Media Type Object's schema or example is an object or array. */
function declaresStructuredBody(
  spec: OpenAPIRaw,
  mediaType: Record<string, unknown>,
): boolean {
  const structured = (value: unknown) =>
    typeof value === "object" && value !== null;
  if (mediaType.example !== undefined) return structured(mediaType.example);
  if (isObject(mediaType.examples)) {
    const first = Object.values(mediaType.examples)[0];
    const example = resolveIfReference(spec, first);
    if (isObject(example) && "value" in example) {
      return structured(example.value);
    }
  }
  return isStructuredSchema(spec, mediaType.schema, 0);
}

/**
 * A schema whose values are objects or arrays: by `type`, by `properties`
 * or `items`, or by every member of its composition. Through `$ref`.
 */
function isStructuredSchema(
  spec: OpenAPIRaw,
  value: unknown,
  depth: number,
): boolean {
  if (depth > 16) return false;
  const schema = resolveIfReference(spec, value);
  if (!isObject(schema)) return false;
  const types = Array.isArray(schema.type) ? schema.type : [schema.type];
  if (types.includes("object") || types.includes("array")) {
    return types.every((t) => t === "object" || t === "array" || t === "null");
  }
  if (schema.type !== undefined) return false;
  if (schema.properties !== undefined || schema.items !== undefined) {
    return true;
  }
  for (const keyword of ["allOf", "oneOf", "anyOf"]) {
    const members = schema[keyword];
    if (Array.isArray(members) && members.length > 0) {
      return members.some((m) => isStructuredSchema(spec, m, depth + 1));
    }
  }
  return false;
}

/** `value`, or the object its `$ref` names when it is a reference. */
function resolveIfReference(spec: OpenAPIRaw, value: unknown): unknown {
  if (isObject(value) && typeof value.$ref === "string") {
    return resolveLocalRef(spec, value.$ref);
  }
  return value;
}

function resolveParam(
  spec: OpenAPIRaw,
  param: unknown,
): ResolvedParamInfo | null {
  if (!isObject(param)) return null;
  if (typeof param.$ref === "string") {
    const resolved = resolveLocalRef(spec, param.$ref);
    if (isResolvedParamInfo(resolved)) return resolved;
    return null;
  }
  if (isResolvedParamInfo(param)) return param;
  return null;
}

function checkQuestionMarkInParams(
  spec: OpenAPIRaw,
  paths: PathsReading,
): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const check = (list: unknown[] | undefined, at: PointerPath) => {
    for (const param of list ?? []) {
      const resolved = resolveParam(spec, param);
      if (!resolved) continue;
      diagnostics.push(...checkParamForQuestionMark(resolved, at));
    }
  };

  for (const entry of paths.entries) {
    check(entry.item.parameters, entry.fieldPath("parameters"));
  }
  for (const { operation, at } of operationsOf(paths)) {
    check(operation.parameters, [...at, "parameters"]);
  }

  return diagnostics;
}

function checkParamForQuestionMark(
  param: ResolvedParamInfo,
  listPath: PointerPath,
): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const pointer = formatFragmentPointer(listPath);

  if (param.name.includes("?")) {
    diagnostics.push(
      specDiagnostic(
        "E1014",
        pointer,
        `Parameter name "${param.name}" contains a question mark`,
        {
          suggestion:
            "Question marks in parameter names likely indicate a URL encoding issue",
        },
      ),
    );
  }

  if (param.schema?.enum) {
    for (const value of param.schema.enum) {
      if (typeof value === "string" && value.includes("?")) {
        diagnostics.push(
          specDiagnostic(
            "E1014",
            pointer,
            `Enum value "${value}" in parameter "${param.name}" contains a question mark`,
            {
              suggestion:
                "Question marks in enum values likely indicate a URL encoding issue",
            },
          ),
        );
      }
    }
  }

  return diagnostics;
}

// ── E1008: Duplicate path patterns ──────────────────────────────────

function checkDuplicatePathPatterns(paths: PathsReading): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const normalized = new Map<string, string[]>();

  for (const path of templatesOf(paths)) {
    const norm = path.replace(/\{[^}]+\}/g, "{*}");
    const existing = normalized.get(norm);
    if (existing) {
      existing.push(path);
    } else {
      normalized.set(norm, [path]);
    }
  }

  for (const [_norm, conflicting] of normalized) {
    if (conflicting.length > 1) {
      diagnostics.push(
        specDiagnostic(
          "E1008",
          "#/paths",
          `Conflicting path patterns: ${conflicting.join(", ")}`,
          {
            suggestion:
              "These paths match the same URL patterns. Routing will use first match",
            display: {
              context: conflicting.map((p) => ({ text: p })),
            },
          },
        ),
      );
    }
  }

  return diagnostics;
}

// ── E1009: Duplicate path parameter names in template ───────────────

function checkDuplicatePathParamNames(paths: PathsReading): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];

  for (const path of templatesOf(paths)) {
    const paramNames: string[] = [];
    const re = /\{([^}]+)\}/g;
    let match;
    while ((match = re.exec(path)) !== null) {
      if (match[1] !== undefined) paramNames.push(match[1]);
    }

    const seen = new Set<string>();
    for (const name of paramNames) {
      if (seen.has(name)) {
        diagnostics.push(
          specDiagnostic(
            "E1009",
            formatFragmentPointer(["paths", path]),
            `Path "${path}" has duplicate parameter name "{${name}}"`,
            {
              suggestion:
                "Each path parameter name must be unique within a path template",
            },
          ),
        );
      }
      seen.add(name);
    }
  }

  return diagnostics;
}

// ── Responses: E1010, E1015, E1017, E1018, E1019, E1025 ─────────────

/**
 * The members of each operation's Responses Object, read by
 * `parseResponseKey`, and the response the mock answers with
 * (`selectResponse`). The router reads them the same way, so what is said
 * here is what a request gets.
 */
function checkResponses(
  spec: OpenAPIRaw,
  paths: PathsReading,
): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];

  for (const located of operationsOf(paths)) {
    const { template, method, operation } = located;
    const operationName = `${method.toUpperCase()} ${template}`;
    const responses = operation.responses ?? {};
    const at = (...segments: string[]) =>
      formatFragmentPointer([...located.at, "responses", ...segments]);

    // Members other than extensions, and those that name a response.
    let members = 0;
    const interim: string[] = [];

    for (const [key, value] of Object.entries(responses)) {
      const parsed = parseResponseKey(key);
      if (parsed.kind === "extension") continue;
      members++;

      if (parsed.kind === "invalid") {
        diagnostics.push(
          specDiagnostic(
            "E1025",
            at(key),
            `Response key ${
              JSON.stringify(key)
            } on ${operationName} is not a status code, a range or "default"`,
            {
              suggestion:
                'Use a status code such as "200", a range such as "2XX", or "default". Steady ignores the response under this key',
            },
          ),
        );
        continue;
      }

      if (parsed.kind === "range" && parsed.lowercase) {
        diagnostics.push(
          specDiagnostic(
            "E1015",
            at(key),
            `Response key ${
              JSON.stringify(key)
            } on ${operationName} writes the range in lowercase; OpenAPI defines ranges as ${parsed.range}XX`,
            {
              suggestion:
                `Steady reads it as the range ${parsed.range}XX, but other tools may not. Write it as "${parsed.range}XX"`,
            },
          ),
        );
      }

      if (parsed.kind !== "status") continue;
      const { status } = parsed;
      if (isInterimStatus(status)) {
        interim.push(key);
        continue;
      }

      const response = resolveIfReference(spec, value);
      if (!isObject(response)) continue;

      if (isRedirectStatus(status)) {
        const headers = response.headers;
        const hasLocation = isObject(headers) &&
          Object.keys(headers).some((h) => h.toLowerCase() === "location");
        if (!hasLocation) {
          diagnostics.push(
            specDiagnostic(
              "E1017",
              at(key),
              `${key} response on ${operationName} has no Location header. A ${status} redirect names its target in Location (RFC 9110, section 15.4)`,
              {
                suggestion:
                  "Add a Location header with an example value, e.g. headers: { Location: { schema: { type: string }, example: '/resource/123' } }. Without one, Steady redirects to /_x-steady/redirected.",
              },
            ),
          );
        }
      }

      if (isNullBodyStatus(status)) {
        const content = response.content;
        if (isObject(content) && Object.keys(content).length > 0) {
          diagnostics.push(
            specDiagnostic(
              "E1018",
              at(key),
              `${key} response on ${operationName} defines body content, but HTTP ${status} must not have a body`,
              {
                suggestion:
                  `Remove the content field from the ${key} response. Steady will strip the body at runtime to avoid crashes`,
              },
            ),
          );
        }
      }
    }

    if (members === 0) {
      diagnostics.push(
        specDiagnostic(
          "E1010",
          at(),
          `Operation ${operationName} has no response definitions`,
          {
            suggestion:
              "Every operation should define at least one response status code",
          },
        ),
      );
      continue;
    }

    const selected = selectResponse(responses);
    if (selected.key !== null && selected.status >= 400) {
      const from = selected.key === String(selected.status)
        ? ""
        : ` (the ${selected.key} response)`;
      diagnostics.push(
        specDiagnostic(
          "E1019",
          at(),
          `${operationName} declares no success response, so Steady answers every valid request with ${selected.status}${from}`,
          {
            suggestion:
              "Add the response the operation returns when it succeeds, e.g. 200 or 201",
          },
        ),
      );
    } else if (selected.key === null && interim.length > 0) {
      diagnostics.push(
        specDiagnostic(
          "E1019",
          at(),
          `${operationName} declares only interim responses (${
            interim.join(", ")
          }), which are never a final answer, so Steady answers 200 with no content`,
          {
            suggestion:
              "Add the response the operation returns when it succeeds, e.g. 200 or 201",
          },
        ),
      );
    }
  }

  return diagnostics;
}

// ── E1020: Request body on unconventional methods ───────────────────

// GET/HEAD bodies are stripped by the HTTP server before Steady can read them.
const BODY_STRIPPED_METHODS = new Set(["get", "head"]);

const UNCONVENTIONAL_BODY_METHODS = new Set([
  "get",
  "head",
  "delete",
  "options",
]);

function checkUnconventionalRequestBody(paths: PathsReading): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];

  for (const { template, method, operation, at } of operationsOf(paths)) {
    if (!UNCONVENTIONAL_BODY_METHODS.has(method)) continue;
    if (!operation.requestBody) continue;

    const stripped = BODY_STRIPPED_METHODS.has(method);
    diagnostics.push(
      specDiagnostic(
        "E1020",
        formatFragmentPointer([...at, "requestBody"]),
        `${method.toUpperCase()} ${template} defines a request body. HTTP ${method.toUpperCase()} requests conventionally do not carry a body`,
        {
          suggestion: stripped
            ? `${method.toUpperCase()} request bodies are stripped by the HTTP layer before Steady can read them. Body validation will be skipped. Consider using the QUERY method instead if a request body is required`
            : "Steady will validate the body if present. No action needed unless this is unintentional",
        },
      ),
    );
  }

  return diagnostics;
}

// ── E1022: Invalid content type key ─────────────────────────────────

function checkInvalidContentTypeKeys(
  spec: OpenAPIRaw,
  paths: PathsReading,
): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const suggestion =
    'Replace with a valid media type like "application/json". The schema under this key is unreachable until fixed';

  /** E1022 for each invalid key of the content of `holder` (followed). */
  const check = (
    holder: unknown,
    holderPath: PointerPath,
    where: string,
  ) => {
    const followed = followReference(spec, holder, holderPath);
    if (!followed || !isObject(followed.value)) return;
    const content = followed.value.content;
    if (!isObject(content)) return;
    for (const key of Object.keys(content)) {
      if (getMediaType(key) !== null) continue;
      diagnostics.push(
        specDiagnostic(
          "E1022",
          formatFragmentPointer([...followed.path, "content", key]),
          `Invalid content type key ${JSON.stringify(key)} in ${where}`,
          { suggestion },
        ),
      );
    }
  };

  for (const { template, method, operation, at } of operationsOf(paths)) {
    const operationName = `${method.toUpperCase()} ${template}`;
    if (operation.requestBody) {
      check(
        operation.requestBody,
        [...at, "requestBody"],
        `request body for ${operationName}`,
      );
    }
    for (const [key, response] of Object.entries(operation.responses ?? {})) {
      const kind = parseResponseKey(key).kind;
      if (kind === "extension" || kind === "invalid") continue;
      check(
        response,
        [...at, "responses", key],
        `${key} response for ${operationName}`,
      );
    }
  }

  return diagnostics;
}

// ── E1011: Invalid component names ──────────────────────────────────

const VALID_COMPONENT_NAME = /^[a-zA-Z0-9._-]+$/;

const COMPONENT_SECTIONS: (keyof ComponentsObject)[] = [
  "schemas",
  "responses",
  "parameters",
  "examples",
  "requestBodies",
  "headers",
  "securitySchemes",
  "links",
  "callbacks",
  "pathItems",
];

function checkInvalidComponentNames(spec: OpenAPIRaw): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];

  if (!spec.components) return diagnostics;

  for (const section of COMPONENT_SECTIONS) {
    const obj = spec.components[section];
    if (!obj) continue;

    for (const name of Object.keys(obj)) {
      if (!VALID_COMPONENT_NAME.test(name)) {
        diagnostics.push(
          specDiagnostic(
            "E1011",
            formatFragmentPointer(["components", section, name]),
            `Component name "${name}" contains invalid characters`,
            {
              suggestion:
                "Component names must match the regex ^[a-zA-Z0-9._-]+$",
            },
          ),
        );
      }
    }
  }

  return diagnostics;
}

// ── One walk of the document ────────────────────────────────────────
//
// References and schemas come from `indexDocument` in @steady/openapi,
// which walks the document along the OpenAPI model: a `$ref` or an
// `$anchor` inside an example, a default or an extension is data. The same
// walk builds the index that SchemaRegistry resolves against.

interface RefInfo {
  /** Fragment pointer to the object containing this $ref. */
  pointer: FragmentPointer;
  /** The $ref value itself (e.g., "#/components/schemas/User"). */
  ref: string;
  /** What the reference stands for: an OpenAPI object or a schema. */
  to: ReferenceTarget;
  /** Other keys on the same object alongside $ref. */
  siblingKeys: string[];
}

interface WalkResult {
  refs: RefInfo[];
  /** Every schema object, with its fragment-pointer location. */
  schemas: Array<{ schema: Record<string, unknown>; pointer: FragmentPointer }>;
  /** Header declarations OpenAPI ignores, in document order. */
  ignoredHeaders: IgnoredHeader[];
  misplacedStyles: MisplacedStyle[];
  docIndex: DocIndex;
}

/** A parameter whose style OpenAPI does not define for its location. */
interface MisplacedStyle {
  name: string;
  in: string;
  style: string;
  pointer: FragmentPointer;
}

/**
 * The styles OpenAPI defines for each location (Parameter Object, Style
 * Values, 3.0.3 to 3.1.1), the first one the default.
 */
const STYLES_BY_LOCATION: Readonly<Record<string, readonly string[]>> = {
  path: ["simple", "label", "matrix"],
  query: ["form", "spaceDelimited", "pipeDelimited", "deepObject"],
  header: ["simple"],
  cookie: ["form"],
};

interface IgnoredHeader {
  declaration: HeaderDeclaration;
  /** The name as the spec writes it. */
  name: string;
  pointer: FragmentPointer;
}

function walkSpec(spec: OpenAPIRaw): WalkResult {
  const refs: RefInfo[] = [];
  const schemas: WalkResult["schemas"] = [];
  const ignoredHeaders: IgnoredHeader[] = [];
  const misplacedStyles: MisplacedStyle[] = [];
  const docIndex = indexDocument(spec, {
    object(node, kind, at) {
      if (kind === "Parameter") {
        const allowed = typeof node.in === "string"
          ? STYLES_BY_LOCATION[node.in]
          : undefined;
        if (
          allowed !== undefined && typeof node.style === "string" &&
          typeof node.name === "string" && !allowed.includes(node.style)
        ) {
          misplacedStyles.push({
            name: node.name,
            in: String(node.in),
            style: node.style,
            pointer: formatLink(linkPath(["style"], at)),
          });
        }
        if (
          node.in === "header" && typeof node.name === "string" &&
          isIgnoredHeader("parameter", node.name)
        ) {
          ignoredHeaders.push({
            declaration: "parameter",
            name: node.name,
            pointer: formatLink(at),
          });
        }
        return;
      }
      if (kind !== "Response" && kind !== "Encoding") return;
      const declaration = kind === "Response" ? "response" : "encoding";
      if (!isObject(node.headers)) return;
      for (const name of Object.keys(node.headers)) {
        if (!isIgnoredHeader(declaration, name)) continue;
        ignoredHeaders.push({
          declaration,
          name,
          pointer: formatLink(linkPath(["headers", name], at)),
        });
      }
    },
    reference(ref, to, at, holder) {
      refs.push({
        pointer: formatLink(at),
        ref,
        to,
        siblingKeys: Object.keys(holder).filter((k) => k !== "$ref"),
      });
    },
    schema(schema, at) {
      schemas.push({ schema, pointer: formatLink(at) });
    },
  });
  return { refs, schemas, ignoredHeaders, misplacedStyles, docIndex };
}

// ── E1028: Parameter style not defined for its location ─────────────

function checkMisplacedStyles(found: MisplacedStyle[]): Diagnostic[] {
  return found.map(({ name, in: location, style, pointer }) => {
    const allowed = STYLES_BY_LOCATION[location] ?? [];
    const fallback = allowed[0] ?? "the default";
    return specDiagnostic(
      "E1028",
      pointer,
      `Parameter "${name}" in ${location} has style ${
        JSON.stringify(style)
      }, which OpenAPI does not define for ${location} parameters (${
        allowed.join(", ")
      }). Steady reads it in ${fallback} style`,
      {
        suggestion: `Use one of ${
          allowed.join(", ")
        }, or remove style to use ${fallback}`,
        expected: allowed,
        actual: style,
      },
    );
  });
}

// ── E1026: Header declarations OpenAPI ignores ──────────────────────

/** What describes a header whose declaration OpenAPI ignores. */
function describedBy(declaration: HeaderDeclaration, name: string): string {
  if (declaration === "response") return "the response's content";
  if (declaration === "encoding") return "the encoding's contentType";
  switch (name.toLowerCase()) {
    case "accept":
      return "the content of the responses, which requests negotiate against";
    case "content-type":
      return "requestBody.content";
    default:
      return "security and components.securitySchemes";
  }
}

const IGNORED_HEADER_RULES: Readonly<Record<HeaderDeclaration, string>> = {
  parameter:
    "OpenAPI says a header parameter named Accept, Content-Type or Authorization SHALL be ignored",
  response:
    "OpenAPI says a response header named Content-Type SHALL be ignored",
  encoding:
    "OpenAPI says Content-Type SHALL be ignored among an encoding's headers",
};

const DECLARATION_NOUNS: Readonly<Record<HeaderDeclaration, string>> = {
  parameter: "Header parameter",
  response: "Response header",
  encoding: "Encoding header",
};

/**
 * One note per ignored name and kind of declaration, with the number of
 * declarations and the first one: some specs declare Accept on every
 * operation (loket.nl V2: 1318 declarations).
 */
function checkIgnoredHeaders(found: IgnoredHeader[]): Diagnostic[] {
  const groups = new Map<string, { first: IgnoredHeader; count: number }>();
  for (const header of found) {
    const key = `${header.declaration}:${header.name.toLowerCase()}`;
    const group = groups.get(key);
    if (group) group.count++;
    else groups.set(key, { first: header, count: 1 });
  }
  const diagnostics: Diagnostic[] = [];
  for (const { first, count } of groups.values()) {
    const { declaration, name } = first;
    diagnostics.push(
      specDiagnostic(
        "E1026",
        first.pointer,
        `${DECLARATION_NOUNS[declaration]} ${
          JSON.stringify(name)
        } is declared in ${count} ${
          count === 1 ? "place" : "places"
        } and ignored: ${IGNORED_HEADER_RULES[declaration]}`,
        {
          suggestion: `${name} is described by ${
            describedBy(declaration, name)
          }. Steady does not check this declaration; remove it`,
          actual: count,
        },
      ),
    );
  }
  return diagnostics;
}

// ── E1007: Keywords alongside $ref (3.0.x only) ────────────────────

function checkRefSiblings(
  spec: OpenAPIRaw,
  refs: RefInfo[],
): Diagnostic[] {
  // In OpenAPI 3.1.x, siblings alongside $ref are valid (JSON Schema 2020-12).
  // In 3.0.x, only $ref is processed. Siblings are ignored.
  if (spec.openapi.startsWith("3.1")) return [];

  const diagnostics: Diagnostic[] = [];

  for (const info of refs) {
    if (info.siblingKeys.length === 0) continue;
    // The fields beside a Path Item's $ref are Path Item fields, not
    // siblings of a Reference Object.
    if (info.to === "PathItem") continue;
    // Steady doesn't serve webhooks. Skip refs from webhook schemas
    if (info.pointer.startsWith("#/webhooks/")) continue;
    // summary/description alongside $ref are so commonly used that flagging
    // them would be noisy. Skip them.
    const meaningful = info.siblingKeys.filter(
      (k) => k !== "summary" && k !== "description",
    );
    if (meaningful.length === 0) continue;

    diagnostics.push(
      specDiagnostic(
        "E1007",
        info.pointer,
        `Keywords [${
          meaningful.join(", ")
        }] alongside $ref are ignored in OpenAPI ${spec.openapi}`,
        {
          suggestion:
            "In OpenAPI 3.0.x, only $ref is processed. Move other keywords into the referenced schema or upgrade to 3.1",
          actual: meaningful,
          display: {
            context: meaningful.map((k) => ({ text: k })),
            notes: [
              `In OpenAPI ${spec.openapi}, these keywords are ignored when $ref is present`,
            ],
          },
        },
      ),
    );
  }

  return diagnostics;
}

// ── E1004: Unresolved $ref ──────────────────────────────────────────

function checkUnresolvedRefs(
  spec: OpenAPIRaw,
  refs: RefInfo[],
  resources: SchemaResources,
): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  // Large specs make thousands of references to a few thousand targets;
  // each target is resolved once. A reference is resolved against the base
  // URI where it is (an $id changes it), so the base is part of the key.
  const resolutions = new Map<string, ReferenceResolution>();

  const nested = resources.hasNested;
  for (const info of refs) {
    const base = nested ? resources.baseOf(info.pointer) : DOCUMENT_BASE;
    // Without nested resources the base is the same everywhere.
    const key = nested ? `${base} ${info.ref}` : info.ref;
    let resolution = resolutions.get(key);
    if (resolution === undefined) {
      resolution = resolveReferenceIn(spec, resources, info.ref, base);
      resolutions.set(key, resolution);
    }
    if (!resolution.found) {
      diagnostics.push(unresolvedRefDiagnostic(info, resolution));
    }
  }

  return diagnostics;
}

function unresolvedRefDiagnostic(
  info: RefInfo,
  resolution: Extract<ReferenceResolution, { found: false }>,
): Diagnostic {
  const { message, suggestion, label } = describeUnresolved(
    info.ref,
    resolution,
  );
  return specDiagnostic("E1004", info.pointer, message, {
    suggestion,
    actual: info.ref,
    reasoning: [resolution.detail],
    display: {
      context: [{
        text: `$ref: '${info.ref}'`,
        highlight: { start: 6, end: 6 + info.ref.length + 2, label },
      }],
    },
  });
}

function describeUnresolved(
  ref: string,
  resolution: Extract<ReferenceResolution, { found: false }>,
): { message: string; suggestion: string; label: string } {
  switch (resolution.reason) {
    case "other-document":
      return {
        message: `Reference to another document: ${ref}`,
        suggestion:
          "Steady reads one document and does not load the files or URLs it references. Bundle the spec into one file (for example with `redocly bundle`) and load that",
        label: "In another document",
      };
    case "invalid":
      return {
        message: `Invalid reference: ${ref}. ${resolution.detail}`,
        suggestion:
          "Write the reference as '#' followed by a JSON Pointer, e.g. '#/components/schemas/User'. Escape '~' as ~0 and '/' as ~1 in names",
        label: "Not a valid reference",
      };
    case "anchor":
    case "not-found":
      return {
        message: `Unresolved reference: ${ref}`,
        suggestion: "Check that the referenced path exists in the spec",
        label: "Target does not exist",
      };
  }
}

// ── E1005: Circular $ref ────────────────────────────────────────────

function checkCircularRefs(
  refs: RefInfo[],
  spec: OpenAPIRaw,
): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];

  // Collect all ref targets as graph nodes (already #-prefixed via $ref values)
  const targets = new Set<string>();
  for (const info of refs) {
    if (!info.ref.startsWith("#")) continue;
    targets.add(info.ref);
  }

  // Build adjacency list AND track which RefInfos create each edge.
  // All keys/values use #-prefixed pointers (FragmentPointer convention).
  const edges = new Map<string, Set<string>>();
  const edgeRefs = new Map<string, Map<string, RefInfo[]>>();

  for (const info of refs) {
    if (!info.ref.startsWith("#")) continue;

    // Find which target this ref is nested under (longest prefix match).
    // Walk up the pointer path checking each ancestor against the target set.
    let container: string | null = null;
    let path: string = info.pointer;
    while (path.length > 0) {
      if (targets.has(path)) {
        container = path;
        break;
      }
      const lastSlash = path.lastIndexOf("/");
      if (lastSlash < 0) break;
      path = path.slice(0, lastSlash);
    }

    if (container === null) continue;

    // Add to adjacency list
    const existing = edges.get(container);
    if (existing) {
      existing.add(info.ref);
    } else {
      edges.set(container, new Set([info.ref]));
    }

    // Track RefInfo for this edge
    let containerMap = edgeRefs.get(container);
    if (!containerMap) {
      containerMap = new Map();
      edgeRefs.set(container, containerMap);
    }
    let targetList = containerMap.get(info.ref);
    if (!targetList) {
      targetList = [];
      containerMap.set(info.ref, targetList);
    }
    targetList.push(info);
  }

  // DFS cycle detection with path tracking
  const WHITE = 0;
  const GRAY = 1;
  const BLACK = 2;
  const color = new Map<string, number>();
  const reported = new Set<string>();
  const stack: string[] = [];

  function dfs(node: string): void {
    color.set(node, GRAY);
    stack.push(node);

    const neighbors = edges.get(node);
    if (neighbors) {
      for (const next of neighbors) {
        const nextColor = color.get(next) ?? WHITE;
        if (nextColor === GRAY) {
          // Back-edge found: cycle is stack[indexOf(next)..] → next
          const startIdx = stack.indexOf(next);
          if (startIdx < 0) continue;

          const cyclePath = stack.slice(startIdx);

          const cycleKey = [...cyclePath].sort().join(",");
          if (reported.has(cycleKey)) continue;

          // Only report forced cycles (no escape hatch on any edge)
          if (isCycleForced(cyclePath, edgeRefs, spec)) {
            reported.add(cycleKey);

            const displayContext: Array<{ text: string }> = [];
            for (let j = 0; j < cyclePath.length; j++) {
              const n = cyclePath[j];
              if (n === undefined) continue;
              displayContext.push({ text: j === 0 ? n : `-> ${n}` });
            }
            displayContext.push({ text: `-> ${next} (cycle)` });

            diagnostics.push(
              specDiagnostic(
                "E1005",
                next,
                `Forced circular reference (no base case) at ${next}`,
                {
                  suggestion:
                    "All paths through this cycle use required properties with no non-recursive alternative. Response generation will truncate at depth limit.",
                  display: { context: displayContext },
                },
              ),
            );
          }
        } else if (nextColor === WHITE) {
          dfs(next);
        }
      }
    }

    stack.pop();
    color.set(node, BLACK);
  }

  const allNodes = new Set([...edges.keys(), ...targets]);
  for (const node of allNodes) {
    if ((color.get(node) ?? WHITE) === WHITE) {
      dfs(node);
    }
  }

  return diagnostics;
}

/**
 * Check if every edge in a cycle is forced (no escape hatch).
 * A cycle is forced only if there is no way to break it.
 */
function isCycleForced(
  cyclePath: string[],
  edgeRefs: Map<string, Map<string, RefInfo[]>>,
  spec: OpenAPIRaw,
): boolean {
  for (let i = 0; i < cyclePath.length; i++) {
    const from = cyclePath[i];
    const to = cyclePath[(i + 1) % cyclePath.length];
    if (from === undefined || to === undefined) return false;

    const refInfos = edgeRefs.get(from)?.get(to) ?? [];
    if (!isEdgeForced(spec, from, refInfos)) {
      return false; // This edge has an escape → cycle not forced
    }
  }
  return true;
}

/**
 * An edge is forced if at least one ref path has no escape hatch.
 * (If all ref paths from container to target have escape hatches,
 * you never HAVE to follow this edge.)
 */
function isEdgeForced(
  spec: OpenAPIRaw,
  container: string,
  refInfos: RefInfo[],
): boolean {
  for (const info of refInfos) {
    if (!refPathHasEscapeHatch(spec, container, info.pointer)) {
      return true; // At least one forced path exists
    }
  }
  return false; // All paths have escape hatches → edge not forced
}

/** Get the `required` array from a schema at the given pointer, or empty. */
function getRequiredAt(spec: OpenAPIRaw, pointer: string): string[] {
  const schema = resolveLocalRef(spec, pointer);
  if (!isObject(schema)) return [];
  const req = schema.required;
  return Array.isArray(req) ? req.filter((r) => typeof r === "string") : [];
}

/**
 * Check if a ref path from container to refPointer has an escape hatch.
 *
 * Escape hatches:
 * - Optional property (not in parent's `required` array)
 * - Array `items` (default minItems is 0 → empty array is valid)
 * - `oneOf` / `anyOf` (at least one non-recursive alternative)
 * - `additionalProperties` (optional by nature)
 */
function refPathHasEscapeHatch(
  spec: OpenAPIRaw,
  containerPointer: string,
  refPointer: string,
): boolean {
  const relativePath = refPointer.slice(containerPointer.length);
  if (!relativePath.startsWith("/")) return false;

  const segments = relativePath.slice(1).split("/");

  let currentPath = containerPointer;
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i];
    if (segment === undefined) continue;

    if (segment === "properties") {
      const propName = segments[i + 1];
      if (propName === undefined) {
        currentPath += "/properties";
        continue;
      }
      // Check if this property is required in the schema at currentPath
      const required = getRequiredAt(spec, currentPath);
      if (!required.includes(propName)) {
        return true; // Optional property → escape hatch
      }
      currentPath += `/properties/${propName}`;
      i++; // skip the property name segment
    } else if (segment === "items") {
      return true; // Array items → escape hatch (minItems defaults to 0)
    } else if (segment === "oneOf" || segment === "anyOf") {
      return true; // Variant type → escape hatch
    } else if (segment === "additionalProperties") {
      return true; // Additional properties are optional
    } else {
      currentPath += `/${segment}`;
    }
  }

  return false; // No escape hatch found → path is forced
}

// ── E1012: Impossible schema constraints ────────────────────────────

/**
 * Compute effective numeric bounds from a schema.
 *
 * Handles both forms by inspecting the actual value type:
 * - Number → standalone exclusive bound (3.1.x style)
 * - Boolean true → makes minimum/maximum exclusive (3.0.x style)
 *
 * Real specs mix both styles regardless of declared version.
 */
function getEffectiveBounds(
  schema: Record<string, unknown>,
): {
  lower?: number;
  upper?: number;
  lowerExclusive: boolean;
  upperExclusive: boolean;
} {
  const minimum = numProp(schema, "minimum");
  const maximum = numProp(schema, "maximum");
  const exMin = schema.exclusiveMinimum;
  const exMax = schema.exclusiveMaximum;

  let lower: number | undefined;
  let upper: number | undefined;
  let lowerExclusive = false;
  let upperExclusive = false;

  // Lower bound
  if (typeof exMin === "number") {
    if (minimum !== undefined && minimum > exMin) {
      lower = minimum; // minimum is tighter
    } else {
      lower = exMin;
      lowerExclusive = true;
    }
  } else if (exMin === true && minimum !== undefined) {
    lower = minimum;
    lowerExclusive = true;
  } else {
    lower = minimum;
  }

  // Upper bound
  if (typeof exMax === "number") {
    if (maximum !== undefined && maximum < exMax) {
      upper = maximum; // maximum is tighter
    } else {
      upper = exMax;
      upperExclusive = true;
    }
  } else if (exMax === true && maximum !== undefined) {
    upper = maximum;
    upperExclusive = true;
  } else {
    upper = maximum;
  }

  return { lower, upper, lowerExclusive, upperExclusive };
}

function checkImpossibleConstraints(
  schemas: WalkResult["schemas"],
): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];

  for (const { schema, pointer } of schemas) {
    // Numeric range inversions
    const bounds = getEffectiveBounds(schema);

    if (bounds.lower !== undefined && bounds.upper !== undefined) {
      const impossible = bounds.lowerExclusive || bounds.upperExclusive
        ? bounds.lower >= bounds.upper
        : bounds.lower > bounds.upper;

      if (impossible) {
        const lowerLabel = bounds.lowerExclusive
          ? `exclusiveMinimum (${bounds.lower})`
          : `minimum (${bounds.lower})`;
        const upperLabel = bounds.upperExclusive
          ? `exclusiveMaximum (${bounds.upper})`
          : `maximum (${bounds.upper})`;
        const op = bounds.lowerExclusive || bounds.upperExclusive ? ">=" : ">";

        diagnostics.push(
          specDiagnostic(
            "E1012",
            pointer,
            `Impossible constraint: ${lowerLabel} ${op} ${upperLabel}`,
            {
              expected: bounds.lowerExclusive || bounds.upperExclusive
                ? "lower bound < upper bound (exclusive)"
                : "minimum <= maximum",
              actual: { lower: bounds.lower, upper: bounds.upper },
            },
          ),
        );
      }
    }

    // String length
    const minLength = numProp(schema, "minLength");
    const maxLength = numProp(schema, "maxLength");
    if (
      minLength !== undefined && maxLength !== undefined &&
      minLength > maxLength
    ) {
      diagnostics.push(
        specDiagnostic(
          "E1012",
          pointer,
          `Impossible constraint: minLength (${minLength}) > maxLength (${maxLength})`,
          {
            expected: "minLength <= maxLength",
            actual: { minLength, maxLength },
          },
        ),
      );
    }

    // Array size
    const minItems = numProp(schema, "minItems");
    const maxItems = numProp(schema, "maxItems");
    if (
      minItems !== undefined && maxItems !== undefined &&
      minItems > maxItems
    ) {
      diagnostics.push(
        specDiagnostic(
          "E1012",
          pointer,
          `Impossible constraint: minItems (${minItems}) > maxItems (${maxItems})`,
          { expected: "minItems <= maxItems", actual: { minItems, maxItems } },
        ),
      );
    }

    // Object property count
    const minProperties = numProp(schema, "minProperties");
    const maxProperties = numProp(schema, "maxProperties");
    if (
      minProperties !== undefined && maxProperties !== undefined &&
      minProperties > maxProperties
    ) {
      diagnostics.push(
        specDiagnostic(
          "E1012",
          pointer,
          `Impossible constraint: minProperties (${minProperties}) > maxProperties (${maxProperties})`,
          {
            expected: "minProperties <= maxProperties",
            actual: { minProperties, maxProperties },
          },
        ),
      );
    }

    // required.length > maxProperties
    const required = schema.required;
    if (
      Array.isArray(required) && maxProperties !== undefined &&
      required.length > maxProperties
    ) {
      diagnostics.push(
        specDiagnostic(
          "E1012",
          pointer,
          `Impossible constraint: ${required.length} required properties but maxProperties is ${maxProperties}`,
          {
            expected: "required.length <= maxProperties",
            actual: { required: required.length, maxProperties },
          },
        ),
      );
    }

    // Empty enum
    const enumVal = schema.enum;
    if (Array.isArray(enumVal) && enumVal.length === 0) {
      diagnostics.push(
        specDiagnostic(
          "E1012",
          pointer,
          "Impossible constraint: enum is empty (no value can ever match)",
          { suggestion: "Add at least one value to the enum, or remove it" },
        ),
      );
    }

    // Const + enum conflict: const value must be in the enum
    const constVal = schema.const;
    if (
      constVal !== undefined && Array.isArray(enumVal) && enumVal.length > 0
    ) {
      if (!enumVal.some((v) => jsonEqual(v, constVal))) {
        diagnostics.push(
          specDiagnostic(
            "E1012",
            pointer,
            `Impossible constraint: const value ${
              JSON.stringify(constVal)
            } is not in enum ${JSON.stringify(enumVal)}`,
            {
              suggestion:
                "The const value must be one of the enum values, or remove one of the constraints",
              actual: { const: constVal, enum: enumVal },
            },
          ),
        );
      }
    }

    // Conflicting type in allOf
    const allOf = schema.allOf;
    if (Array.isArray(allOf)) {
      // Collect types as Sets (handling both string and array forms)
      const typeSets: Set<string>[] = [];
      for (const sub of allOf) {
        if (!isObject(sub)) continue;
        if (typeof sub.type === "string") {
          typeSets.push(new Set([sub.type]));
        } else if (Array.isArray(sub.type)) {
          const types = sub.type.filter(
            (t: unknown): t is string => typeof t === "string",
          );
          if (types.length > 0) {
            typeSets.push(new Set(types));
          }
        }
      }

      if (typeSets.length > 1) {
        // Compute intersection across all type sets
        let intersection = typeSets[0];
        if (intersection) {
          for (let i = 1; i < typeSets.length; i++) {
            const next = typeSets[i];
            if (!next) continue;
            intersection = new Set(
              [...intersection].filter((t) => next.has(t)),
            );
          }

          if (intersection.size === 0) {
            const allTypes = typeSets.map((s) => [...s]);
            diagnostics.push(
              specDiagnostic(
                "E1012",
                pointer,
                `Impossible constraint: allOf members require conflicting types: ${
                  allTypes.map((t) =>
                    t.length === 1 ? t[0] : `[${t.join(", ")}]`
                  ).join(", ")
                }`,
                {
                  suggestion:
                    "An allOf with conflicting type requirements can never validate",
                  actual: allTypes.flat(),
                },
              ),
            );
          }
        }
      }

      // allOf bound merging: collect min/max across members
      diagnostics.push(...checkAllOfBounds(allOf, pointer));

      // allOf enum intersection: empty intersection is impossible
      diagnostics.push(...checkAllOfEnums(allOf, pointer));
    }

    // Type+format conflicts
    const schemaType = schema.type;
    const format = schema.format;
    if (typeof schemaType === "string" && typeof format === "string") {
      if (isTypeFormatConflict(schemaType, format)) {
        diagnostics.push(
          specDiagnostic(
            "E1012",
            pointer,
            `Impossible constraint: type "${schemaType}" with format "${format}"`,
            {
              suggestion:
                `Format "${format}" does not apply to type "${schemaType}"`,
              actual: { type: schemaType, format },
            },
          ),
        );
      }
    }

    // Pattern on non-string type
    if (
      typeof schemaType === "string" && schemaType !== "string" &&
      typeof schema.pattern === "string"
    ) {
      diagnostics.push(
        specDiagnostic(
          "E1012",
          pointer,
          `Impossible constraint: pattern on type "${schemaType}" (pattern only applies to strings)`,
          {
            suggestion:
              `Change the type to "string" or remove the pattern constraint`,
            actual: { type: schemaType, pattern: schema.pattern },
          },
        ),
      );
    }
  }

  return diagnostics;
}

/**
 * Check for impossible merged numeric bounds across allOf members.
 * e.g., allOf: [{minimum: 10}, {maximum: 5}] is impossible.
 */
function checkAllOfBounds(
  allOf: unknown[],
  pointer: string,
): Diagnostic[] {
  let mergedMin: number | undefined;
  let mergedMax: number | undefined;
  let mergedMinExclusive = false;
  let mergedMaxExclusive = false;

  for (const sub of allOf) {
    if (!isObject(sub)) continue;
    const bounds = getEffectiveBounds(sub);
    if (bounds.lower !== undefined) {
      if (mergedMin === undefined || bounds.lower > mergedMin) {
        mergedMin = bounds.lower;
        mergedMinExclusive = bounds.lowerExclusive;
      } else if (bounds.lower === mergedMin && bounds.lowerExclusive) {
        mergedMinExclusive = true;
      }
    }
    if (bounds.upper !== undefined) {
      if (mergedMax === undefined || bounds.upper < mergedMax) {
        mergedMax = bounds.upper;
        mergedMaxExclusive = bounds.upperExclusive;
      } else if (bounds.upper === mergedMax && bounds.upperExclusive) {
        mergedMaxExclusive = true;
      }
    }
  }

  if (mergedMin === undefined || mergedMax === undefined) return [];

  const impossible = mergedMinExclusive || mergedMaxExclusive
    ? mergedMin >= mergedMax
    : mergedMin > mergedMax;

  if (!impossible) return [];

  return [
    specDiagnostic(
      "E1012",
      pointer,
      `Impossible constraint: allOf members merge to minimum (${mergedMin}) > maximum (${mergedMax})`,
      {
        suggestion:
          "The combined min/max bounds across allOf members form an empty range",
        actual: { mergedMin, mergedMax },
      },
    ),
  ];
}

/**
 * Check for empty enum intersection across allOf members.
 * e.g., allOf: [{enum: ["a","b"]}, {enum: ["c","d"]}] is impossible.
 * Only checks when 2+ members have enum constraints.
 */
function checkAllOfEnums(
  allOf: unknown[],
  pointer: string,
): Diagnostic[] {
  const enums: unknown[][] = [];
  for (const sub of allOf) {
    if (!isObject(sub)) continue;
    if (Array.isArray(sub.enum)) {
      enums.push(sub.enum);
    }
  }

  if (enums.length < 2) return [];

  // Progressive intersection, of JSON values (jsonKey), not of identities
  let intersection = new Set((enums[0] ?? []).map(jsonKey));
  for (let i = 1; i < enums.length; i++) {
    const next = new Set((enums[i] ?? []).map(jsonKey));
    intersection = new Set([...intersection].filter((k) => next.has(k)));
  }

  if (intersection.size > 0) return [];

  return [
    specDiagnostic(
      "E1012",
      pointer,
      "Impossible constraint: allOf enum intersection is empty (no value satisfies all members)",
      {
        suggestion:
          "The enum arrays across allOf members share no common values",
        actual: enums,
      },
    ),
  ];
}

/** Map of string formats that conflict with non-string types. */
const STRING_ONLY_FORMATS = new Set([
  "email",
  "uri",
  "uri-reference",
  "hostname",
  "ipv4",
  "ipv6",
  "date",
  "date-time",
  "time",
  "duration",
  "uuid",
  "regex",
  "idn-email",
  "idn-hostname",
  "iri",
  "iri-reference",
  "json-pointer",
  "relative-json-pointer",
  "uri-template",
  "binary",
  "byte",
  "password",
]);

/** Map of numeric formats that conflict with non-numeric types. */
const NUMERIC_ONLY_FORMATS = new Set([
  "int32",
  "float",
  "double",
]);

/**
 * Check if a type+format combination is unambiguously wrong.
 * Conservative: only flags clear conflicts, not edge cases.
 */
function isTypeFormatConflict(type: string, format: string): boolean {
  // String formats on non-string types
  if (type !== "string" && STRING_ONLY_FORMATS.has(format)) {
    return true;
  }
  // Numeric formats on non-numeric types
  if (
    type !== "number" && type !== "integer" &&
    NUMERIC_ONLY_FORMATS.has(format)
  ) {
    return true;
  }
  return false;
}

// ── E1016: Required property not in properties ──────────────────────

function checkRequiredNotInProperties(
  schemas: WalkResult["schemas"],
): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];

  for (const { schema, pointer } of schemas) {
    const required = schema.required;
    const properties = schema.properties;
    if (!Array.isArray(required) || !isObject(properties)) continue;

    const propertyNames = new Set(Object.keys(properties));
    for (const field of required) {
      if (typeof field !== "string") continue;
      if (!propertyNames.has(field)) {
        diagnostics.push(
          specDiagnostic(
            "E1016",
            pointer,
            `Required field "${field}" is not defined in properties`,
            {
              suggestion:
                `Add "${field}" to the properties object, or remove it from the required array`,
              expected: field,
            },
          ),
        );
      }
    }
  }

  return diagnostics;
}

// ── E1015: Non-standard usage ────────────────────────────────────────

function checkNonStandardUsage(
  schemas: WalkResult["schemas"],
  openapi: string,
): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const is30 = openapi.startsWith("3.0");
  const is31 = openapi.startsWith("3.1");

  for (const { schema, pointer } of schemas) {
    const exMin = schema.exclusiveMinimum;
    const exMax = schema.exclusiveMaximum;

    // 3.0.x expects boolean, 3.1.x expects number
    if (is30) {
      if (typeof exMin === "number") {
        diagnostics.push(
          specDiagnostic(
            "E1015",
            pointer,
            `exclusiveMinimum is a number but OpenAPI ${openapi} expects a boolean`,
            {
              suggestion:
                "Steady handles this, but other tools may not. In 3.0.x, use exclusiveMinimum: true alongside minimum",
            },
          ),
        );
      }
      if (typeof exMax === "number") {
        diagnostics.push(
          specDiagnostic(
            "E1015",
            pointer,
            `exclusiveMaximum is a number but OpenAPI ${openapi} expects a boolean`,
            {
              suggestion:
                "Steady handles this, but other tools may not. In 3.0.x, use exclusiveMaximum: true alongside maximum",
            },
          ),
        );
      }
    }

    if (is31) {
      if (typeof exMin === "boolean") {
        diagnostics.push(
          specDiagnostic(
            "E1015",
            pointer,
            `exclusiveMinimum is a boolean but OpenAPI ${openapi} expects a number`,
            {
              suggestion:
                "Steady handles this, but other tools may not. In 3.1.x, use exclusiveMinimum: <number> as a standalone bound",
            },
          ),
        );
      }
      if (typeof exMax === "boolean") {
        diagnostics.push(
          specDiagnostic(
            "E1015",
            pointer,
            `exclusiveMaximum is a boolean but OpenAPI ${openapi} expects a number`,
            {
              suggestion:
                "Steady handles this, but other tools may not. In 3.1.x, use exclusiveMaximum: <number> as a standalone bound",
            },
          ),
        );
      }
    }
  }

  return diagnostics;
}
