/**
 * Per-request X-Steady-* overrides through the server, built the way the
 * CLI builds it (`withSteady`): a valid value changes how the request is
 * handled; a value Steady cannot use is named on the response, and the
 * server's setting is used.
 */

import { assertEquals } from "@std/assert";
import { withSteady } from "../fuzz/harness.ts";

const spec = {
  openapi: "3.1.0",
  info: { title: "overrides", version: "1" },
  paths: {
    "/items": {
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
        responses: {
          "200": {
            description: "ok",
            content: {
              "application/json": {
                schema: { type: "array", items: { type: "integer" } },
              },
            },
          },
        },
      },
    },
  },
};

const post = (headers: Record<string, string>, body: unknown = { n: 1 }) => ({
  headers: { "Content-Type": "application/json", ...headers },
  body: JSON.stringify(body),
});

Deno.test("valid overrides change how the request is handled", async () => {
  await withSteady(spec, async (s) => {
    const sized = await s.send(
      "POST",
      "/items",
      post({ "X-Steady-Array-Size": "3" }),
    );
    assertEquals(sized.status, 200);
    assertEquals(JSON.parse(sized.body).length, 3);
    assertEquals(sized.headers.get("x-steady-override-error"), null);

    const served = await s.send(
      "POST",
      "/items",
      post({ "X-Steady-Reject-On-Error": "false" }, { n: "one" }),
    );
    assertEquals(served.status, 200);
    assertEquals(served.headers.get("x-steady-request-valid"), "false");
  });
});

Deno.test("a value Steady cannot use is named on the response, and not applied", async () => {
  await withSteady(spec, async (s) => {
    const reply = await s.send(
      "POST",
      "/items",
      post(
        { "X-Steady-Array-Size": "three", "X-Steady-Reject-On-Error": "no" },
        {
          n: "one",
        },
      ),
    );
    // Rejection stays on, the server's default; the array stays 1 item.
    assertEquals(reply.status, 400);
    assertEquals(
      reply.headers.get("x-steady-override-error"),
      'X-Steady-Array-Size: "three" is not a non-negative integer; the server\'s setting is used; ' +
        'X-Steady-Reject-On-Error: "no" is not true or false; the server\'s setting is used',
    );

    const generated = await s.send(
      "POST",
      "/items",
      post({ "X-Steady-Seed": "x" }),
    );
    assertEquals(generated.status, 200);
    assertEquals(JSON.parse(generated.body).length, 1);
    assertEquals(
      generated.headers.get("x-steady-override-error"),
      'X-Steady-Seed: "x" is not an integer; the server\'s setting is used',
    );
  });
});
