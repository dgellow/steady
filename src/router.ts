/**
 * Unified router for Steady.
 *
 * Matches HTTP requests against OpenAPI path patterns with:
 * - Pre-compiled routes: a map for paths without parameters, a segment
 *   trie for templated paths. Matching costs the length of the request
 *   path, not the number of paths in the spec.
 * - Query disambiguation (e.g., /templates?desc=cached_upload)
 * - E2001/E2002 diagnostic creation on failure with double-? enrichment
 *
 * Used by both MockServer (for response generation) and DiagnosticEngine
 * (for validation). Single router instance, single code path.
 */

import type {
  OperationObject,
  PathEntry,
  PathItemObject,
  PathsObject,
  SelectedResponse,
} from "@steady/openapi";
import { readPaths, selectResponse } from "@steady/openapi";
import type { Diagnostic, DiagnosticDisplay } from "./diagnostic.ts";
import { getCode } from "./codes/registry.ts";
import {
  compilePathPattern,
  fitsMixedSegment,
  matchPathSegments,
  type PathSegment,
  splitPath,
} from "./path-matcher.ts";
import { HTTP_METHODS, type HttpMethod } from "./types.ts";

// ── Types ───────────────────────────────────────────────────────────

/** Input to route matching. */
export interface RoutingRequest {
  /** URL pathname (e.g., "/users/123"). */
  path: string;
  /** HTTP method (case-insensitive). */
  method: string;
  /** Query parameters from the URL. Used for disambiguation and double-? enrichment. */
  queryParams?: URLSearchParams;
}

/** Successful match result with all info needed by server and engine. */
export interface RouteMatch {
  pathPattern: string;
  pathParams: Record<string, string>;
  operation: OperationObject;
  pathItem: PathItemObject;
  /** The path template's entry: where the operation's fields are. */
  entry: PathEntry;
  /** The response the mock answers with (`selectResponse`). */
  response: SelectedResponse;
  /** Query keys consumed during route disambiguation (e.g., ["desc"] for /templates?desc=cached_upload). */
  consumedQueryParams?: string[];
}

/** No path template matches the request path (E2001, HTTP 404). */
export interface PathNotFound {
  matched: false;
  reason: "path-not-found";
  diagnostics: Diagnostic[];
}

/** A path template matches, but not for this method (E2002, HTTP 405). */
export interface MethodNotAllowed {
  matched: false;
  reason: "method-not-allowed";
  /**
   * Methods defined by every path template that matches the request path, in
   * canonical order. This is the content of the Allow header.
   */
  allowedMethods: HttpMethod[];
  diagnostics: Diagnostic[];
}

/** Discriminated union: successful match or the reason routing failed. */
export type RouteResult =
  | { matched: true } & RouteMatch
  | PathNotFound
  | MethodNotAllowed;

/** An operation of a path item, with the response it is answered with. */
interface CompiledOperation {
  operation: OperationObject;
  response: SelectedResponse;
}

/** Pre-compiled path pattern with associated path item. */
interface CompiledPath {
  pattern: string;
  pathItem: PathItemObject;
  entry: PathEntry;
  /** The operations of the path item, by method. */
  operations: ReadonlyMap<string, CompiledOperation>;
  segments: PathSegment[];
  segmentCount: number;
  requiredQuery?: Record<string, string>;
  /**
   * Position among the templated paths in order of precedence (lower wins).
   * Unused for paths without parameters.
   */
  rank: number;
}

/**
 * Node of the trie over the segments of templated paths. A request path
 * walks it segment by segment and reaches exactly the templates whose shape
 * it fits.
 */
interface TrieNode {
  /** Next segment is this literal. */
  literals: Map<string, TrieNode>;
  /** Next segment is `prefix{param}suffix`. */
  mixed: { prefix: string; suffix: string; node: TrieNode }[];
  /** Next segment is `{param}`, whatever its name. */
  param: TrieNode | null;
  /** Templates that end here. */
  routes: CompiledPath[];
}

function newTrieNode(): TrieNode {
  return { literals: new Map(), mixed: [], param: null, routes: [] };
}

