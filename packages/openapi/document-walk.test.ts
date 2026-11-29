import { assertEquals } from "@std/assert";
import { formatFragmentPointer, pathOf } from "@steady/json-pointer";
import { walkDocument } from "./document-walk.ts";

interface Seen {
  references: string[];
  schemas: string[];
  objects: string[];
}

function walk(document: unknown): Seen {
  const seen: Seen = { references: [], schemas: [], objects: [] };
  walkDocument(document, {
    object(_node, kind, at) {
      seen.objects.push(`${kind} ${formatFragmentPointer(pathOf(at))}`);
    },
    reference(ref, to, at) {
      seen.references.push(
        `${formatFragmentPointer(pathOf(at))} -> ${ref} (${to})`,
      );
    },
    schema(_schema, at) {
      seen.schemas.push(formatFragmentPointer(pathOf(at)));
    },
  });
  return seen;
}

/** A value that looks like a reference and like a schema. */
const BAIT = { $ref: "#/nope", properties: { a: { $ref: "#/nope2" } } };

Deno.test("walkDocument: a $ref in literal data is data", () => {
  const seen = walk({
    openapi: "3.1.0",
    info: { title: "t", version: "1", "x-logo": BAIT },
    "x-root": BAIT,
    paths: {
      "/a": {
        "x-path": BAIT,
        post: {
          "x-op": BAIT,
          parameters: [{ name: "q", in: "query", example: BAIT }],
          requestBody: {
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  default: BAIT,
                  enum: [BAIT],
                  const: BAIT,
                  examples: [BAIT],
                  example: BAIT,
                  "x-schema": BAIT,
                },
                example: BAIT,
                examples: { e: { value: BAIT } },
              },
            },
          },
          responses: {
            "200": {
              description: "ok",
              links: { l: { parameters: { p: BAIT }, requestBody: BAIT } },
            },
          },
        },
      },
    },
    components: { examples: { E: { value: BAIT } } },
  });
  assertEquals(seen.references, []);
});

Deno.test("walkDocument: every position that allows a Reference Object", () => {
  const ref = (name: string) => ({ $ref: `#/components/x/${name}` });
  const seen = walk({
    paths: {
      "/a": {
        $ref: "#/components/pathItems/P",
        parameters: [ref("pathParam")],
        get: {
          parameters: [ref("opParam")],
          requestBody: ref("body"),
          responses: {
            "200": ref("response"),
            default: {
              description: "d",
              headers: { H: ref("header") },
              links: { L: ref("link") },
              content: {
                "text/plain": {
                  examples: { E: ref("example") },
                  encoding: { f: { headers: { H2: ref("encodingHeader") } } },
                },
              },
            },
          },
          callbacks: { C: ref("callback") },
        },
      },
    },
    components: {
      responses: { R: ref("cResponse") },
      parameters: { P: ref("cParameter") },
      examples: { E: ref("cExample") },
      requestBodies: { B: ref("cBody") },
      headers: { H: ref("cHeader") },
      securitySchemes: { S: ref("cScheme") },
      links: { L: ref("cLink") },
      callbacks: { C: ref("cCallback") },
    },
  });
  assertEquals(seen.references, [
    "#/paths/~1a -> #/components/pathItems/P (PathItem)",
    "#/paths/~1a/parameters/0 -> #/components/x/pathParam (Parameter)",
    "#/paths/~1a/get/parameters/0 -> #/components/x/opParam (Parameter)",
    "#/paths/~1a/get/requestBody -> #/components/x/body (RequestBody)",
    "#/paths/~1a/get/responses/200 -> #/components/x/response (Response)",
    "#/paths/~1a/get/responses/default/headers/H -> #/components/x/header (Header)",
    "#/paths/~1a/get/responses/default/links/L -> #/components/x/link (Link)",
    "#/paths/~1a/get/responses/default/content/text~1plain/examples/E -> #/components/x/example (Example)",
    "#/paths/~1a/get/responses/default/content/text~1plain/encoding/f/headers/H2 -> #/components/x/encodingHeader (Header)",
    "#/paths/~1a/get/callbacks/C -> #/components/x/callback (Callback)",
    "#/components/responses/R -> #/components/x/cResponse (Response)",
    "#/components/parameters/P -> #/components/x/cParameter (Parameter)",
    "#/components/examples/E -> #/components/x/cExample (Example)",
    "#/components/requestBodies/B -> #/components/x/cBody (RequestBody)",
    "#/components/headers/H -> #/components/x/cHeader (Header)",
    "#/components/securitySchemes/S -> #/components/x/cScheme (SecurityScheme)",
    "#/components/links/L -> #/components/x/cLink (Link)",
    "#/components/callbacks/C -> #/components/x/cCallback (Callback)",
  ]);
});

