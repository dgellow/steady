/**
 * A request body that was sent but cannot be read as its media type is
 * reported once, where it fails (E3021), and not also as missing (E3005)
 * or as a value of another type. Built the way the CLI builds the server
 * (`withSteady`).
 */

import { assertEquals } from "@std/assert";
import { type Reply, withSteady } from "../fuzz/harness.ts";

const spec = {
  openapi: "3.1.0",
  info: { title: "unreadable bodies", version: "1" },
  paths: {
    "/notes": {
      post: {
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["text"],
                properties: { text: { type: "string" } },
              },
            },
          },
        },
        responses: { "201": { description: "created" } },
      },
    },
    "/workers": {
      post: {
        requestBody: {
          required: true,
          content: {
            "multipart/form-data": {
              encoding: {
                metadata: { contentType: "application/json" },
                settings: { contentType: "application/json" },
              },
              schema: {
                type: "object",
                required: ["metadata", "name"],
                properties: {
                  metadata: {
                    type: "object",
                    required: ["main_module"],
                    properties: { main_module: { type: "string" } },
                  },
                  // A JSON part (its schema is an object schema) whose
                  // schema has no `type`, so it accepts a string too: a
                  // part that is not JSON must not pass as one.
                  settings: { properties: { mode: { type: "string" } } },
                  name: { type: "string" },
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

/** The diagnostics of a reply, as [code, path] pairs. */
function codes(reply: Reply): [string, string][] {
  const body = JSON.parse(reply.body);
  return body.steady.errors.map((e: { code: string; path: string }) => [
    e.code,
    e.path,
  ]);
}

function messages(reply: Reply): string[] {
  const body = JSON.parse(reply.body);
  return body.steady.errors.map((e: { message: string }) => e.message);
}

/** A form whose `json` parts are sent as application/json files. */
function form(json: Record<string, string>, name = "w"): FormData {
  const data = new FormData();
  for (const [part, text] of Object.entries(json)) {
    data.append(part, new File([text], "blob", { type: "application/json" }));
  }
  data.append("name", name);
  return data;
}

Deno.test("malformed JSON body: E3021 only, not also a missing body", async () => {
  await withSteady(spec, async (s) => {
    const reply = await s.send("POST", "/notes", {
      headers: { "Content-Type": "application/json" },
      body: "{not json",
    });
    assertEquals(reply.status, 400);
    assertEquals(codes(reply), [["E3021", "body"]]);
  });
});

Deno.test("multipart: a JSON part that is not JSON is E3021 at the part", async () => {
  await withSteady(spec, async (s) => {
    const reply = await s.send("POST", "/workers", {
      body: form({ metadata: "not valid json {{{" }),
    });
    assertEquals(reply.status, 400);
    assertEquals(codes(reply), [["E3021", "body.metadata"]]);
    const [message] = messages(reply);
    assertEquals(
      message?.startsWith(
        'Part "metadata" is not valid application/json: ',
      ),
      true,
      message,
    );
  });
});

Deno.test("multipart: a JSON part whose schema accepts a string is still read as JSON", async () => {
  await withSteady(spec, async (s) => {
    const valid = await s.send("POST", "/workers", {
      body: form({
        metadata: '{"main_module":"index.js"}',
        settings: '"fast"',
      }),
    });
    assertEquals(valid.status, 201, valid.body);

    const reply = await s.send("POST", "/workers", {
      body: form({ metadata: '{"main_module":"index.js"}', settings: "fast" }),
    });
    assertEquals(reply.status, 400);
    assertEquals(codes(reply), [["E3021", "body.settings"]]);
  });
});
