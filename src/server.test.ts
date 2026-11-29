/**
 * Tests for MockServer
 *
 * Covers:
 * - Route matching (exact and parameterized paths)
 * - Response generation from examples
 * - X-Steady diagnostic headers
 * - Validation error responses
 * - Special endpoints (health, spec)
 */

import { assertEquals, assertExists, assertNotEquals } from "@std/assert";
import { MockServer } from "./server/mod.ts";
import { parseSpecFromFile } from "../packages/openapi/mod.ts";

const TEST_SPEC_PATH = "./tests/specs/test-api.yaml";

/** Helper to create a server and ensure cleanup */
async function withServer(
  opts: { rejectOnSdkError?: boolean },
  fn: (server: MockServer, baseUrl: string) => Promise<void>,
): Promise<void> {
  const { spec } = await parseSpecFromFile(TEST_SPEC_PATH);
  const server = new MockServer(spec, {
    port: 0,
    host: "localhost",
    rejectOnSdkError: opts.rejectOnSdkError,
    logLevel: "summary",
  });

  const port = await server.start();
  try {
    await fn(server, `http://localhost:${port}`);
  } finally {
    await server.stop();
  }
}

// =============================================================================
// X-Steady Diagnostic Headers
// =============================================================================

Deno.test({
  name: "Server: X-Steady-Request-Valid is true for valid request",
}, async () => {
  await withServer({}, async (_server, baseUrl) => {
    const response = await fetch(`${baseUrl}/users`);
    assertEquals(response.status, 200);
    assertEquals(response.headers.get("X-Steady-Request-Valid"), "true");
    assertEquals(response.headers.get("X-Steady-Error-Count"), "0");
    await response.body?.cancel();
  });
});

Deno.test({
  name:
    "Server: X-Steady-Request-Valid is false when body has missing required field",
}, async () => {
  await withServer({}, async (_server, baseUrl) => {
    const response = await fetch(`${baseUrl}/users`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Alice" }),
    });
    // Default rejects invalid requests with 400
    assertEquals(response.status, 400);
    assertEquals(response.headers.get("X-Steady-Request-Valid"), "false");

    const errorCount = parseInt(
      response.headers.get("X-Steady-Error-Count") ?? "0",
    );
    assertEquals(errorCount > 0, true);

    assertExists(response.headers.get("X-Steady-Error-1-Code"));
    assertExists(response.headers.get("X-Steady-Error-1-Path"));
    assertExists(response.headers.get("X-Steady-Error-1-Message"));
    await response.body?.cancel();
  });
});

Deno.test({
  name: "Server: X-Steady headers present on 404",
}, async () => {
  await withServer({}, async (_server, baseUrl) => {
    const response = await fetch(`${baseUrl}/nonexistent`);
    assertEquals(response.status, 404);
    assertExists(response.headers.get("X-Steady-Request-Valid"));
    assertExists(response.headers.get("X-Steady-Error-Count"));
    await response.body?.cancel();
  });
});

// =============================================================================
// Sessions
// =============================================================================

Deno.test({
  name: "Server: session accumulates diagnostics across requests",
}, async () => {
  await withServer({}, async (_server, baseUrl) => {
    const sessionId = crypto.randomUUID();

    // Request 1: valid
    await fetch(`${baseUrl}/users`, {
      headers: { "X-Steady-Session": sessionId },
    }).then((r) => r.body?.cancel());

    // Request 2: missing required field
    await fetch(`${baseUrl}/users`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Steady-Session": sessionId,
      },
      body: JSON.stringify({ name: "Alice" }),
    }).then((r) => r.body?.cancel());

    // Query session
    const report = await fetch(
      `${baseUrl}/_x-steady/sessions/${sessionId}`,
    ).then((r) => r.json());

    assertEquals(report.session_id, sessionId);
    assertEquals(report.requests, 2);
    assertEquals(report.sdk_issues.length > 0, true);
    assertEquals(report.sdk_issues[0].method, "POST");
  });
});

Deno.test({
  name: "Server: session returns 404 for unknown session",
}, async () => {
  await withServer({}, async (_server, baseUrl) => {
    const response = await fetch(
      `${baseUrl}/_x-steady/sessions/nonexistent`,
    );
    assertEquals(response.status, 404);
    await response.body?.cancel();
  });
});

