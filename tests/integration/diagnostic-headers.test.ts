/**
 * Diagnostic headers have a fixed upper bound. Python's http.client refuses
 * a response with more than 100 header lines, and Node's fetch (undici)
 * one with more than 16 KiB of headers: an SDK test would fail with a
 * transport error instead of a diagnostic. X-Steady-Error-Count stays the
 * true count, and the full list stays in the body of a rejection.
 */

import { assert, assertEquals } from "@std/assert";
import { withSteady } from "../fuzz/harness.ts";

const spec = {
  openapi: "3.1.0",
  info: { title: "headers", version: "1" },
  paths: {
    "/t": {
      post: {
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  tags: {
                    type: "array",
                    items: { type: "string", enum: ["a"] },
                  },
                },
              },
            },
          },
        },
        responses: { "201": { description: "created" } },
      },
    },
  },
};

const LONG = "x".repeat(5000) + "é";

/** The diagnostic headers of a reply, and their size as sent. */
function diagnosticHeaders(headers: Headers) {
  const names = [...headers.keys()].filter((name) =>
    name.startsWith("x-steady-error-")
  );
  let bytes = 0;
  for (const [name, value] of headers) bytes += name.length + value.length + 4;
  return { names, bytes, lines: [...headers.keys()].length };
}

for (const reject of [false, true]) {
  Deno.test(`400 diagnostics, rejection ${reject}: bounded headers, true count`, async () => {
    await withSteady(spec, async (s) => {
      const reply = await s.send("POST", "/t", {
        headers: {
          "Content-Type": "application/json",
          "X-Steady-Reject-On-Error": String(reject),
        },
        body: JSON.stringify({ tags: Array(400).fill(LONG) }),
      });
      assertEquals(reply.status, reject ? 400 : 201);
      assertEquals(reply.headers.get("x-steady-error-count"), "400");

      const { names, bytes, lines } = diagnosticHeaders(reply.headers);
      // X-Steady-Error-Count plus 3 headers for each of the first 10.
      assertEquals(names.length, 1 + 3 * 10);
      assert(lines < 100, `${lines} header lines`);
      assert(bytes < 16 * 1024, `${bytes} bytes of headers`);

      const message = reply.headers.get("x-steady-error-1-message") ?? "";
      assert(message.endsWith("..."), message.slice(-20));
      decodeURIComponent(message);

      if (reject) {
        assertEquals(JSON.parse(reply.body).steady.errors.length, 400);
      }
    });
  });
}
