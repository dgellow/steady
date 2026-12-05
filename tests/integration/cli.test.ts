/**
 * End-to-end CLI tests.
 *
 * Each test spawns `cmd/steady.ts` as a subprocess via Deno.Command,
 * then asserts on exit code, stdout, and stderr.
 */

import { assert, assertEquals } from "@std/assert";
import { delay } from "@std/async/delay";
import { assertSnapshot } from "@std/testing/snapshot";

// ── Helpers ─────────────────────────────────────────────────────────

/** Write a temp spec file, run a callback, clean up. */
async function withTempSpec(
  content: string,
  fn: (specPath: string) => Promise<void>,
): Promise<void> {
  const tmp = await Deno.makeTempFile({ suffix: ".json" });
  try {
    await Deno.writeTextFile(tmp, content);
    await fn(tmp);
  } finally {
    try {
      await Deno.remove(tmp);
    } catch {
      // best-effort cleanup
    }
  }
}

/** Spawn `cmd/steady.ts` with given args, return exit code + output. */
async function runCli(
  args: string[],
  env?: Record<string, string>,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const cmd = new Deno.Command("deno", {
    args: [
      "run",
      "--allow-read",
      "--allow-write",
      "--allow-net",
      "--allow-env",
      "cmd/steady.ts",
      ...args,
    ],
    env,
    stdout: "piped",
    stderr: "piped",
  });

  const output = await cmd.output();
  return {
    code: output.code,
    stdout: new TextDecoder().decode(output.stdout),
    stderr: new TextDecoder().decode(output.stderr),
  };
}

/** Wait for a server to accept connections, with retries. */
async function waitForServer(
  port: number,
  timeoutMs = 10_000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const resp = await fetch(`http://localhost:${port}/_x-steady/health`);
      await resp.body?.cancel();
      return true;
    } catch {
      await delay(200);
    }
  }
  return false;
}

// ── Validate command tests ──────────────────────────────────────────

Deno.test("validate: clean spec → exit 0, 'All good'", async () => {
  const spec = JSON.stringify({
    openapi: "3.1.0",
    info: { title: "Clean", version: "1.0.0" },
    paths: {
      "/health": {
        get: { responses: { "200": { description: "OK" } } },
      },
    },
  });

  await withTempSpec(spec, async (path) => {
    const result = await runCli(["validate", path]);
    assertEquals(result.code, 0);
    assert(result.stdout.includes("All good"), `stdout: ${result.stdout}`);
  });
});

Deno.test("validate: unresolved $ref → exit 3, shows E1004", async () => {
  const spec = JSON.stringify({
    openapi: "3.1.0",
    info: { title: "Bad Ref", version: "1.0.0" },
    paths: {
      "/users": {
        get: {
          responses: {
            "200": {
              description: "OK",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/Ghost" },
                },
              },
            },
          },
        },
      },
    },
  });

  await withTempSpec(spec, async (path) => {
    const result = await runCli(["validate", path]);
    assertEquals(result.code, 3);
    assert(result.stderr.includes("E1004"), `stderr: ${result.stderr}`);
  });
});

Deno.test("validate: non-fatal warnings → exit 0, shows diagnostics", async () => {
  const spec = JSON.stringify({
    openapi: "3.1.0",
    info: { title: "Warnings", version: "1.0.0" },
    paths: {
      "/users/{id}": {
        get: { responses: { "200": { description: "OK" } } },
      },
      "/users/{userId}": {
        get: { responses: { "200": { description: "OK" } } },
      },
    },
  });

  await withTempSpec(spec, async (path) => {
    const result = await runCli(["validate", path]);
    assertEquals(result.code, 0);
    assert(result.stderr.includes("E1008"), `stderr: ${result.stderr}`);
    assert(result.stderr.includes("warning"), `stderr: ${result.stderr}`);
  });
});

// ── Snapshot tests (NO_COLOR) ────────────────────────────────────────

Deno.test("validate: clean spec → snapshot stdout", async (t) => {
  const spec = JSON.stringify({
    openapi: "3.1.0",
    info: { title: "Clean", version: "1.0.0" },
    paths: {
      "/health": {
        get: { responses: { "200": { description: "OK" } } },
      },
    },
  });

  await withTempSpec(spec, async (path) => {
    const result = await runCli(["validate", path], { NO_COLOR: "1" });
    assertEquals(result.code, 0);
    await assertSnapshot(t, result.stdout);
  });
});

Deno.test("validate: fatal spec → snapshot stderr", async (t) => {
  const spec = JSON.stringify({
    openapi: "3.1.0",
    info: { title: "Bad Ref", version: "1.0.0" },
    paths: {
      "/users": {
        get: {
          responses: {
            "200": {
              description: "OK",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/Ghost" },
                },
              },
            },
          },
        },
      },
    },
  });

  await withTempSpec(spec, async (path) => {
    const result = await runCli(["validate", path], { NO_COLOR: "1" });
    assertEquals(result.code, 3);
    await assertSnapshot(t, result.stderr);
  });
});