Deno.test({
  name: "Server: session tracks 404 diagnostics",
}, async () => {
  await withServer({}, async (_server, baseUrl) => {
    const sessionId = crypto.randomUUID();

    // Request to nonexistent path
    await fetch(`${baseUrl}/does-not-exist`, {
      headers: { "X-Steady-Session": sessionId },
    }).then((r) => r.body?.cancel());

    const report = await fetch(
      `${baseUrl}/_x-steady/sessions/${sessionId}`,
    ).then((r) => r.json());

    assertEquals(report.requests, 1);
    assertEquals(report.sdk_issues.length > 0, true);
    assertEquals(report.sdk_issues[0].code, "E2001");
  });
});

// =============================================================================
// Route Matching
// =============================================================================

Deno.test(
  "Server: matches exact paths",
  async () => {
    await withServer({}, async (_server, baseUrl) => {
      const response = await fetch(`${baseUrl}/users`);
      assertEquals(response.status, 200);

      const data = await response.json();
      assertExists(data);
      assertEquals(Array.isArray(data), true);
    });
  },
);

Deno.test(
  "Server: matches parameterized paths",
  async () => {
    await withServer({}, async (_server, baseUrl) => {
      const response = await fetch(`${baseUrl}/users/123`);
      assertEquals(response.status, 200);

      const data = await response.json();
      assertEquals(data.id, 1); // From example
    });
  },
);

Deno.test(
  "Server: returns 404 for unknown paths",
  async () => {
    await withServer({}, async (_server, baseUrl) => {
      const response = await fetch(`${baseUrl}/unknown/path`);
      assertEquals(response.status, 404);

      const data = await response.json();
      assertExists(data.error);
    });
  },
);

Deno.test({
  name: "Server: returns 405 for wrong HTTP method",
}, async () => {
  await withServer({}, async (_server, baseUrl) => {
    const response = await fetch(`${baseUrl}/users/123`, { method: "DELETE" });
    assertEquals(response.status, 405);
    // RFC 9110 section 15.5.6: a 405 response MUST carry an Allow header.
    assertEquals(response.headers.get("Allow"), "GET");
    const data = await response.json();
    assertEquals(data.error, "Method DELETE not allowed for /users/{id}");
  });
});

Deno.test({
  name: "Server: a method OpenAPI cannot describe is diagnosed like any other",
}, async () => {
  await withServer({}, async (_server, baseUrl) => {
    // The SDK sent a method the spec does not define for this path. That is
    // E2002 with the usual diagnostic headers and a 4xx, never a 5xx: SDKs
    // retry on 5xx and read it as a server fault.
    const sessionId = crypto.randomUUID();
    const response = await fetch(`${baseUrl}/users`, {
      method: "PROPFIND",
      headers: { "X-Steady-Session": sessionId },
    });
    assertEquals(response.status, 405);
    assertEquals(response.headers.get("Allow"), "GET, POST");
    assertEquals(response.headers.get("X-Steady-Request-Valid"), "false");
    assertEquals(response.headers.get("X-Steady-Error-1-Code"), "E2002");
    const data = await response.json();
    assertEquals(data.error, "Method PROPFIND not allowed for /users");

    const report = await fetch(
      `${baseUrl}/_x-steady/sessions/${sessionId}`,
    ).then((r) => r.json());
    assertEquals(report.sdk_issues[0].code, "E2002");

    // On a path the spec does not have, the path is the problem.
    const unknownPath = await fetch(`${baseUrl}/nope`, { method: "PROPFIND" });
    assertEquals(unknownPath.status, 404);
    assertEquals(unknownPath.headers.get("X-Steady-Error-1-Code"), "E2001");
    await unknownPath.body?.cancel();

    // A method named like another Path Item field is still not an operation.
    const fieldName = await fetch(`${baseUrl}/users`, { method: "PARAMETERS" });
    assertEquals(fieldName.status, 405);
    await fieldName.body?.cancel();
  });
});

Deno.test({
  name: "Server: 404 for an unknown path has no Allow header",
}, async () => {
  await withServer({}, async (_server, baseUrl) => {
    const response = await fetch(`${baseUrl}/unknown/path`);
    assertEquals(response.status, 404);
    assertEquals(response.headers.get("Allow"), null);
    await response.body?.cancel();
  });
});

// =============================================================================
// Response Generation
// =============================================================================

