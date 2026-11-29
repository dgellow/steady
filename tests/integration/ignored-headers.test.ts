/**
 * Header declarations OpenAPI says SHALL be ignored (3.0.3 and 3.1.0):
 * a header parameter named Accept, Content-Type or Authorization, a
 * response header named Content-Type, and an encoding header named
 * Content-Type. Those headers are described by content negotiation, the
 * request body, security schemes and the encoding's contentType. HTTP
 * field names are case-insensitive, so the names are too.
 *
 * Each spec goes through the CLI's startup path (`withSteady`).
 */

import { assertEquals } from "@std/assert";
import { withSteady } from "../fuzz/harness.ts";

const spec = (
  parameters: unknown[],
  extra: Record<string, unknown> = {},
) => ({
  openapi: "3.1.0",
  info: { title: "ignored headers", version: "1" },
  paths: {
    "/hdr": {
      post: {
        parameters,
        requestBody: {
          content: { "application/json": { schema: { type: "object" } } },
        },
        responses: {
          "200": {
            description: "ok",
            content: { "application/json": { schema: { type: "object" } } },
            ...extra,
          },
        },
      },
    },
  },
});

const header = (name: string, schema: unknown) => ({
  name,
  in: "header",
  required: true,
  schema,
});

Deno.test("a Content-Type header parameter is ignored: the body's media type decides", async () => {
  await withSteady(
    spec([header("Content-Type", {
      type: "string",
      enum: ["application/json"],
    })]),
    async (s) => {
      assertEquals(s.startupCodes, ["E1026"]);
      const reply = await s.send("POST", "/hdr", {
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: "{}",
      });
      assertEquals(reply.status, 200, reply.body);
      assertEquals(reply.headers.get("x-steady-error-count"), "0");
    },
  );
});

Deno.test("an Accept header parameter is ignored, whatever its case", async () => {
  await withSteady(
    spec([header("accept", { type: "string", enum: ["application/xml"] })]),
    async (s) => {
      assertEquals(s.startupCodes, ["E1026"]);
      const reply = await s.send("POST", "/hdr", {
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: "{}",
      });
      assertEquals(reply.status, 200, reply.body);
      assertEquals(reply.headers.get("x-steady-error-count"), "0");
    },
  );
});

Deno.test("a required Authorization header parameter is ignored: security decides", async () => {
  await withSteady(
    spec([header("AUTHORIZATION", { type: "string" })]),
    async (s) => {
      assertEquals(s.startupCodes, ["E1026"]);
      const reply = await s.send("POST", "/hdr", {
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      assertEquals(reply.status, 200, reply.body);
      assertEquals(reply.headers.get("x-steady-error-count"), "0");
    },
  );
});

Deno.test("other header parameters are still checked", async () => {
  await withSteady(
    spec([header("X-Request-Id", { type: "string" })]),
    async (s) => {
      assertEquals(s.startupCodes, []);
      const reply = await s.send("POST", "/hdr", {
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      assertEquals(reply.status, 400, reply.body);
    },
  );
});

Deno.test("one note per ignored name, with the count and the first location", async () => {
  const declared = {
    openapi: "3.1.0",
    info: { title: "ignored headers", version: "1" },
    paths: {
      "/a": {
        parameters: [header("Authorization", { type: "string" })],
        get: {
          parameters: [header("authorization", { type: "string" })],
          responses: { "200": { description: "ok" } },
        },
      },
      "/b": {
        get: {
          parameters: [{ $ref: "#/components/parameters/Auth" }],
          responses: { "200": { description: "ok" } },
        },
      },
    },
    components: {
      parameters: { Auth: header("Authorization", { type: "string" }) },
    },
  };
  await withSteady(declared, (s) => {
    assertEquals(s.startupCodes, ["E1026"]);
    assertEquals(s.startupMessages, [
      'Header parameter "Authorization" is declared in 3 places and ignored: OpenAPI says a header parameter named Accept, Content-Type or Authorization SHALL be ignored',
    ]);
    assertEquals(s.startupPointers, ["#/paths/~1a/parameters/0"]);
  });
});

Deno.test("a response header and an encoding header named Content-Type are ignored, with a note", async () => {
  await withSteady(
    spec([], { headers: { "content-type": { schema: { type: "string" } } } }),
    (s) => {
      assertEquals(s.startupCodes, ["E1026"]);
    },
  );
  const multipart = {
    openapi: "3.1.0",
    info: { title: "ignored headers", version: "1" },
    paths: {
      "/upload": {
        post: {
          requestBody: {
            content: {
              "multipart/form-data": {
                schema: {
                  type: "object",
                  properties: { file: { type: "string" } },
                },
                encoding: {
                  file: {
                    contentType: "text/plain",
                    headers: { "Content-Type": { schema: { type: "string" } } },
                  },
                },
              },
            },
          },
          responses: { "200": { description: "ok" } },
        },
      },
    },
  };
  await withSteady(multipart, (s) => {
    assertEquals(s.startupCodes, ["E1026"]);
  });
});

Deno.test("a header parameter at the operation replaces the path's, whatever the case of its name", async () => {
  const overridden = {
    openapi: "3.1.0",
    info: { title: "ignored headers", version: "1" },
    paths: {
      "/a": {
        parameters: [header("X-Version", { type: "string", enum: ["1"] })],
        get: {
          parameters: [header("x-version", { type: "string", enum: ["2"] })],
          responses: { "200": { description: "ok" } },
        },
      },
    },
  };
  await withSteady(overridden, async (s) => {
    const reply = await s.send("GET", "/a", { headers: { "X-Version": "2" } });
    assertEquals(reply.status, 200, reply.body);
    assertEquals(reply.headers.get("x-steady-error-count"), "0");
  });
});