Deno.test("validate: warnings → snapshot stderr", async (t) => {
  const spec = JSON.stringify({
    openapi: "3.1.0",
    info: { title: "Warnings", version: "1.0.0" },
    paths: {
      "/users/{id}": {
        get: { responses: { "200": { description: "OK" } } },
      },
      "/users/{userId}": {
        get: { responses: { "200": { description: "OK" } } },
      },
    },
  });

  await withTempSpec(spec, async (path) => {
    const result = await runCli(["validate", path], { NO_COLOR: "1" });
    assertEquals(result.code, 0);
    await assertSnapshot(t, result.stderr);
  });
});

// ── Server start tests ──────────────────────────────────────────────

Deno.test("server: fatal spec → exit 3, stderr has E1004", async () => {
  const spec = JSON.stringify({
    openapi: "3.1.0",
    info: { title: "Bad Ref", version: "1.0.0" },
    paths: {
      "/users": {
        get: {
          responses: {
            "200": {
              description: "OK",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/Ghost" },
                },
              },
            },
          },
        },
      },
    },
  });

  await withTempSpec(spec, async (path) => {
    const result = await runCli([path]);
    assertEquals(result.code, 3);
    assert(result.stderr.includes("E1004"), `stderr: ${result.stderr}`);
    assert(
      result.stderr.includes("cannot load this spec"),
      `stderr: ${result.stderr}`,
    );
  });
});

Deno.test("server: clean spec → starts and accepts requests", async () => {
  const port = 5199;
  await withTempSpec(
    JSON.stringify({
      openapi: "3.1.0",
      info: { title: "Clean", version: "1.0.0" },
      paths: {
        "/health": {
          get: { responses: { "200": { description: "OK" } } },
        },
      },
    }),
    async (path) => {
      const cmd = new Deno.Command("deno", {
        args: [
          "run",
          "--allow-read",
          "--allow-write",
          "--allow-net",
          "--allow-env",
          "cmd/steady.ts",
          "--port",
          String(port),
          path,
        ],
        stdout: "null",
        stderr: "null",
      });
      const process = cmd.spawn();

      try {
        const ready = await waitForServer(port);
        assert(ready, "Server did not start within timeout");

        // Verify it responds to requests
        const resp = await fetch(`http://localhost:${port}/_x-steady/health`);
        assertEquals(resp.status, 200);
        const body = await resp.json();
        assertEquals(body.status, "healthy");
      } finally {
        try {
          process.kill("SIGTERM");
        } catch {
          // already dead
        }
        // Wait for process to fully exit to avoid resource leaks
        await process.status;
      }
    },
  );
});

// ── Command line ────────────────────────────────────────────────────

Deno.test("an unknown flag stops the CLI before the server starts", async () => {
  const result = await runCli(["--reject-on-sdk-eror=false", "spec.yaml"], {
    NO_COLOR: "1",
  });
  assertEquals(result.code, 2);
  assertEquals(
    result.stderr.trim(),
    "ERROR: Unknown option --reject-on-sdk-eror. Did you mean --reject-on-sdk-error?",
  );
  assertEquals(result.stdout, "");
});

Deno.test("--version prints the version", async () => {
  const { VERSION } = await import("../../src/version.ts");
  const result = await runCli(["--version"]);
  assertEquals(result.code, 0);
  assertEquals(result.stdout.trim(), `steady ${VERSION}`);
});

/** The `--flags` a text mentions, without the `=<value>` part. */
function flagsIn(text: string): Set<string> {
  return new Set(
    [...text.matchAll(/(?<![\w-])--[a-z][a-z-]*[a-z]/g)].map((m) => m[0]),
  );
}

Deno.test("--help and the README name exactly the flags the CLI accepts", async () => {
  const { LONG_FLAGS } = await import("../../src/cli/args.ts");
  const help = (await runCli(["--help"], { NO_COLOR: "1" })).stdout;
  const readme = await Deno.readTextFile("README.md");
  const options = readme.slice(
    readme.indexOf("### Options"),
    readme.indexOf("### Query Parameter Serialization"),
  );
  // --verbose is an undocumented alias of --log-level.
  const accepted = new Set(LONG_FLAGS.filter((f) => f !== "--verbose"));
  for (const [where, text] of [["--help", help], ["README", options]]) {
    const named = flagsIn(text ?? "");
    assertEquals(
      [...named].filter((f) => !accepted.has(f)).sort(),
      [],
      `${where} names flags the CLI does not accept`,
    );
    assertEquals(
      [...accepted].filter((f) => !named.has(f)).sort(),
      [],
      `${where} does not name flags the CLI accepts`,
    );
  }
});

// ── Exit codes ──────────────────────────────────────────────────────

const ONLY_404 = JSON.stringify({
  openapi: "3.1.0",
  info: { title: "Only 404", version: "1.0.0" },
  paths: {
    "/gone": {
      get: { responses: { "404": { description: "Not here" } } },
    },
  },
});