Deno.test(
  "Server: returns example from spec",
  async () => {
    await withServer({}, async (_server, baseUrl) => {
      const response = await fetch(`${baseUrl}/health`);
      assertEquals(response.status, 200);

      const data = await response.json();
      assertEquals(data.status, "ok");
    });
  },
);

Deno.test({
  name: "Server: includes X-Steady-Matched-Path header",
}, async () => {
  await withServer({}, async (_server, baseUrl) => {
    const response = await fetch(`${baseUrl}/users/456`);
    assertEquals(response.status, 200);

    const matchedPath = response.headers.get("X-Steady-Matched-Path");
    assertEquals(matchedPath, "/users/{id}");
    await response.body?.cancel();
  });
});

Deno.test({
  name:
    "Server: returns empty JSON object when Accept: application/json but no content defined",
}, async () => {
  await withServer({}, async (_server, baseUrl) => {
    const response = await fetch(`${baseUrl}/void-response`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Accept": "application/json",
      },
      body: JSON.stringify({ data: "test" }),
    });
    assertEquals(response.status, 200);

    // When client accepts JSON but spec has no content, return empty object
    const contentType = response.headers.get("Content-Type");
    assertEquals(contentType, "application/json");

    const body = await response.json();
    assertEquals(body, {});
  });
});

Deno.test({
  name:
    "Server: no Content-Type when client doesn't accept JSON and no content defined",
}, async () => {
  await withServer({}, async (_server, baseUrl) => {
    const response = await fetch(`${baseUrl}/void-response`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Accept": "text/plain", // Explicitly doesn't accept JSON
      },
      body: JSON.stringify({ data: "test" }),
    });
    assertEquals(response.status, 200);

    // When client doesn't accept JSON and no content defined, no Content-Type
    const contentType = response.headers.get("Content-Type");
    assertEquals(contentType, null);

    const body = await response.text();
    assertEquals(body, "");
  });
});

Deno.test({
  name: "Server: readOnly properties should not be required in request body",
}, async () => {
  await withServer({}, async (_server, baseUrl) => {
    // Send request with only 'name' - 'id' is readOnly so shouldn't be required
    const response = await fetch(`${baseUrl}/read-only-props`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        "Accept": "application/json",
      },
      body: JSON.stringify({ name: "test" }),
    });

    // Should succeed - readOnly 'id' property should not be required in request
    assertEquals(response.status, 200);
    await response.body?.cancel();
  });
});

// =============================================================================
// X-Steady-Reject-On-Error
// =============================================================================

Deno.test({
  name:
    "Server: rejectOnSdkError=false returns mock response for validation failures",
}, async () => {
  await withServer({ rejectOnSdkError: false }, async (_server, baseUrl) => {
    // Missing required 'email' field, permissive mode returns mock
    const response = await fetch(`${baseUrl}/users`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Alice" }),
    });
    assertEquals(response.status, 201);
    assertEquals(response.headers.get("X-Steady-Request-Valid"), "false");
    await response.body?.cancel();
  });
});

Deno.test({
  name: "Server: default rejects invalid requests with 400 and steady.errors",
}, async () => {
  await withServer({}, async (_server, baseUrl) => {
    const response = await fetch(`${baseUrl}/users`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Alice" }),
    });
    assertEquals(response.status, 400);

    const data = await response.json();
    assertEquals(data.error, "Validation failed");
    assertExists(data.steady);
    assertEquals(data.steady.valid, false);
    assertExists(data.steady.errors);
    assertEquals(Array.isArray(data.steady.errors), true);
    assertEquals(data.steady.errors.length > 0, true);
    assertExists(data.steady.errors[0].code);
  });
});

Deno.test({
  name:
    "Server: X-Steady-Reject-On-Error: false header overrides default to allow",
}, async () => {
  await withServer({}, async (_server, baseUrl) => {
    const response = await fetch(`${baseUrl}/users`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Steady-Reject-On-Error": "false",
      },
      body: JSON.stringify({ name: "Alice" }),
    });
    // Header disables rejection, so mock response returned despite default
    assertEquals(response.status, 201);
    assertEquals(response.headers.get("X-Steady-Request-Valid"), "false");
    await response.body?.cancel();
  });
});

