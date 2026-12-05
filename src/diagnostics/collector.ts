/**
 * DiagnosticCollector - Collects diagnostics across a session
 *
 * Aggregates both static (startup) and runtime (per-request) diagnostics
 * to provide session-level insights.
 */

import type { Diagnostic, IssueCategory } from "../diagnostic.ts";

/** A runtime diagnostic with request context. */
interface RuntimeEntry {
  diagnostic: Diagnostic;
  method: string;
  path: string;
}

/**
 * Session statistics
 */
/** Diagnostics of one code at one request location of one endpoint. */
export interface TopIssueGroup {
  code: string;
  /** Where in the request, as diagnostics name it (`body.email`, `query.limit`). */
  location: string;
  count: number;
  /** The first of the group. */
  example: Diagnostic;
  method: string;
  /** The path template of the endpoint; the path itself when none matched. */
  path: string;
}

export interface SessionStats {
  /** Total requests handled */
  requestCount: number;
  /** Successful requests (no validation errors) */
  successCount: number;
  /** Failed requests (validation errors) */
  failedCount: number;
  /** Start time of session */
  startTime: Date;
  /** Duration in milliseconds (set on getStats) */
  durationMs?: number;
}

/**
 * Collects diagnostics across a session
 */
export class DiagnosticCollector {
  private staticDiagnostics: Diagnostic[] = [];
  private runtimeEntries: RuntimeEntry[] = [];
  private testedEndpoints = new Set<string>();
  private allEndpoints: string[] = [];
  private generationWarnings = new Set<string>();
  private stats: SessionStats;

  constructor() {
    this.stats = {
      requestCount: 0,
      successCount: 0,
      failedCount: 0,
      startTime: new Date(),
    };
  }

  /**
   * Set static diagnostics (called at startup)
   */
  setStaticDiagnostics(diagnostics: Diagnostic[]): void {
    this.staticDiagnostics = diagnostics;
  }

  /**
   * Get static diagnostics
   */
  getStaticDiagnostics(): Diagnostic[] {
    return this.staticDiagnostics;
  }

  /**
   * Add runtime diagnostics (called per request)
   */
  addRuntimeDiagnostics(
    diagnostics: Diagnostic[],
    method: string,
    path: string,
    success: boolean,
  ): void {
    for (const diagnostic of diagnostics) {
      this.runtimeEntries.push({ diagnostic, method, path });
    }
    this.stats.requestCount++;
    if (success) {
      this.stats.successCount++;
    } else {
      this.stats.failedCount++;
    }
  }

  /**
   * Get all runtime diagnostics
   */
  getRuntimeDiagnostics(): Diagnostic[] {
    return this.runtimeEntries.map((e) => e.diagnostic);
  }

  /**
   * Get current stats
   */
  getStats(): SessionStats {
    return {
      ...this.stats,
      durationMs: Date.now() - this.stats.startTime.getTime(),
    };
  }

  /**
   * The issues seen most often: diagnostics of the same code at the same
   * request location of the same endpoint (method and path template) are
   * one issue (docs/diagnostics-spec.md, section 7.2). Most frequent
   * first; in the order first seen when as frequent.
   */
  getTopIssues(limit = 10): TopIssueGroup[] {
    const groups = new Map<string, TopIssueGroup>();
    for (const { diagnostic, method, path } of this.runtimeEntries) {
      const key = JSON.stringify([
        method,
        path,
        diagnostic.code,
        diagnostic.requestPath,
      ]);
      const group = groups.get(key);
      if (group) {
        group.count++;
        continue;
      }
      groups.set(key, {
        code: diagnostic.code,
        location: diagnostic.requestPath,
        count: 1,
        example: diagnostic,
        method,
        path,
      });
    }
    // Array.prototype.sort is stable: as frequent stays as first seen.
    return [...groups.values()].sort((a, b) => b.count - a.count).slice(
      0,
      limit,
    );
  }

  /**
   * Track a tested endpoint
   */
  trackEndpoint(method: string, pathPattern: string): void {
    this.testedEndpoints.add(`${method.toUpperCase()} ${pathPattern}`);
  }

  /**
   * Set the full list of endpoints from the spec (called at startup).
   */
  setAllEndpoints(endpoints: string[]): void {
    this.allEndpoints = endpoints;
  }

  /**
   * Get endpoint coverage including untested endpoint list.
   */
  getCoverage(): {
    tested: number;
    total: number;
    untestedEndpoints: string[];
  } {
    const untested = this.allEndpoints.filter(
      (e) => !this.testedEndpoints.has(e),
    );
    return {
      tested: this.testedEndpoints.size,
      total: this.allEndpoints.length,
      untestedEndpoints: untested,
    };
  }

  /**
   * Track an endpoint where the response generator produced a minimal response.
   */
  trackGenerationWarning(method: string, pathPattern: string): void {
    this.generationWarnings.add(`${method.toUpperCase()} ${pathPattern}`);
  }

  /**
   * Get list of endpoints with generation warnings.
   */
  getGenerationWarnings(): string[] {
    return [...this.generationWarnings];
  }

  /**
   * Get category breakdown of runtime diagnostics.
   * Returns counts per IssueCategory, only including non-zero categories.
   */
  getCategoryBreakdown(): Partial<Record<IssueCategory, number>> {
    const counts: Partial<Record<IssueCategory, number>> = {};
    for (const entry of this.runtimeEntries) {
      const cat = entry.diagnostic.category;
      counts[cat] = (counts[cat] ?? 0) + 1;
    }
    return counts;
  }

  /**
   * Reset runtime diagnostics (useful for testing)
   */
  resetRuntime(): void {
    this.runtimeEntries = [];
    this.testedEndpoints.clear();
    this.generationWarnings = new Set<string>();
    this.stats = {
      requestCount: 0,
      successCount: 0,
      failedCount: 0,
      startTime: new Date(),
    };
  }

  /**
   * Get count of static errors
   */
  getStaticErrorCount(): number {
    return this.staticDiagnostics.filter((d) => d.severity === "error").length;
  }

  /**
   * Get count of static warnings
   */
  getStaticWarningCount(): number {
    return this.staticDiagnostics.filter((d) => d.severity === "warning")
      .length;
  }

  /**
   * Check if there are any static errors
   */
  hasStaticErrors(): boolean {
    return this.getStaticErrorCount() > 0;
  }
}