function insertRoute(root: TrieNode, route: CompiledPath): void {
  let node = root;
  for (const segment of route.segments) {
    let next: TrieNode | undefined;
    if (segment.type === "literal") {
      next = node.literals.get(segment.value);
      if (!next) {
        next = newTrieNode();
        node.literals.set(segment.value, next);
      }
    } else if (segment.type === "param") {
      next = node.param ?? newTrieNode();
      node.param = next;
    } else {
      next = node.mixed.find((m) =>
        m.prefix === segment.prefix && m.suffix === segment.suffix
      )?.node;
      if (!next) {
        next = newTrieNode();
        node.mixed.push({
          prefix: segment.prefix,
          suffix: segment.suffix,
          node: next,
        });
      }
    }
    node = next;
  }
  node.routes.push(route);
}

/**
 * Templates whose segments fit the request segments, in order of
 * precedence. Parameter values are not decoded here; a template whose value
 * fails to decode is rejected by `matchPathSegments`.
 */
function candidateRoutes(
  root: TrieNode,
  segments: readonly string[],
): CompiledPath[] {
  const found: CompiledPath[] = [];
  // Explicit stack: the depth is the number of segments in the request.
  const pending: { node: TrieNode; depth: number }[] = [{
    node: root,
    depth: 0,
  }];
  for (let item = pending.pop(); item !== undefined; item = pending.pop()) {
    const { node, depth } = item;
    if (depth === segments.length) {
      for (const route of node.routes) found.push(route);
      continue;
    }
    const segment = segments[depth];
    if (segment === undefined) continue;

    const literal = node.literals.get(segment);
    if (literal) pending.push({ node: literal, depth: depth + 1 });
    for (const m of node.mixed) {
      if (fitsMixedSegment(segment, m.prefix, m.suffix)) {
        pending.push({ node: m.node, depth: depth + 1 });
      }
    }
    if (node.param) pending.push({ node: node.param, depth: depth + 1 });
  }
  if (found.length > 1) found.sort((a, b) => a.rank - b.rank);
  return found;
}

// ── Router ──────────────────────────────────────────────────────────

export class Router {
  private readonly exactRoutes: Map<string, CompiledPath[]>;
  private readonly patternRoutes: TrieNode;
  /** The path templates, in document order, for E2001's suggestion. */
  private readonly templates: readonly string[];

  /**
   * The routes of a document's path templates, read by `readPaths`: an
   * extension under `paths` is not a route, and a referenced Path Item is
   * routed like an inline one.
   */
  constructor(document: { paths: PathsObject }) {
    const { entries } = readPaths(document);
    this.templates = entries.map((entry) => entry.template);

    const exactRoutes = new Map<string, CompiledPath[]>();
    const patternRoutes: CompiledPath[] = [];

    for (const entry of entries) {
      const { template: pattern, item: pathItem } = entry;
      // Parse query string from path if present (e.g., /files?beta=true)
      const queryIndex = pattern.indexOf("?");
      const basePath = queryIndex >= 0 ? pattern.slice(0, queryIndex) : pattern;
      const requiredQuery = queryIndex >= 0
        ? Object.fromEntries(
          new URLSearchParams(pattern.slice(queryIndex + 1)),
        )
        : undefined;

      const operations = compileOperations(pathItem);
      if (!basePath.includes("{")) {
        const compiled: CompiledPath = {
          pattern,
          pathItem,
          entry,
          operations,
          segments: [],
          segmentCount: 0,
          requiredQuery,
          rank: 0,
        };
        const existing = exactRoutes.get(basePath) ?? [];
        existing.push(compiled);
        exactRoutes.set(basePath, existing);
      } else {
        const compiled = compilePathPattern(basePath);
        patternRoutes.push({
          ...compiled,
          pattern,
          pathItem,
          entry,
          operations,
          requiredQuery,
          rank: 0,
        });
      }
    }

    // Sort exact route entries: routes with requiredQuery first (more specific)
    for (const entries of exactRoutes.values()) {
      entries.sort((a, b) => {
        if (a.requiredQuery && !b.requiredQuery) return -1;
        if (!a.requiredQuery && b.requiredQuery) return 1;
        return 0;
      });
    }

    // Sort pattern routes by specificity:
    // 1. More literal segments first
    // 2. More mixed segments (have literal prefix/suffix constraints) before pure params
    // 3. Routes with requiredQuery before those without
    // 4. Order in the spec (the sort is stable)
    const count = (route: CompiledPath, type: PathSegment["type"]) => {
      let n = 0;
      for (const s of route.segments) if (s.type === type) n++;
      return n;
    };
    const keyed = patternRoutes.map((route) => ({
      route,
      literals: count(route, "literal"),
      mixed: count(route, "mixed"),
    }));
    keyed.sort((a, b) => {
      if (b.literals !== a.literals) return b.literals - a.literals;
      if (b.mixed !== a.mixed) return b.mixed - a.mixed;
      if (a.route.requiredQuery && !b.route.requiredQuery) return -1;
      if (!a.route.requiredQuery && b.route.requiredQuery) return 1;
      return 0;
    });

    const trie = newTrieNode();
    keyed.forEach(({ route }, rank) => {
      route.rank = rank;
      insertRoute(trie, route);
    });

    this.exactRoutes = exactRoutes;
    this.patternRoutes = trie;
  }

