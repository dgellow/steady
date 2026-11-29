/**
 * Tests for Path Matching Utilities
 *
 * Unit tests for path pattern compilation and matching including:
 * - Basic path matching
 * - Path parameter extraction
 * - Edge cases and safety checks
 */

import { assertEquals } from "@std/assert";
import {
  compilePathPattern,
  matchCompiledPath,
  matchPathPattern,
} from "./path-matcher.ts";

// =============================================================================
// compilePathPattern Tests
// =============================================================================

Deno.test("compilePathPattern: compiles literal path", () => {
  const compiled = compilePathPattern("/api/v1/users");

  assertEquals(compiled.pattern, "/api/v1/users");
  assertEquals(compiled.segmentCount, 3);
  assertEquals(compiled.segments, [
    { type: "literal", value: "api" },
    { type: "literal", value: "v1" },
    { type: "literal", value: "users" },
  ]);
});

Deno.test("compilePathPattern: compiles path with parameter", () => {
  const compiled = compilePathPattern("/users/{id}");

  assertEquals(compiled.pattern, "/users/{id}");
  assertEquals(compiled.segmentCount, 2);
  assertEquals(compiled.segments, [
    { type: "literal", value: "users" },
    { type: "param", name: "id" },
  ]);
});

Deno.test("compilePathPattern: compiles path with multiple parameters", () => {
  const compiled = compilePathPattern("/users/{userId}/posts/{postId}");

  assertEquals(compiled.segmentCount, 4);
  assertEquals(compiled.segments, [
    { type: "literal", value: "users" },
    { type: "param", name: "userId" },
    { type: "literal", value: "posts" },
    { type: "param", name: "postId" },
  ]);
});

Deno.test("compilePathPattern: handles empty path", () => {
  const compiled = compilePathPattern("/");

  assertEquals(compiled.pattern, "/");
  assertEquals(compiled.segmentCount, 0);
  assertEquals(compiled.segments, []);
});

// =============================================================================
// matchCompiledPath Tests
// =============================================================================

Deno.test("matchCompiledPath: matches exact path", () => {
  const compiled = compilePathPattern("/api/v1/users");
  const result = matchCompiledPath("/api/v1/users", compiled);

  assertEquals(result, {});
});

Deno.test("matchCompiledPath: extracts single parameter", () => {
  const compiled = compilePathPattern("/users/{id}");
  const result = matchCompiledPath("/users/123", compiled);

  assertEquals(result, { id: "123" });
});

Deno.test("matchCompiledPath: extracts multiple parameters", () => {
  const compiled = compilePathPattern("/users/{userId}/posts/{postId}");
  const result = matchCompiledPath("/users/42/posts/abc", compiled);

  assertEquals(result, { userId: "42", postId: "abc" });
});

Deno.test("matchCompiledPath: returns null for segment count mismatch", () => {
  const compiled = compilePathPattern("/users/{id}");

  assertEquals(matchCompiledPath("/users", compiled), null);
  assertEquals(matchCompiledPath("/users/123/extra", compiled), null);
});

Deno.test("matchCompiledPath: returns null for literal mismatch", () => {
  const compiled = compilePathPattern("/users/{id}");
  const result = matchCompiledPath("/posts/123", compiled);

  assertEquals(result, null);
});

Deno.test("matchCompiledPath: keeps the percent-encoding of parameter values", () => {
  const compiled = compilePathPattern("/items/{name}");
  const result = matchCompiledPath("/items/hello%20world", compiled);

  assertEquals(result, { name: "hello%20world" });
});

Deno.test("matchCompiledPath: an encoded slash stays in its segment", () => {
  const compiled = compilePathPattern("/files/{path}");
  const result = matchCompiledPath("/files/foo%2Fbar%2Fbaz", compiled);

  assertEquals(result, { path: "foo%2Fbar%2Fbaz" });
});

