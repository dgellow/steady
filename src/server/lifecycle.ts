import type { ServerConfig } from "../types.ts";
import type { Logger } from "../logging/logger.ts";
import type {
  EarlierServers,
  RequestEvent,
  ShutdownEvent,
  StartupEvent,
} from "../logging/types.ts";
import type { Diagnostic } from "../diagnostic.ts";
import type { DiagnosticCollector } from "../diagnostics/collector.ts";
import type { SessionStore } from "../session/store.ts";
import type { PipelineTimer } from "../timing.ts";
import {
  type HttpMethod,
  type PathItemObject,
  readPaths,
} from "@steady/openapi";
import { sessionExitCode } from "../exit-code.ts";

/**
 * Log startup event
 */
export function logStartup(
  spec: {
    info: { title: string; version: string };
    paths: Record<string, PathItemObject>;
  },
  config: ServerConfig,
  logger: Logger,
  collector: DiagnosticCollector,
  sessionStore: SessionStore,
  getMethodsForPath: (pathItem: PathItemObject) => HttpMethod[],
  timer?: PipelineTimer,
): void {
  const startupDiags = config.startupDiagnostics ?? [];

  // Build full endpoint list and pass to collector
  const allEndpoints: string[] = [];
  for (const { template, item } of readPaths(spec).entries) {
    for (const method of getMethodsForPath(item)) {
      allEndpoints.push(`${method.toUpperCase()} ${template}`);
    }
  }
  collector.setAllEndpoints(allEndpoints);
  sessionStore.setAllEndpoints(allEndpoints);
  const endpointCount = allEndpoints.length;

  const timing = timer?.getResult();

  const event: StartupEvent = {
    id: crypto.randomUUID(),
    timestamp: new Date(),
    type: "startup",
    spec: {
      title: spec.info.title,
      version: spec.info.version,
      endpointCount,
    },
    server: {
      url: `http://${config.host}:${config.port}`,
      rejectOnSdkError: config.rejectOnSdkError ?? true,
    },
    specPath: config.specPath,
    diagnostics: startupDiags,
    ...(timing ? { timing } : {}),
  };

  logger.startup(event);
}

/**
 * Log shutdown event with session summary
 */
export function logShutdown(
  logger: Logger,
  collector: DiagnosticCollector,
  startTime: Date,
  requestCount: number,
  exitCode: number,
  earlier?: EarlierServers,
): void {
  const duration = Date.now() - startTime.getTime();

  const topIssues = collector.getTopIssues().map((issue) => ({
    code: issue.code,
    path: issue.path,
    location: issue.location,
    method: issue.method.toUpperCase(),
    message: issue.example.message,
    count: issue.count,
    category: issue.example.category,
    attribution: issue.example.attribution,
  }));

  const stats = collector.getStats();
  const validityRate = stats.requestCount > 0
    ? stats.successCount / stats.requestCount
    : 1;

  const event: ShutdownEvent = {
    id: crypto.randomUUID(),
    timestamp: new Date(),
    type: "shutdown",
    session: {
      duration,
      requestCount,
      failedCount: stats.failedCount,
      validityRate,
      exitCode,
      categoryBreakdown: collector.getCategoryBreakdown(),
      ...(earlier === undefined ? {} : { earlier }),
    },
    topIssues,
    coverage: collector.getCoverage(),
    generationWarnings: collector.getGenerationWarnings(),
  };

  logger.shutdown(event);
}

/**
 * The exit code of the session (`src/exit-code.ts`): from the diagnostics
 * of the requests and of startup, and the internal errors. A response the
 * spec defines with status 400 or more does not count.
 */
export function computeExitCode(
  internalErrors: number,
  config: ServerConfig,
  collector: DiagnosticCollector,
): number {
  return sessionExitCode({
    internalErrors,
    startup: collector.getStaticDiagnostics(),
    requests: collector.getRuntimeDiagnostics(),
  }, config);
}

/**
 * Build and log a RequestEvent
 */
export function logRequestEvent(
  config: ServerConfig,
  logger: Logger,
  args: {
    req: Request;
    path: string;
    pathPattern: string;
    method: string;
    status: number;
    statusText: string;
    timing: number;
    diagnostics: Diagnostic[];
    requestBody?: unknown;
    responseHeaders?: Headers;
    responseBody?: unknown;
    responseWarning?: string;
  },
): void {
  if (config.quiet) return;
  const url = new URL(args.req.url);

  const event: RequestEvent = {
    id: crypto.randomUUID(),
    timestamp: new Date(),
    type: "request",
    request: {
      method: args.method.toUpperCase(),
      path: args.path,
      pathPattern: args.pathPattern,
      query: url.search,
      headers: args.req.headers,
      body: args.requestBody,
    },
    response: {
      status: args.status,
      statusText: args.statusText,
      timing: args.timing,
      headers: args.responseHeaders ?? new Headers(),
      body: args.responseBody,
      bodySize: args.responseBody !== undefined
        ? new TextEncoder().encode(JSON.stringify(args.responseBody)).length
        : undefined,
      responseWarning: args.responseWarning,
    },
    diagnostics: args.diagnostics,
  };

  logger.request(event);
}