  /**
   * Match a request against the spec's path templates.
   *
   * Tries paths without parameters first (a map lookup), then the templated
   * paths that fit the request, most specific first.
   * Handles query disambiguation. On failure, returns E2001/E2002 diagnostics
   * with double-? enrichment.
   */
  match(request: RoutingRequest): RouteResult {
    const method = request.method.toLowerCase();
    const query = request.queryParams ?? new URLSearchParams();

    // Path templates that match the path but do not define the method.
    // More than one is possible when the spec has conflicting templates.
    const pathMatches: { pathItem: PathItemObject; pattern: string }[] = [];

    // Try exact match first (O(1) lookup)
    const exactMatches = this.exactRoutes.get(request.path);
    if (exactMatches) {
      for (const entry of exactMatches) {
        if (matchesQueryRequirements(query, entry.requiredQuery)) {
          const compiled = entry.operations.get(method);
          if (compiled) {
            return {
              matched: true,
              pathPattern: entry.pattern,
              pathParams: {},
              operation: compiled.operation,
              pathItem: entry.pathItem,
              entry: entry.entry,
              response: compiled.response,
              consumedQueryParams: entry.requiredQuery
                ? Object.keys(entry.requiredQuery)
                : undefined,
            };
          }
          pathMatches.push({
            pathItem: entry.pathItem,
            pattern: entry.pattern,
          });
        }
      }
    }

    // Try templated paths that fit the request path
    const requestSegments = splitPath(request.path);
    for (
      const compiled of candidateRoutes(this.patternRoutes, requestSegments)
    ) {
      const params = matchPathSegments(requestSegments, compiled);
      if (params && matchesQueryRequirements(query, compiled.requiredQuery)) {
        const operation = compiled.operations.get(method);
        if (operation) {
          return {
            matched: true,
            pathPattern: compiled.pattern,
            pathParams: params,
            operation: operation.operation,
            pathItem: compiled.pathItem,
            entry: compiled.entry,
            response: operation.response,
            consumedQueryParams: compiled.requiredQuery
              ? Object.keys(compiled.requiredQuery)
              : undefined,
          };
        }
        // Path matches but method doesn't. Keep searching; another path
        // with the same pattern might have the method (e.g., /secrets/{secret_id}
        // DELETE vs /secrets/{secret_key} POST).
        pathMatches.push({
          pathItem: compiled.pathItem,
          pattern: compiled.pattern,
        });
      }
    }

    // No match. Produce routing diagnostic.
    if (pathMatches.length > 0) {
      const defined = new Set(
        pathMatches.flatMap((m) => getMethodsForPath(m.pathItem)),
      );
      const allowedMethods = HTTP_METHODS.filter((m) => defined.has(m));
      return {
        matched: false,
        reason: "method-not-allowed",
        allowedMethods,
        diagnostics: [
          createMethodNotAllowed(
            request,
            pathMatches.map((m) => m.pattern),
            allowedMethods,
          ),
        ],
      };
    }

    return {
      matched: false,
      reason: "path-not-found",
      diagnostics: [createPathNotFound(request, this.templates)],
    };
  }
}

// ── Utilities (exported for use by lifecycle.ts, etc.) ───────────────

/**
 * Get available HTTP methods for a path item.
 */
export function getMethodsForPath(pathItem: PathItemObject): HttpMethod[] {
  return HTTP_METHODS.filter((method) => pathItem[method] !== undefined);
}

// ── Private helpers ─────────────────────────────────────────────────

/**
 * Check if request query params satisfy route's required query params.
 */
function matchesQueryRequirements(
  requestQuery: URLSearchParams,
  requiredQuery?: Record<string, string>,
): boolean {
  if (!requiredQuery) return true;
  for (const [key, value] of Object.entries(requiredQuery)) {
    if (requestQuery.get(key) !== value) return false;
  }
  return true;
}