Deno.test("validate: an error-severity diagnostic exits with 1", async () => {
  await withTempSpec(ONLY_404, async (path) => {
    const result = await runCli(["validate", path]);
    assert(result.stderr.includes("E1019"), result.stderr);
    assertEquals(result.code, 1);
  });
});

Deno.test("validate: a warning exits with 0, and with 1 under --fail-on-warnings", async () => {
  const spec = JSON.stringify({
    openapi: "3.1.0",
    info: { title: "Warning", version: "1.0.0" },
    paths: {
      "/a": {
        get: {
          parameters: [{
            name: "q",
            in: "query",
            style: "simple",
            schema: { type: "string" },
          }],
          responses: { "200": { description: "OK" } },
        },
      },
    },
  });
  await withTempSpec(spec, async (path) => {
    const plain = await runCli(["validate", path]);
    assert(plain.stderr.includes("E1028"), plain.stderr);
    assertEquals(plain.code, 0);
    const strict = await runCli(["validate", "--fail-on-warnings", path]);
    assertEquals(strict.code, 1);
  });
});

Deno.test("validate: a file that does not exist exits with 3", async () => {
  const result = await runCli(["validate", "/nonexistent/spec.yaml"]);
  assertEquals(result.code, 3);
});

/** Run the server on `spec`, send `requests`, stop it; its exit code. */
async function sessionExitCode(
  spec: string,
  args: string[],
  requests: (base: string) => Promise<void>,
): Promise<number> {
  let code = -1;
  await withTempSpec(spec, async (path) => {
    const port = 5200 + Math.floor(Math.random() * 500);
    const process = new Deno.Command("deno", {
      args: [
        "run",
        "--allow-read",
        "--allow-write",
        "--allow-net",
        "--allow-env",
        "cmd/steady.ts",
        "--port",
        String(port),
        "-q",
        ...args,
        path,
      ],
      stdout: "null",
      stderr: "null",
    }).spawn();
    try {
      assert(await waitForServer(port), "Server did not start within timeout");
      await requests(`http://localhost:${port}`);
    } finally {
      process.kill("SIGTERM");
      code = (await process.status).code;
    }
  });
  return code;
}

Deno.test("server: a response the spec defines as 404 is not a failure", async () => {
  const code = await sessionExitCode(ONLY_404, [], async (base) => {
    const response = await fetch(`${base}/gone`);
    await response.body?.cancel();
    assertEquals(response.status, 404);
  });
  assertEquals(code, 0);
});

Deno.test("server: an SDK issue fails the session also when it is served", async () => {
  const spec = JSON.stringify({
    openapi: "3.1.0",
    info: { title: "Body", version: "1.0.0" },
    paths: {
      "/a": {
        post: {
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["n"],
                  properties: { n: { type: "integer" } },
                },
              },
            },
          },
          responses: { "200": { description: "OK" } },
        },
      },
    },
  });
  const code = await sessionExitCode(
    spec,
    ["--reject-on-sdk-error=false"],
    async (base) => {
      const response = await fetch(`${base}/a`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ n: "one" }),
      });
      await response.body?.cancel();
      assertEquals(response.status, 200);
    },
  );
  assertEquals(code, 1);
});

Deno.test("server: top issues are grouped by endpoint template, code and request location", async () => {
  const spec = JSON.stringify({
    openapi: "3.1.0",
    info: { title: "Top issues", version: "1.0.0" },
    paths: {
      "/users/{id}": {
        get: {
          parameters: [
            {
              name: "id",
              in: "path",
              required: true,
              schema: { type: "string" },
            },
            { name: "limit", in: "query", schema: { type: "integer" } },
            { name: "offset", in: "query", schema: { type: "integer" } },
          ],
          responses: { "200": { description: "ok" } },
        },
      },
    },
  });
  await withTempSpec(spec, async (path) => {
    const port = 5200 + Math.floor(Math.random() * 500);
    const process = new Deno.Command("deno", {
      args: [
        "run",
        "--allow-read",
        "--allow-write",
        "--allow-net",
        "--allow-env",
        "cmd/steady.ts",
        "--port",
        String(port),
        "--log-format",
        "json",
        path,
      ],
      stdout: "piped",
      stderr: "null",
    }).spawn();
    let output: Deno.CommandOutput | undefined;
    try {
      assert(await waitForServer(port), "Server did not start within timeout");
      for (
        const url of [
          "/users/1?limit=x",
          "/users/2?limit=y",
          "/users/3?offset=z",
        ]
      ) {
        const response = await fetch(`http://localhost:${port}${url}`);
        await response.body?.cancel();
      }
    } finally {
      process.kill("SIGTERM");
      output = await process.output();
    }
    const shutdown = new TextDecoder().decode(output.stdout).split("\n")
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line))
      .find((event) => event.type === "shutdown");
    assertEquals(
      shutdown.topIssues.map((
        issue: {
          method: string;
          path: string;
          location: string;
          count: number;
        },
      ) => [issue.method, issue.path, issue.location, issue.count]),
      [
        ["GET", "/users/{id}", "query.limit", 2],
        ["GET", "/users/{id}", "query.offset", 1],
      ],
    );
  });
});
