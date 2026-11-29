/**
 * Path templates and their Path Items, as the server and the startup
 * analysis read them (`readPaths` in @steady/openapi). A Path Item `$ref`
 * is served like an inline Path Item; an extension under `paths` is not a
 * template. Built the way the CLI builds the server (`withSteady`).
 */

import { assertEquals } from "@std/assert";
import { withSteady } from "../fuzz/harness.ts";

const named = (name: string) => ({
  description: name,
  content: {
    "application/json": {
      schema: {
        type: "object",
        required: [name],
        properties: { [name]: { const: name } },
      },
    },
  },
});

const ITEM = {
  parameters: [{
    name: "X-Tenant",
    in: "header",
    required: true,
    schema: { type: "string" },
  }],
  get: { responses: { "200": named("served") } },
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
    responses: { "201": named("created") },
  },
};

const SPECS = {
  "3.1.0, components.pathItems": {
    openapi: "3.1.0",
    info: { title: "path items", version: "1" },
    paths: { "/r": { $ref: "#/components/pathItems/R" } },
    components: { pathItems: { R: ITEM } },
  },
  "3.0.3, another path": {
    openapi: "3.0.3",
    info: { title: "path items", version: "1" },
    paths: { "/origin": ITEM, "/r": { $ref: "#/paths/~1origin" } },
  },
};

for (const [name, spec] of Object.entries(SPECS)) {
  Deno.test(`${name}: the operations of a referenced Path Item are served`, async () => {
    await withSteady(spec, async (s) => {
      assertEquals(s.startupCodes, []);
      const reply = await s.send("GET", "/r", {
        headers: { "X-Tenant": "t" },
      });
      assertEquals(reply.status, 200, reply.body);
      assertEquals(JSON.parse(reply.body), { served: "served" });
    });
  });

  Deno.test(`${name}: requests are checked against the referenced Path Item`, async () => {
    await withSteady(spec, async (s) => {
      const missingHeader = await s.send("GET", "/r");
      assertEquals(missingHeader.status, 400, missingHeader.body);
      assertEquals(
        missingHeader.body.includes("X-Tenant"),
        true,
        missingHeader.body,
      );

      const wrongBody = await s.send("POST", "/r", {
        headers: { "X-Tenant": "t", "Content-Type": "application/json" },
        body: JSON.stringify({ n: "one" }),
      });
      assertEquals(wrongBody.status, 400, wrongBody.body);

      const created = await s.send("POST", "/r", {
        headers: { "X-Tenant": "t", "Content-Type": "application/json" },
        body: JSON.stringify({ n: 1 }),
      });
      assertEquals(created.status, 201, created.body);
      assertEquals(JSON.parse(created.body), { created: "created" });
    });
  });
}

Deno.test("a field beside a Path Item $ref that the referenced one also has: E1007, the referenced one is served", async () => {
  const spec = {
    openapi: "3.1.0",
    info: { title: "path items", version: "1" },
    paths: {
      "/r": {
        $ref: "#/components/pathItems/R",
        get: { responses: { "200": named("beside") } },
        put: { responses: { "200": named("only-beside") } },
      },
    },
    components: {
      pathItems: { R: { get: { responses: { "200": named("served") } } } },
    },
  };
  await withSteady(spec, async (s) => {
    assertEquals(s.startupCodes, ["E1007"]);
    assertEquals(s.startupPointers, ["#/paths/~1r/get"]);
    const get = await s.send("GET", "/r");
    assertEquals(JSON.parse(get.body), { served: "served" });
    const put = await s.send("PUT", "/r");
    assertEquals(JSON.parse(put.body), { "only-beside": "only-beside" });
  });
});

Deno.test("an extension under paths is not a path: not listed, not analyzed", async () => {
  const spec = {
    openapi: "3.1.0",
    info: { title: "path items", version: "1" },
    paths: {
      "x-codegen-contextRoot": "/apis/registry/v2",
      "x-group": { get: { responses: {} } },
      "/a": { get: { responses: { "200": named("a") } } },
    },
  };
  await withSteady(spec, async (s) => {
    assertEquals(s.startupCodes, []);
    const reply = await s.send("GET", "/missing");
    assertEquals(reply.status, 404);
    assertEquals(
      JSON.parse(reply.body).suggestion,
      "Available paths: /a",
    );
  });
});

Deno.test("a key under paths that does not start with / is E1027, and not served", async () => {
  const spec = {
    openapi: "3.1.0",
    info: { title: "path items", version: "1" },
    paths: {
      "users": { get: { responses: { "200": named("u") } } },
      "/a": { get: { responses: { "200": named("a") } } },
    },
  };
  await withSteady(spec, (s) => {
    assertEquals(s.startupCodes, ["E1027"]);
    assertEquals(s.startupPointers, ["#/paths/users"]);
  });
});