Deno.test("matchCompiledPath: a value that does not decode matches nothing", () => {
  const compiled = compilePathPattern("/files/{path}");
  assertEquals(matchCompiledPath("/files/%E0%A4%A", compiled), null);
});

Deno.test("matchCompiledPath: handles empty path matching empty pattern", () => {
  const compiled = compilePathPattern("/");
  const result = matchCompiledPath("/", compiled);

  assertEquals(result, {});
});

// =============================================================================
// matchPathPattern Tests (convenience function)
// =============================================================================

Deno.test("matchPathPattern: works as convenience wrapper", () => {
  const result = matchPathPattern("/users/123", "/users/{id}");
  assertEquals(result, { id: "123" });
});

Deno.test("matchPathPattern: returns null for non-matching paths", () => {
  const result = matchPathPattern("/posts/123", "/users/{id}");
  assertEquals(result, null);
});

// =============================================================================
// Edge Cases and Safety Tests
// =============================================================================

Deno.test("matchCompiledPath: handles undefined segments safely", () => {
  // This tests the explicit undefined check we added
  // In normal operation, this shouldn't happen due to length checks,
  // but the check provides defense in depth
  const compiled = compilePathPattern("/users/{id}");

  // Normal matching should work
  const result = matchCompiledPath("/users/123", compiled);
  assertEquals(result, { id: "123" });

  // Mismatched lengths should return null (not crash)
  assertEquals(matchCompiledPath("/users", compiled), null);
  assertEquals(matchCompiledPath("/users/123/extra/segments", compiled), null);
});

Deno.test("matchCompiledPath: handles trailing slashes consistently", () => {
  const compiled = compilePathPattern("/users/{id}");

  // With trailing slash in request
  const result = matchCompiledPath("/users/123/", compiled);
  // Note: the filter removes empty segments, so trailing slash is ignored
  assertEquals(result, { id: "123" });
});

Deno.test("matchCompiledPath: handles multiple consecutive slashes", () => {
  const compiled = compilePathPattern("/users/{id}");

  // Multiple slashes create empty segments which are filtered out
  const result = matchCompiledPath("//users//123", compiled);
  assertEquals(result, { id: "123" });
});

Deno.test("matchCompiledPath: handles parameter-only path", () => {
  const compiled = compilePathPattern("/{resource}/{id}");
  const result = matchCompiledPath("/users/123", compiled);

  assertEquals(result, { resource: "users", id: "123" });
});

Deno.test("matchCompiledPath: returns null for invalid percent encoding", () => {
  const compiled = compilePathPattern("/items/{name}");

  // Invalid percent encoding: %ZZ is not valid hex
  const result = matchCompiledPath("/items/%ZZinvalid", compiled);
  assertEquals(
    result,
    null,
    "Invalid percent encoding should return null, not throw",
  );

  // Incomplete percent encoding: %2 without second hex digit
  const result2 = matchCompiledPath("/items/%2", compiled);
  assertEquals(result2, null, "Incomplete percent encoding should return null");
});

// =============================================================================
// Embedded Parameter Tests (parameters within segments)
// =============================================================================

Deno.test("matchPathPattern: extracts embedded parameter with prefix", () => {
  // Pattern like /form-v{version} should match /form-v5 and extract version="5"
  const result = matchPathPattern(
    "/form-v5/users/abc",
    "/form-v{version}/users/{userId}",
  );

  assertEquals(result, { version: "5", userId: "abc" });
});

Deno.test("matchPathPattern: extracts embedded parameter with suffix", () => {
  // Pattern like /{version}-beta should match /2-beta and extract version="2"
  const result = matchPathPattern(
    "/api/2-beta/resource",
    "/api/{version}-beta/resource",
  );

  assertEquals(result, { version: "2" });
});

Deno.test("matchPathPattern: extracts embedded parameter with prefix and suffix", () => {
  // Pattern like /v{version}-rc should match /v3-rc and extract version="3"
  const result = matchPathPattern("/v3-rc/endpoint", "/v{version}-rc/endpoint");

  assertEquals(result, { version: "3" });
});