Deno.test({
  name:
    "Server: X-Steady-Reject-On-Error: false overrides default reject behavior",
}, async () => {
  await withServer(
    {},
    async (_server, baseUrl) => {
      const response = await fetch(`${baseUrl}/users`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Steady-Reject-On-Error": "false",
        },
        body: JSON.stringify({ name: "Alice" }),
      });
      // Header disables rejection, so mock response returned
      assertEquals(response.status, 201);
      assertEquals(response.headers.get("X-Steady-Request-Valid"), "false");
      await response.body?.cancel();
    },
  );
});

// =============================================================================
// Request Validation
// =============================================================================

Deno.test({
  name:
    "Server: rejectOnSdkError=false returns mock response for invalid path param",
}, async () => {
  await withServer({ rejectOnSdkError: false }, async (_server, baseUrl) => {
    const response = await fetch(`${baseUrl}/users/not-a-number`);
    assertEquals(response.status, 200);
    await response.body?.cancel();
  });
});

Deno.test({
  name:
    "Server: rejectOnSdkError=false returns mock with X-Steady-Request-Valid: false for missing header",
}, async () => {
  await withServer({ rejectOnSdkError: false }, async (_server, baseUrl) => {
    // Missing required X-API-Key header. Engine produces E3004 (sdk-issue).
    const response = await fetch(`${baseUrl}/items`);
    assertEquals(response.status, 200);
    assertEquals(response.headers.get("X-Steady-Request-Valid"), "false");
    await response.body?.cancel();
  });
});

Deno.test({
  name: "Server: default rejects missing required header with 400",
}, async () => {
  await withServer(
    {},
    async (_server, baseUrl) => {
      const response = await fetch(`${baseUrl}/items`);
      assertEquals(response.status, 400);
      await response.body?.cancel();
    },
  );
});

Deno.test(
  "Server: accepts valid required headers",
  async () => {
    await withServer({}, async (_server, baseUrl) => {
      const response = await fetch(`${baseUrl}/items`, {
        headers: { "X-API-Key": "my-secret-key" },
      });
      assertEquals(response.status, 200);
      await response.body?.cancel();
    });
  },
);

Deno.test(
  "Server: accepts valid request body",
  async () => {
    await withServer({}, async (_server, baseUrl) => {
      const response = await fetch(`${baseUrl}/users`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Alice",
          email: "alice@example.com",
        }),
      });

      assertEquals(response.status, 201);
      await response.body?.cancel();
    });
  },
);

Deno.test(
  {
    name: "Server: invalid query param returns mock response by default",
  },
  async () => {
    await withServer({}, async (_server, baseUrl) => {
      const response = await fetch(`${baseUrl}/users?limit=500`);
      assertEquals(response.status, 200);
      await response.body?.cancel();
    });
  },
);

Deno.test(
  "Server: accepts valid query parameters",
  async () => {
    await withServer({}, async (_server, baseUrl) => {
      const response = await fetch(`${baseUrl}/users?limit=50&offset=10`);
      assertEquals(response.status, 200);
      await response.body?.cancel();
    });
  },
);

// =============================================================================
// Default Behavior (always mock when routing succeeds)
// =============================================================================

Deno.test({
  name:
    "Server: rejectOnSdkError=false returns mock response despite validation errors",
}, async () => {
  await withServer({ rejectOnSdkError: false }, async (_server, baseUrl) => {
    // Invalid path param. Permissive mode returns mock + diagnostic headers.
    const response = await fetch(`${baseUrl}/users/not-a-number`);
    assertEquals(response.status, 200);

    const data = await response.json();
    assertExists(data);
  });
});

// =============================================================================
// Special Endpoints
// =============================================================================

Deno.test(
  "Server: health endpoint returns stats",
  async () => {
    await withServer({}, async (_server, baseUrl) => {
      const response = await fetch(`${baseUrl}/_x-steady/health`);
      assertEquals(response.status, 200);

      const data = await response.json();
      assertEquals(data.status, "healthy");
      assertExists(data.spec);
    });
  },
);

Deno.test({
  name: "Server: spec endpoint returns OpenAPI spec",
}, async () => {
  await withServer({}, async (_server, baseUrl) => {
    const response = await fetch(`${baseUrl}/_x-steady/spec`);
    assertEquals(response.status, 200);

    const data = await response.json();
    assertEquals(data.openapi, "3.1.0");
    assertEquals(data.info.title, "Test API");
  });
});

// =============================================================================
// Content-Type Handling
// =============================================================================

