/**
 * Which response a request gets, and what the startup analysis says about
 * the responses of an operation. Both read the Responses Object the same
 * way (`parseResponseKey`, `selectResponse` in @steady/openapi): a key is a
 * status code ("200"), a range ("2XX"), "default" or an extension, and the
 * mock answers with a success, then a redirect, then 101, then default,
 * then an error.
 */

import { assertEquals } from "@std/assert";
import { withSteady } from "../fuzz/harness.ts";

const spec = (responses: Record<string, unknown>) => ({
  openapi: "3.1.0",
  info: { title: "responses", version: "1" },
  paths: { "/r": { get: { responses } } },
});

const json = (schema: unknown) => ({
  description: "d",
  content: { "application/json": { schema } },
});

const named = (name: string) =>
  json({
    type: "object",
    required: [name],
    properties: { [name]: { const: name } },
  });

const located = (status: string) => ({
  description: status,
  headers: { Location: { schema: { type: "string" }, example: "/elsewhere" } },
});

Deno.test("a success range is a success: it is served, and no E1019", async () => {
  await withSteady(
    spec({ "2XX": named("ok"), "4XX": named("bad") }),
    async (s) => {
      assertEquals(s.startupCodes, []);
      const reply = await s.send("GET", "/r");
      assertEquals(reply.status, 200);
      assertEquals(JSON.parse(reply.body), { ok: "ok" });
    },
  );
});

Deno.test("a lowercase range is read as the range, with a note", async () => {
  await withSteady(spec({ "2xx": named("ok") }), async (s) => {
    assertEquals(s.startupCodes, ["E1015"]);
    const reply = await s.send("GET", "/r");
    assertEquals(reply.status, 200);
    assertEquals(JSON.parse(reply.body), { ok: "ok" });
  });
});

Deno.test("a declared success is served even when an error is listed first", async () => {
  await withSteady(
    spec({ "404": named("missing"), "202": named("accepted") }),
    async (s) => {
      assertEquals(s.startupCodes, []);
      const reply = await s.send("GET", "/r");
      assertEquals(reply.status, 202);
      assertEquals(JSON.parse(reply.body), { accepted: "accepted" });
    },
  );
});

Deno.test("default is served as 200, alone or beside errors, and no E1019", async () => {
  for (const responses of [{}, { "404": named("missing") }]) {
    await withSteady(
      spec({ default: named("any"), ...responses }),
      async (s) => {
        assertEquals(s.startupCodes, []);
        const reply = await s.send("GET", "/r");
        assertEquals(reply.status, 200);
        assertEquals(JSON.parse(reply.body), { any: "any" });
      },
    );
  }
});

Deno.test("only errors: E1019 names the status the mock answers with", async () => {
  await withSteady(
    spec({ "500": named("broken"), "404": named("missing") }),
    async (s) => {
      assertEquals(s.startupCodes, ["E1019"]);
      assertEquals(
        s.startupMessages[0]?.includes(
          "answers every valid request with 404",
        ),
        true,
        s.startupMessages[0],
      );
      const reply = await s.send("GET", "/r");
      assertEquals(reply.status, 404);
      assertEquals(JSON.parse(reply.body), { missing: "missing" });
    },
  );
});

Deno.test("only an error range: E1019 names the status and the range", async () => {
  await withSteady(spec({ "4XX": named("bad") }), async (s) => {
    assertEquals(s.startupMessages, [
      "GET /r declares no success response, so Steady answers every valid request with 400 (the 4XX response)",
    ]);
    const reply = await s.send("GET", "/r");
    assertEquals(reply.status, 400);
  });
});

Deno.test("only a redirect: it is the answer, and no E1019", async () => {
  await withSteady(spec({ "303": located("303") }), async (s) => {
    assertEquals(s.startupCodes, []);
    const reply = await s.send("GET", "/r", { redirect: "manual" });
    assertEquals(reply.status, 303);
    assertEquals(reply.headers.get("location"), "/elsewhere");
  });
});

Deno.test("only interim responses: E1019, and the mock answers 200", async () => {
  await withSteady(spec({ "103": { description: "hints" } }), async (s) => {
    assertEquals(s.startupCodes, ["E1019"]);
    const reply = await s.send("GET", "/r");
    assertEquals(reply.status, 200);
  });
});

Deno.test("an empty responses object, or one with only extensions, is E1010 only", async () => {
  for (const responses of [{}, { "x-note": { description: "d" } }]) {
    await withSteady(spec(responses), async (s) => {
      assertEquals(s.startupCodes, ["E1010"]);
      const reply = await s.send("GET", "/r");
      assertEquals(reply.status, 200);
      // No response describes a body, so none is sent.
      assertEquals(reply.headers.get("content-type"), null);
      assertEquals(reply.body, "");
    });
  }
});

Deno.test("a redirect status without Location is E1017, and gets a synthetic one", async () => {
  await withSteady(spec({ "302": { description: "found" } }), async (s) => {
    assertEquals(s.startupCodes, ["E1017"]);
    const reply = await s.send("GET", "/r", { redirect: "manual" });
    assertEquals(reply.status, 302);
    assertEquals(reply.headers.get("location"), "/_x-steady/redirected");
  });
});

Deno.test("304 and 300 need no Location: no E1017, and none is made up", async () => {
  for (const status of ["304", "300", "3XX"]) {
    await withSteady(spec({ [status]: { description: "d" } }), async (s) => {
      assertEquals(s.startupCodes, [], status);
      const reply = await s.send("GET", "/r", { redirect: "manual" });
      assertEquals(reply.status, status === "304" ? 304 : 300, status);
      assertEquals(reply.headers.get("location"), null, status);
    });
  }
});

Deno.test("a key that is no status, range or default is E1025, and ignored", async () => {
  await withSteady(
    spec({ "200 OK": named("x"), "201": named("created") }),
    async (s) => {
      assertEquals(s.startupCodes, ["E1025"]);
      assertEquals(
        s.startupMessages[0]?.includes('"200 OK"'),
        true,
        s.startupMessages[0],
      );
      const reply = await s.send("GET", "/r");
      assertEquals(reply.status, 201);
    },
  );
});

Deno.test("null-body statuses: E1018 for content, and the body is stripped", async () => {
  await withSteady(spec({ "204": named("gone") }), async (s) => {
    assertEquals(s.startupCodes, ["E1018"]);
    const reply = await s.send("GET", "/r");
    assertEquals(reply.status, 204);
    assertEquals(reply.body, "");
  });
  const stream = {
    description: "d",
    content: { "text/event-stream": { schema: { type: "object" } } },
  };
  await withSteady(spec({ "204": stream }), async (s) => {
    assertEquals(s.startupCodes, ["E1018"]);
    const reply = await s.send("GET", "/r");
    assertEquals(reply.status, 204);
    assertEquals(reply.body, "");
  });
});

Deno.test("an extension under responses is not a response: no checks inside it", async () => {
  await withSteady(
    spec({
      "x-meta": { description: "d", content: { "": { schema: {} } } },
      "200": named("ok"),
    }),
    (s) => {
      assertEquals(s.startupCodes, []);
    },
  );
});