Deno.test("matchPathPattern: returns null when embedded prefix doesn't match", () => {
  const result = matchPathPattern(
    "/json-v5/users/abc",
    "/form-v{version}/users/{userId}",
  );

  assertEquals(result, null);
});

Deno.test("matchPathPattern: returns null when embedded suffix doesn't match", () => {
  const result = matchPathPattern(
    "/api/2-alpha/resource",
    "/api/{version}-beta/resource",
  );

  assertEquals(result, null);
});

Deno.test("matchPathPattern: handles longer embedded parameter values", () => {
  const result = matchPathPattern(
    "/form-v123/users/user-456",
    "/form-v{version}/users/{userId}",
  );

  assertEquals(result, { version: "123", userId: "user-456" });
});

// =============================================================================
// File Extension Path Tests
// =============================================================================

Deno.test("compilePathPattern: compiles literal path with file extension", () => {
  const compiled = compilePathPattern("/openapi.json");

  assertEquals(compiled.pattern, "/openapi.json");
  assertEquals(compiled.segmentCount, 1);
  assertEquals(compiled.segments, [
    { type: "literal", value: "openapi.json" },
  ]);
});

Deno.test("compilePathPattern: compiles parameterized path with file extension suffix", () => {
  const compiled = compilePathPattern("/{filename}.json");

  assertEquals(compiled.pattern, "/{filename}.json");
  assertEquals(compiled.segmentCount, 1);
  assertEquals(compiled.segments, [
    { type: "mixed", prefix: "", paramName: "filename", suffix: ".json" },
  ]);
});

Deno.test("matchPathPattern: matches literal path with file extension", () => {
  const result = matchPathPattern("/openapi.json", "/openapi.json");
  assertEquals(result, {});
});

Deno.test("matchPathPattern: extracts parameter from path with file extension suffix", () => {
  const result = matchPathPattern("/myfile.json", "/{filename}.json");
  assertEquals(result, { filename: "myfile" });
});

Deno.test("matchPathPattern: extracts parameter from multi-segment path with file extension", () => {
  const result = matchPathPattern("/files/report.json", "/files/{name}.json");
  assertEquals(result, { name: "report" });
});

Deno.test("matchPathPattern: handles multiple dots in file extension", () => {
  const result = matchPathPattern("/app.min.js", "/{name}.min.js");
  assertEquals(result, { name: "app" });
});

Deno.test("matchPathPattern: extracts full filename with extension as parameter", () => {
  // When the entire segment is a parameter, dots are preserved
  const result = matchPathPattern("/files/report.json", "/files/{path}");
  assertEquals(result, { path: "report.json" });
});

Deno.test("matchPathPattern: handles dots in literal path segments", () => {
  const result = matchPathPattern("/api.v1/users", "/api.v1/users");
  assertEquals(result, {});
});

Deno.test("matchPathPattern: extracts parameter from segment with dot in prefix", () => {
  const result = matchPathPattern("/api.v2/users", "/api.v{version}/users");
  assertEquals(result, { version: "2" });
});

Deno.test("matchPathPattern: returns null for file extension mismatch", () => {
  const result = matchPathPattern("/myfile.xml", "/{filename}.json");
  assertEquals(result, null);
});

Deno.test("matchPathPattern: returns null for empty parameter before extension", () => {
  // /.json should not match /{filename}.json (empty filename)
  const result = matchPathPattern("/.json", "/{filename}.json");
  assertEquals(result, null);
});

Deno.test("matchPathPattern: an encoded dot stays encoded in the value", () => {
  // %2E is an encoded dot. Decoding is the style's job: in label style a
  // dot is a delimiter and %2E is not.
  const result = matchPathPattern("/files/test%2Ejson", "/files/{name}");
  assertEquals(result, { name: "test%2Ejson" });
});