Deno.test(
  "Server: returns JSON content-type",
  async () => {
    await withServer({}, async (_server, baseUrl) => {
      const response = await fetch(`${baseUrl}/users`);
      const contentType = response.headers.get("Content-Type");
      assertEquals(contentType, "application/json");
      await response.body?.cancel();
    });
  },
);

Deno.test(
  {
    name:
      "Server: rejectOnSdkError=false returns mock with diagnostic headers for wrong Content-Type",
  },
  async () => {
    await withServer({ rejectOnSdkError: false }, async (_server, baseUrl) => {
      // Wrong content-type. Permissive mode returns mock + diagnostic headers.
      const response = await fetch(`${baseUrl}/users`, {
        method: "POST",
        headers: { "Content-Type": "text/plain" },
        body: JSON.stringify({ name: "Alice", email: "alice@example.com" }),
      });

      // Permissive mode: mock response + diagnostic headers
      assertEquals(response.status, 201);
      await response.body?.cancel();
    });
  },
);

// =============================================================================
// Array Size Control Tests
// =============================================================================

const ARRAY_TEST_SPEC_PATH = "./tests/specs/array-test-api.yaml";

/** Helper for array size tests */
async function withArrayServer(
  opts: {
    generator?: { arrayMin?: number; arrayMax?: number; seed?: number };
  },
  fn: (server: MockServer, baseUrl: string) => Promise<void>,
): Promise<void> {
  const { spec } = await parseSpecFromFile(ARRAY_TEST_SPEC_PATH);
  const server = new MockServer(spec, {
    port: 0,
    host: "localhost",
    logLevel: "summary",
    generator: opts.generator,
  });

  const port = await server.start();
  try {
    await fn(server, `http://localhost:${port}`);
  } finally {
    await server.stop();
  }
}

Deno.test(
  "Server: default array size is 1",
  async () => {
    await withArrayServer({}, async (_server, baseUrl) => {
      const response = await fetch(`${baseUrl}/items`);
      assertEquals(response.status, 200);

      const data = await response.json();
      assertEquals(Array.isArray(data), true);
      assertEquals(data.length, 1, "Default array size should be 1");
    });
  },
);

Deno.test(
  "Server: generator config sets array size",
  async () => {
    await withArrayServer(
      { generator: { arrayMin: 5, arrayMax: 5 } },
      async (_server, baseUrl) => {
        const response = await fetch(`${baseUrl}/items`);
        assertEquals(response.status, 200);

        const data = await response.json();
        assertEquals(Array.isArray(data), true);
        assertEquals(data.length, 5, "Array size should be 5 from config");
      },
    );
  },
);

Deno.test(
  {
    name: "Server: X-Steady-Array-Size header overrides config",
  },
  async () => {
    await withArrayServer(
      { generator: { arrayMin: 5, arrayMax: 5 } },
      async (_server, baseUrl) => {
        const response = await fetch(`${baseUrl}/items`, {
          headers: { "X-Steady-Array-Size": "10" },
        });
        assertEquals(response.status, 200);

        const data = await response.json();
        assertEquals(Array.isArray(data), true);
        assertEquals(
          data.length,
          10,
          "Array size should be 10 from header override",
        );
      },
    );
  },
);

Deno.test(
  {
    name: "Server: X-Steady-Array-Size=0 returns empty array",
  },
  async () => {
    await withArrayServer({}, async (_server, baseUrl) => {
      const response = await fetch(`${baseUrl}/items`, {
        headers: { "X-Steady-Array-Size": "0" },
      });
      assertEquals(response.status, 200);

      const data = await response.json();
      assertEquals(Array.isArray(data), true);
      assertEquals(data.length, 0, "Array size 0 should return empty array");
    });
  },
);

Deno.test(
  "Server: nested arrays also respect array size",
  async () => {
    await withArrayServer({}, async (_server, baseUrl) => {
      const response = await fetch(`${baseUrl}/nested`, {
        headers: { "X-Steady-Array-Size": "3" },
      });
      assertEquals(response.status, 200);

      const data = await response.json();
      // users is required so should always be present
      assertEquals(Array.isArray(data.users), true, "users should be an array");
      assertEquals(data.users.length, 3, "users array should have 3 items");
      // Each user has required tags
      assertEquals(
        data.users[0].tags.length,
        3,
        "nested tags array should have 3 items",
      );
    });
  },
);