Deno.test("walkDocument: every schema position, nested schemas included", () => {
  const seen = walk({
    paths: {
      "/a": {
        parameters: [{ name: "p", in: "path", schema: { type: "string" } }],
        get: {
          parameters: [{
            name: "q",
            in: "query",
            content: { "application/json": { schema: { type: "object" } } },
          }],
          requestBody: {
            content: {
              "application/json": {
                schema: { prefixItems: [{}], contains: {} },
              },
            },
          },
          responses: {
            "200": {
              description: "ok",
              headers: { H: { schema: { type: "integer" } } },
            },
          },
          callbacks: {
            C: {
              "{$request.body#/url}": {
                post: {
                  requestBody: {
                    content: { "application/json": { schema: {} } },
                  },
                },
              },
            },
          },
        },
      },
    },
    webhooks: {
      W: {
        parameters: [{ name: "w", in: "header", schema: {} }],
        post: { responses: { "200": { description: "ok" } } },
      },
    },
    components: {
      schemas: { S: { properties: { a: {} } }, B: true },
      parameters: { P: { name: "p", in: "query", schema: {} } },
      headers: { H: { schema: {} } },
      pathItems: {
        PI: { get: { parameters: [{ name: "x", in: "query", schema: {} }] } },
      },
    },
  });
  assertEquals(seen.schemas, [
    "#/paths/~1a/parameters/0/schema",
    "#/paths/~1a/get/parameters/0/content/application~1json/schema",
    "#/paths/~1a/get/requestBody/content/application~1json/schema",
    "#/paths/~1a/get/requestBody/content/application~1json/schema/prefixItems/0",
    "#/paths/~1a/get/requestBody/content/application~1json/schema/contains",
    "#/paths/~1a/get/responses/200/headers/H/schema",
    "#/paths/~1a/get/callbacks/C/{$request.body#~1url}/post/requestBody/content/application~1json/schema",
    "#/webhooks/W/parameters/0/schema",
    "#/components/schemas/S",
    "#/components/schemas/S/properties/a",
    "#/components/parameters/P/schema",
    "#/components/headers/H/schema",
    "#/components/pathItems/PI/get/parameters/0/schema",
  ]);
});

Deno.test("walkDocument: a $ref inside a schema is a reference to a schema", () => {
  const seen = walk({
    components: {
      schemas: {
        A: { $ref: "#/components/schemas/B" },
        C: { properties: { d: { $ref: "#/components/schemas/D" } } },
      },
    },
  });
  assertEquals(seen.references, [
    "#/components/schemas/A -> #/components/schemas/B (Schema)",
    "#/components/schemas/C/properties/d -> #/components/schemas/D (Schema)",
  ]);
});

Deno.test("walkDocument: a Reference Object is not walked as the object it stands for", () => {
  const seen = walk({
    paths: {
      "/a": {
        get: {
          requestBody: {
            $ref: "#/components/requestBodies/B",
            content: { "application/json": { schema: {} } },
          },
        },
      },
    },
  });
  assertEquals(seen.references, [
    "#/paths/~1a/get/requestBody -> #/components/requestBodies/B (RequestBody)",
  ]);
  assertEquals(seen.schemas, []);
});

Deno.test("walkDocument: objects are visited with their kind", () => {
  const seen = walk({
    paths: { "/a": { get: { responses: { "200": { description: "ok" } } } } },
  });
  assertEquals(seen.objects, [
    "OpenAPI #",
    "Paths #/paths",
    "PathItem #/paths/~1a",
    "Operation #/paths/~1a/get",
    "Responses #/paths/~1a/get/responses",
    "Response #/paths/~1a/get/responses/200",
  ]);
});

Deno.test("walkDocument: values of the wrong type are skipped", () => {
  const seen = walk({
    paths: {
      "/a": null,
      "/b": { get: 5, parameters: { $ref: "#/x" } },
      "/c": { post: { requestBody: { $ref: 5 }, responses: [] } },
    },
    components: { schemas: 5, parameters: { P: "x" } },
  });
  assertEquals(seen.references, []);
  assertEquals(seen.schemas, []);
  assertEquals(seen.objects, [
    "OpenAPI #",
    "Paths #/paths",
    "PathItem #/paths/~1b",
    "PathItem #/paths/~1c",
    "Operation #/paths/~1c/post",
    "Components #/components",
  ]);
});

Deno.test("walkDocument: depth does not use the call stack", () => {
  let schema: Record<string, unknown> = {};
  const root = schema;
  for (let i = 0; i < 100_000; i++) {
    const next = {};
    schema.items = next;
    schema = next;
  }
  let count = 0;
  walkDocument({ components: { schemas: { Deep: root } } }, {
    schema() {
      count++;
    },
  });
  assertEquals(count, 100_001);
});

Deno.test("walkDocument: in 3.0 a schema with $ref is a Reference Object, the rest is ignored", () => {
  const schemas = {
    A: {
      $ref: "#/components/schemas/B",
      properties: { c: { $ref: "#/components/schemas/C" } },
    },
  };
  const v30 = walk({ openapi: "3.0.3", components: { schemas } });
  assertEquals(v30.references, [
    "#/components/schemas/A -> #/components/schemas/B (Schema)",
  ]);
  assertEquals(v30.schemas, []);

  const v31 = walk({ openapi: "3.1.0", components: { schemas } });
  assertEquals(v31.references, [
    "#/components/schemas/A -> #/components/schemas/B (Schema)",
    "#/components/schemas/A/properties/c -> #/components/schemas/C (Schema)",
  ]);
  assertEquals(v31.schemas, [
    "#/components/schemas/A",
    "#/components/schemas/A/properties/c",
  ]);
});