/**
 * The operations of a path item by method, each with the response it is
 * answered with. Computed once, when the router is built.
 */
function compileOperations(
  pathItem: PathItemObject,
): Map<string, CompiledOperation> {
  const operations = new Map<string, CompiledOperation>();
  for (const method of HTTP_METHODS) {
    const operation = pathItem[method];
    if (operation === undefined) continue;
    operations.set(method, {
      operation,
      response: selectResponse(operation.responses),
    });
  }
  return operations;
}

// ── Diagnostic creation ─────────────────────────────────────────────

function createPathNotFound(
  request: RoutingRequest,
  availablePaths: readonly string[],
): Diagnostic {
  const e2001 = getCode("E2001");

  const defaultSuggestion = availablePaths.length > 0
    ? `Available paths: ${availablePaths.slice(0, 5).join(", ")}${
      availablePaths.length > 5 ? "..." : ""
    }`
    : "No paths defined in the OpenAPI spec";

  const { confidence, reasoning, display } = enrichWithDoubleQuestion(
    request,
    0.7,
    [`No path definition matches "${request.path}"`],
  );

  // When double-? detected, use a targeted suggestion instead of generic paths list
  const suggestion = display
    ? "Use '&' to separate additional query parameters"
    : defaultSuggestion;

  return {
    code: "E2001",
    severity: e2001.severity,
    category: e2001.category,
    requestPath: request.path,
    specPointer: `${request.method.toUpperCase()} ${request.path}`,
    message: `Path not found: ${request.path}`,
    attribution: { confidence, reasoning },
    suggestion,
    ...(display ? { display } : {}),
  };
}

function createMethodNotAllowed(
  request: RoutingRequest,
  matchedPatterns: string[],
  allowedMethods: HttpMethod[],
): Diagnostic {
  const e2002 = getCode("E2002");
  // The first match is the most specific template; it names the endpoint.
  const matchedPattern = matchedPatterns[0] ?? request.path;

  const suggestion = `Available methods for ${
    matchedPatterns.map((p) => `"${p}"`).join(", ")
  }: ${allowedMethods.map((m) => m.toUpperCase()).join(", ")}`;

  const { confidence, reasoning, display } = enrichWithDoubleQuestion(
    request,
    0.7,
    [
      `Path "${matchedPattern}" matched, but method ${request.method.toUpperCase()} is not defined`,
    ],
  );

  return {
    code: "E2002",
    severity: e2002.severity,
    category: e2002.category,
    requestPath: request.path,
    specPointer: `${request.method.toUpperCase()} ${request.path}`,
    message:
      `Method ${request.method.toUpperCase()} not allowed for ${matchedPattern}`,
    attribution: { confidence, reasoning },
    suggestion,
    ...(display ? { display } : {}),
  };
}

// ── Double-? enrichment ─────────────────────────────────────────────

interface EnrichmentResult {
  confidence: number;
  reasoning: string[];
  display?: DiagnosticDisplay;
}

/**
 * Detect double-? URL construction bug and boost confidence if found.
 *
 * When a query param value contains '?', it likely means the SDK appended
 * '?params' to a URL already containing '?'.
 */
function enrichWithDoubleQuestion(
  request: RoutingRequest,
  defaultConfidence: number,
  baseReasoning: string[],
): EnrichmentResult {
  if (!request.queryParams) {
    return { confidence: defaultConfidence, reasoning: baseReasoning };
  }

  for (const [key, value] of request.queryParams) {
    const qIdx = value.indexOf("?");
    if (qIdx >= 0) {
      const text = `${key}=${value}`;
      const highlightStart = key.length + 1 + qIdx; // skip "key="
      return {
        confidence: 0.95,
        reasoning: [
          ...baseReasoning,
          "Query parameter value contains '?'. Likely URL construction bug",
          "SDK may be appending '?params' to a URL already containing '?'",
        ],
        display: {
          context: [{
            text,
            highlight: {
              start: highlightStart,
              end: highlightStart + 1,
              label: "'?' in value, likely double-? bug",
            },
          }],
          notes: [
            "SDK may be appending '?params' to a URL that already has '?'",
            "Use '&' to separate additional query parameters",
          ],
        },
      };
    }
  }

  return { confidence: defaultConfidence, reasoning: baseReasoning };
}