Deno.test(
  {
    name: "Server: X-Steady-Seed provides deterministic results",
  },
  async () => {
    await withArrayServer({}, async (_server, baseUrl) => {
      // Make two requests with the same seed
      const response1 = await fetch(`${baseUrl}/items`, {
        headers: { "X-Steady-Array-Size": "3", "X-Steady-Seed": "42" },
      });
      const data1 = await response1.json();

      const response2 = await fetch(`${baseUrl}/items`, {
        headers: { "X-Steady-Array-Size": "3", "X-Steady-Seed": "42" },
      });
      const data2 = await response2.json();

      // Same seed should produce same results
      assertEquals(
        JSON.stringify(data1),
        JSON.stringify(data2),
        "Same seed should produce identical results",
      );

      // and the results are those of the seed: another seed gives others.
      const response3 = await fetch(`${baseUrl}/items`, {
        headers: { "X-Steady-Array-Size": "3", "X-Steady-Seed": "43" },
      });
      const data3 = await response3.json();
      assertNotEquals(JSON.stringify(data3), JSON.stringify(data1));
    });
  },
);

Deno.test(
  {
    name: "Server: X-Steady-Seed=-1 enables random results",
  },
  async () => {
    await withArrayServer({}, async (_server, baseUrl) => {
      // Make multiple requests with seed=-1 (random)
      // With enough items, probability of identical results is negligible
      const responses = await Promise.all([
        fetch(`${baseUrl}/items`, {
          headers: { "X-Steady-Array-Size": "5", "X-Steady-Seed": "-1" },
        }),
        fetch(`${baseUrl}/items`, {
          headers: { "X-Steady-Array-Size": "5", "X-Steady-Seed": "-1" },
        }),
        fetch(`${baseUrl}/items`, {
          headers: { "X-Steady-Array-Size": "5", "X-Steady-Seed": "-1" },
        }),
      ]);

      const results = await Promise.all(responses.map((r) => r.json()));
      const jsonStrings = results.map((r) => JSON.stringify(r));

      // At least one should be different (extremely unlikely all 3 are identical with random seeds)
      const allIdentical = jsonStrings.every((s) => s === jsonStrings[0]);
      assertEquals(
        allIdentical,
        false,
        "seed=-1 should produce varied results across requests",
      );
    });
  },
);

// =============================================================================
// Query Strings in Paths
// =============================================================================

const QUERY_PATH_SPEC = "./tests/specs/query-in-path.yaml";

async function withQueryPathServer(
  fn: (server: MockServer, baseUrl: string) => Promise<void>,
): Promise<void> {
  const { spec } = await parseSpecFromFile(QUERY_PATH_SPEC);
  const server = new MockServer(spec, {
    port: 0,
    host: "localhost",
    logLevel: "summary",
  });

  const port = await server.start();
  try {
    await fn(server, `http://localhost:${port}`);
  } finally {
    await server.stop();
  }
}

Deno.test({
  name: "Server: matches path with query string when query param present",
}, async () => {
  await withQueryPathServer(async (_server, baseUrl) => {
    const response = await fetch(`${baseUrl}/files?beta=true`);
    assertEquals(response.status, 200);

    const data = await response.json();
    assertEquals(data.type, "beta");
  });
});

Deno.test({
  name: "Server: matches path without query string when query param absent",
}, async () => {
  await withQueryPathServer(async (_server, baseUrl) => {
    const response = await fetch(`${baseUrl}/files`);
    assertEquals(response.status, 200);

    const data = await response.json();
    assertEquals(data.type, "standard");
  });
});

Deno.test({
  name: "Server: matches parameterized path with query string",
}, async () => {
  await withQueryPathServer(async (_server, baseUrl) => {
    const response = await fetch(`${baseUrl}/models/abc?beta=true`);
    assertEquals(response.status, 200);

    const data = await response.json();
    assertEquals(data.type, "beta");
  });
});

Deno.test({
  name: "Server: matches parameterized path without query string",
}, async () => {
  await withQueryPathServer(async (_server, baseUrl) => {
    const response = await fetch(`${baseUrl}/models/abc`);
    assertEquals(response.status, 200);

    const data = await response.json();
    assertEquals(data.type, "standard");
  });
});

// =============================================================================
// Same Pattern Different Methods Tests
// =============================================================================

const SAME_PATTERN_SPEC_PATH =
  "./test-fixtures/cursed-specs/duplicate-path-patterns.yaml";

