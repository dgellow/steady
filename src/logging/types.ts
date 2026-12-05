/**
 * Logging Types - Core data model for the Steady logging system
 *
 * Everything flows through one unified structure that captures complete context
 * for any validation issue or diagnostic.
 */

import type { Diagnostic, IssueCategory } from "../diagnostic.ts";
import type { StartupTiming } from "../timing.ts";

export type { IssueCategory } from "../diagnostic.ts";
export type { StartupTiming } from "../timing.ts";

/**
 * Base log event
 */
export interface LogEvent {
  id: string;
  timestamp: Date;
  type: "request" | "startup" | "shutdown" | "warning" | "error";
}

/**
 * A logged HTTP request with full context
 */
export interface RequestEvent extends LogEvent {
  type: "request";

  request: {
    method: string;
    path: string;
    pathPattern: string; // /users/{id}
    query: string;
    headers: Headers;
    body?: unknown;
  };

  response: {
    status: number;
    statusText: string;
    timing: number;
    headers: Headers;
    body?: unknown;
    bodySize?: number;
    responseWarning?: string;
  };

  diagnostics: Diagnostic[];
}

/**
 * Server startup event
 */
export interface StartupEvent extends LogEvent {
  type: "startup";

  spec: {
    title: string;
    version: string;
    endpointCount: number;
  };

  server: {
    url: string;
    rejectOnSdkError: boolean;
  };

  /** Path to spec file, used in "run `steady validate <spec>`" hints. */
  specPath?: string;

  diagnostics: Diagnostic[];

  timing?: StartupTiming;
}

/**
 * Top issue from a session
 */
export interface TopIssue {
  code: string;
  /** The path template of the endpoint; the path when none matched. */
  path: string;
  /** Where in the request (`body.email`, `query.limit`). */
  location: string;
  method: string;
  message: string;
  count: number;
  category: IssueCategory;
  attribution: { confidence: number; reasoning: string[] };
}

/**
 * Server shutdown event with session summary
 */
/**
 * With --auto-reload, the servers that ran before the one shutting down:
 * one per version of the spec. Their requests were checked against an
 * earlier version of the spec; the summary and the exit code do not
 * count them.
 */
export interface EarlierServers {
  /** How often the spec was reloaded before this server started. */
  reloads: number;
  /** The requests the earlier servers answered. */
  requests: number;
}

export interface ShutdownEvent extends LogEvent {
  type: "shutdown";

  session: {
    duration: number;
    requestCount: number;
    /** Requests with an SDK issue, rejected or served, or not routed. */
    failedCount: number;
    validityRate: number;
    /** The exit code of the session (`src/exit-code.ts`). */
    exitCode: number;
    categoryBreakdown: Partial<Record<IssueCategory, number>>;
    /** Absent unless the spec was reloaded (--auto-reload). */
    earlier?: EarlierServers;
  };

  topIssues: TopIssue[];
  coverage?: { tested: number; total: number; untestedEndpoints: string[] };
  generationWarnings?: string[];
}

/**
 * Log level controlling output verbosity
 */
export type LogLevel = "summary" | "details" | "full";

/**
 * Logger configuration options
 */
export interface LoggerOptions {
  level: LogLevel;
  color: boolean;
  logBodies: boolean;
}
