import { assertEquals } from "@std/assert";
import { DiagnosticCollector } from "./collector.ts";
import type { Diagnostic } from "../diagnostic.ts";
import type { ECode } from "../codes/registry.ts";

Deno.test("getCoverage returns untested endpoints", () => {
  const collector = new DiagnosticCollector();
  collector.setAllEndpoints([
    "GET /users",
    "POST /users",
    "GET /users/{id}",
    "DELETE /users/{id}",
    "GET /health",
  ]);

  // Only test 2 of 5 endpoints
  collector.trackEndpoint("GET", "/users");
  collector.trackEndpoint("GET", "/health");

  const coverage = collector.getCoverage();
  assertEquals(coverage.tested, 2);
  assertEquals(coverage.total, 5);
  assertEquals(coverage.untestedEndpoints, [
    "POST /users",
    "GET /users/{id}",
    "DELETE /users/{id}",
  ]);
});

Deno.test("getCoverage with no requests returns all endpoints as untested", () => {
  const collector = new DiagnosticCollector();
  collector.setAllEndpoints(["GET /a", "POST /b"]);

  const coverage = collector.getCoverage();
  assertEquals(coverage.tested, 0);
  assertEquals(coverage.total, 2);
  assertEquals(coverage.untestedEndpoints, ["GET /a", "POST /b"]);
});

Deno.test("getCoverage with all endpoints tested returns empty untested", () => {
  const collector = new DiagnosticCollector();
  collector.setAllEndpoints(["GET /a", "POST /b"]);
  collector.trackEndpoint("GET", "/a");
  collector.trackEndpoint("POST", "/b");

  const coverage = collector.getCoverage();
  assertEquals(coverage.tested, 2);
  assertEquals(coverage.total, 2);
  assertEquals(coverage.untestedEndpoints, []);
});

// ── Generation warnings ──────────────────────────────────────────────

Deno.test("trackGenerationWarning accumulates warnings", () => {
  const collector = new DiagnosticCollector();
  collector.trackGenerationWarning("POST", "/users");
  assertEquals(collector.getGenerationWarnings(), ["POST /users"]);
});

Deno.test("trackGenerationWarning - multiple warnings accumulate", () => {
  const collector = new DiagnosticCollector();
  collector.trackGenerationWarning("POST", "/users");
  collector.trackGenerationWarning("GET", "/items");
  collector.trackGenerationWarning("PUT", "/orders/{id}");
  assertEquals(collector.getGenerationWarnings(), [
    "POST /users",
    "GET /items",
    "PUT /orders/{id}",
  ]);
});

Deno.test("resetRuntime clears all runtime state", () => {
  const collector = new DiagnosticCollector();
  collector.setAllEndpoints(["GET /users", "POST /users"]);

  // Populate all runtime fields
  collector.addRuntimeDiagnostics(
    [{
      code: "E3001",
      severity: "error",
      category: "sdk-issue",
      requestPath: "",
      specPointer: "",
      message: "test",
      attribution: { confidence: 1.0, reasoning: ["test"] },
    }],
    "GET",
    "/users",
    false,
  );
  collector.trackEndpoint("GET", "/users");
  collector.trackGenerationWarning("POST", "/users");

  // Verify populated
  assertEquals(collector.getRuntimeDiagnostics().length, 1);
  assertEquals(collector.getCoverage().tested, 1);
  assertEquals(collector.getGenerationWarnings().length, 1);
  assertEquals(collector.getStats().requestCount, 1);

  collector.resetRuntime();

  // Verify all cleared
  assertEquals(collector.getRuntimeDiagnostics(), []);
  assertEquals(collector.getCoverage().tested, 0);
  assertEquals(collector.getGenerationWarnings(), []);
  assertEquals(collector.getStats().requestCount, 0);
  // allEndpoints should NOT be cleared (it's startup data)
  assertEquals(collector.getCoverage().total, 2);
});

Deno.test("getTopIssues groups by endpoint, code and request location", () => {
  // docs/diagnostics-spec.md 7.2: the same issue in different requests is
  // one group; the same code at another location or endpoint is another.
  const diagnostic = (code: ECode, requestPath: string): Diagnostic => ({
    code,
    severity: "error",
    category: "sdk-issue",
    requestPath,
    specPointer: "",
    message: `${code} at ${requestPath}`,
    attribution: { confidence: 1, reasoning: [] },
  });
  const collector = new DiagnosticCollector();
  const add = (method: string, path: string, d: Diagnostic) =>
    collector.addRuntimeDiagnostics([d], method, path, false);
  add("GET", "/users/{id}", diagnostic("E3003", "query.limit"));
  add("GET", "/users/{id}", diagnostic("E3003", "query.limit"));
  add("GET", "/users/{id}", diagnostic("E3003", "query.limit"));
  add("GET", "/users/{id}", diagnostic("E3003", "query.offset"));
  add("POST", "/users", diagnostic("E3003", "query.limit"));
  add("POST", "/users", diagnostic("E3008", "body.name"));
  add("POST", "/users", diagnostic("E3008", "body.name"));

  assertEquals(
    collector.getTopIssues().map((issue) => [
      issue.method,
      issue.path,
      issue.code,
      issue.location,
      issue.count,
    ]),
    [
      ["GET", "/users/{id}", "E3003", "query.limit", 3],
      ["POST", "/users", "E3008", "body.name", 2],
      ["GET", "/users/{id}", "E3003", "query.offset", 1],
      ["POST", "/users", "E3003", "query.limit", 1],
    ],
  );
});