/** Helper for same-pattern-different-methods tests */
async function withSamePatternServer(
  fn: (server: MockServer, baseUrl: string) => Promise<void>,
): Promise<void> {
  const { spec } = await parseSpecFromFile(SAME_PATTERN_SPEC_PATH);
  const server = new MockServer(spec, {
    port: 0,
    host: "localhost",
    logLevel: "summary",
  });

  const port = await server.start();
  try {
    await fn(server, `http://localhost:${port}`);
  } finally {
    await server.stop();
  }
}

Deno.test({
  name: "Server: matches DELETE on first of two same-pattern paths",
}, async () => {
  await withSamePatternServer(async (_server, baseUrl) => {
    const response = await fetch(`${baseUrl}/v1/admin/secrets/my-secret`, {
      method: "DELETE",
    });
    assertEquals(response.status, 204);
    await response.body?.cancel();
  });
});

Deno.test({
  name: "Server: matches POST on second of two same-pattern paths",
}, async () => {
  await withSamePatternServer(async (_server, baseUrl) => {
    // This tests the bug: POST should match the second path definition
    // even though it has the same URL pattern as the first (DELETE) path
    const response = await fetch(`${baseUrl}/v1/admin/secrets/my-secret`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ value: "secret-value" }),
    });
    assertEquals(
      response.status,
      200,
      "POST should match the second path definition, not fail with 404",
    );
    const data = await response.json();
    assertExists(data.key);
  });
});

// =============================================================================
// Cursed Spec: Question Marks in Query Parameter Names/Values
// =============================================================================

const CURSED_QMARK_SPEC =
  "./test-fixtures/cursed-specs/question-mark-query-params.yaml";

async function withCursedQmarkServer(
  fn: (server: MockServer, baseUrl: string) => Promise<void>,
): Promise<void> {
  const { spec } = await parseSpecFromFile(CURSED_QMARK_SPEC);
  const server = new MockServer(spec, {
    port: 0,
    host: "localhost",
    logLevel: "summary",
  });

  const port = await server.start();
  try {
    await fn(server, `http://localhost:${port}`);
  } finally {
    await server.stop();
  }
}

Deno.test({
  name: "Server: cursed spec - query param name with trailing question mark",
}, async () => {
  await withCursedQmarkServer(async (_server, baseUrl) => {
    // Param name is "active?", must be percent-encoded as active%3F in the URL
    const response = await fetch(
      `${baseUrl}/search?q=hello&active%3F=true`,
    );
    assertEquals(response.status, 200);
    const data = await response.json();
    assertExists(data.results);
  });
});

Deno.test({
  name: "Server: cursed spec - query param enum value with question mark",
}, async () => {
  await withCursedQmarkServer(async (_server, baseUrl) => {
    // Enum value "maybe?": the ? is part of the value, percent-encoded
    const response = await fetch(
      `${baseUrl}/search?q=hello&confidence=maybe%3F`,
    );
    assertEquals(response.status, 200);
    const data = await response.json();
    assertExists(data.results);
  });
});

Deno.test({
  name:
    "Server: cursed spec - query param with bracket notation and question mark",
}, async () => {
  await withCursedQmarkServer(async (_server, baseUrl) => {
    // Param name "filter[is_valid?]": both brackets and ? need encoding
    const response = await fetch(
      `${baseUrl}/search?q=hello&filter%5Bis_valid%3F%5D=true`,
    );
    assertEquals(response.status, 200);
    const data = await response.json();
    assertExists(data.results);
  });
});

Deno.test({
  name: "Server: cursed spec - question mark param name sent unencoded",
}, async () => {
  await withCursedQmarkServer(async (_server, baseUrl) => {
    // After the first "?", a "?" is a character of the query (RFC 3986,
    // section 3.4), so the key is "active?".
    const response = await fetch(
      `${baseUrl}/search?q=hello&active?=true`,
    );
    assertEquals(response.status, 200);
    assertEquals(response.headers.get("X-Steady-Request-Valid"), "true");
    await response.body?.cancel();

    // The value is checked against the schema of "active?".
    const invalid = await fetch(`${baseUrl}/search?q=hello&active?=maybe`);
    assertEquals(invalid.status, 400);
    const body = await invalid.json();
    assertEquals(
      body.steady.errors.map((e: { code: string; path: string }) => [
        e.code,
        e.path,
      ]),
      [["E3003", "query.active?"]],
    );
  });
});

Deno.test({
  name: "Server: cursed spec - enum value with unencoded question mark",
}, async () => {
  await withCursedQmarkServer(async (_server, baseUrl) => {
    // The "?" is part of the value: "maybe?" is in the enum.
    const response = await fetch(
      `${baseUrl}/search?q=hello&confidence=maybe?`,
    );
    assertEquals(response.status, 200);
    assertEquals(response.headers.get("X-Steady-Request-Valid"), "true");
    await response.body?.cancel();

    // Without it, "maybe" is not.
    const invalid = await fetch(`${baseUrl}/search?q=hello&confidence=maybe`);
    assertEquals(invalid.status, 400);
    const body = await invalid.json();
    assertEquals(
      body.steady.errors.map((e: { code: string; path: string }) => [
        e.code,
        e.path,
      ]),
      [["E3016", "query.confidence"]],
    );
  });
});

// =============================================================================
// Cursed Client: Double Question Mark in URL (anthropic-sdk-go bug)
// =============================================================================
// Uses the existing query-in-path spec since it already has ?beta=true paths.

const CURSED_CLIENT_SPEC = "./tests/specs/query-in-path.yaml";

async function withCursedClientServer(
  fn: (server: MockServer, baseUrl: string) => Promise<void>,
): Promise<void> {
  const { spec } = await parseSpecFromFile(CURSED_CLIENT_SPEC);
  const server = new MockServer(spec, {
    port: 0,
    host: "localhost",
    logLevel: "summary",
  });

  const port = await server.start();
  try {
    await fn(server, `http://localhost:${port}`);
  } finally {
    await server.stop();
  }
}

Deno.test({
  name:
    "Server: cursed client - double question mark does not match beta route",
}, async () => {
  await withCursedClientServer(async (_server, baseUrl) => {
    // Go SDK bug: ?beta=true?extra=1, second ? instead of &
    // Server sees beta="true?extra=1", not beta="true"
    // Should NOT match the ?beta=true route
    const response = await fetch(`${baseUrl}/files?beta=true?extra=1`);
    assertEquals(response.status, 200);
    const data = await response.json();
    assertEquals(
      data.type,
      "standard",
      "Double-? URL must NOT match beta route (beta value is 'true?extra=1', not 'true')",
    );
  });
});

Deno.test({
  name: "Server: cursed client - correct URL matches beta route (control test)",
}, async () => {
  await withCursedClientServer(async (_server, baseUrl) => {
    // Correct URL with &. Should match beta route.
    const response = await fetch(`${baseUrl}/files?beta=true&extra=1`);
    assertEquals(response.status, 200);
    const data = await response.json();
    assertEquals(
      data.type,
      "beta",
      "Correct URL with & should match beta route",
    );
  });
});

Deno.test({
  name: "Server: cursed client - double question mark on parameterized path",
}, async () => {
  await withCursedClientServer(async (_server, baseUrl) => {
    // Go SDK: /models/{id}?beta=true + "?" + "foo=bar"
    const response = await fetch(
      `${baseUrl}/models/claude-3?beta=true?foo=bar`,
    );
    assertEquals(response.status, 200);
    const data = await response.json();
    assertEquals(
      data.type,
      "standard",
      "Double-? on parameterized path must NOT match beta route",
    );
  });
});

Deno.test({
  name: "Server: cursed client - triple question mark",
}, async () => {
  await withCursedClientServer(async (_server, baseUrl) => {
    const response = await fetch(
      `${baseUrl}/files?beta=true?limit=10?after=abc`,
    );
    assertEquals(response.status, 200);
    const data = await response.json();
    assertEquals(
      data.type,
      "standard",
      "Triple-? URL must NOT match beta route",
    );
  });
});

// =============================================================================
// Quiet Mode
// =============================================================================

Deno.test({
  name: "Server: quiet mode suppresses per-request logging",
}, async () => {
  const { spec } = await parseSpecFromFile(TEST_SPEC_PATH);
  const server = new MockServer(spec, {
    port: 0,
    host: "localhost",
    quiet: true,
    logLevel: "summary",
  });

  const port = await server.start();

  // Capture console.log during request
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  };

  try {
    const response = await fetch(`http://localhost:${port}/users`);
    assertEquals(response.status, 200);
    await response.body?.cancel();

    // No request log lines should appear
    assertEquals(logs.length, 0, "quiet mode should suppress request logging");
  } finally {
    console.log = originalLog;
    await server.stop();
  }
});
