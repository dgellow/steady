/**
 * The body of a response in the media type it is sent as. Built the way
 * the CLI builds the server (`withSteady`).
 *
 * - With no Accept header any media type is acceptable (RFC 9110, section
 *   12.5.1), and among types the client weighs alike Steady takes one it
 *   can write a structured value in: JSON, then YAML. The order of a
 *   `content` map means nothing in OpenAPI.
 * - A structured value under a media type Steady cannot write is sent as
 *   JSON text and marked (`X-Steady-Response-Warning: serialized-as-json`),
 *   never as "[object Object]". The startup analysis notes it (E1029).
 */

import { assert, assertEquals } from "@std/assert";
import { parse as parseYaml } from "@std/yaml";
import { type Session, withSteady } from "../fuzz/harness.ts";

const SCHEMA = {
  type: "object",
  required: ["id"],
  properties: { id: { const: 7 } },
};

const spec = {
  openapi: "3.1.0",
  info: { title: "media types", version: "1" },
  paths: {
    "/both": {
      get: {
        responses: {
          "200": {
            description: "ok",
            content: {
              "text/plain": { schema: SCHEMA },
              "application/xml": { schema: SCHEMA },
              "application/json": { schema: SCHEMA },
            },
          },
        },
      },
    },
    "/yaml": {
      get: {
        responses: {
          "200": {
            description: "ok",
            content: { "application/yaml": { schema: SCHEMA } },
          },
        },
      },
    },
    "/range": {
      get: {
        responses: {
          "200": {
            description: "ok",
            content: { "*/*": { schema: SCHEMA } },
          },
        },
      },
    },
    "/text": {
      get: {
        responses: {
          "200": {
            description: "ok",
            content: {
              "text/plain": { schema: { type: "string", const: "hi" } },
            },
          },
        },
      },
    },
  },
};

async function get(
  s: Session,
  path: string,
  accept?: string,
) {
  const reply = await s.send("GET", path, {
    headers: accept === undefined ? {} : { Accept: accept },
  });
  return {
    status: reply.status,
    type: reply.headers.get("content-type"),
    warning: reply.headers.get("x-steady-response-warning"),
    body: reply.body,
  };
}

Deno.test("no Accept, or */*: the JSON one of the media types the spec offers", async () => {
  await withSteady(spec, async (s) => {
    for (const accept of [undefined, "*/*", "text/plain, application/json"]) {
      const reply = await get(s, "/both", accept);
      assertEquals(reply.type, "application/json", String(accept));
      assertEquals(JSON.parse(reply.body), { id: 7 });
      assertEquals(reply.warning, null);
    }
  });
});

Deno.test("a structured value for a media type Steady cannot write is JSON text, marked", async () => {
  await withSteady(spec, async (s) => {
    for (const accept of ["text/plain", "application/xml"]) {
      const reply = await get(s, "/both", accept);
      assertEquals(reply.status, 200);
      assertEquals(reply.type, accept);
      assertEquals(JSON.parse(reply.body), { id: 7 });
      assertEquals(reply.warning, "serialized-as-json");
      assert(!reply.body.includes("[object Object]"));
    }
  });
});

Deno.test("a content key that is a range is answered in a concrete type", async () => {
  await withSteady(spec, async (s) => {
    for (const accept of [undefined, "*/*"]) {
      const reply = await get(s, "/range", accept);
      assertEquals(reply.type, "application/json", String(accept));
      assertEquals(JSON.parse(reply.body), { id: 7 });
      assertEquals(reply.warning, null);
    }
    const asked = await get(s, "/range", "text/plain");
    assertEquals(asked.type, "text/plain");
    assertEquals(asked.warning, "serialized-as-json");
  });
});

Deno.test("YAML media types get YAML, a string gets itself", async () => {
  await withSteady(spec, async (s) => {
    const yaml = await get(s, "/yaml");
    assertEquals(yaml.type, "application/yaml");
    assertEquals(parseYaml(yaml.body), { id: 7 });
    assertEquals(yaml.warning, null);

    const text = await get(s, "/text");
    assertEquals(text.body, "hi");
    assertEquals(text.warning, null);
  });
});

Deno.test("startup: E1029 names each media type a structured body cannot be written in", async () => {
  await withSteady(spec, (s) => {
    assertEquals(s.startupCodes, ["E1029", "E1029"]);
    assertEquals(s.startupMessages, [
      "The spec declares an object or array body for application/xml in 1 response. Steady sends it as JSON text",
      "The spec declares an object or array body for text/plain in 1 response. Steady sends it as JSON text",
    ]);
  });
});

Deno.test("XML: written as the XML Object describes when the schema names the root", async () => {
  const xmlSpec = {
    openapi: "3.1.0",
    info: { title: "xml", version: "1" },
    paths: {
      "/pet": {
        get: {
          responses: {
            "200": {
              description: "ok",
              content: {
                "application/xml": {
                  schema: { $ref: "#/components/schemas/Pet" },
                },
              },
            },
          },
        },
      },
      "/inline": {
        get: {
          responses: {
            "200": {
              description: "ok",
              content: { "application/xml": { schema: SCHEMA } },
            },
          },
        },
      },
    },
    components: {
      schemas: {
        Pet: {
          type: "object",
          required: ["id", "name", "tags"],
          properties: {
            id: { const: 7, xml: { attribute: true } },
            name: { const: "Rex" },
            tags: {
              type: "array",
              items: { const: "good", xml: { name: "tag" } },
              xml: { wrapped: true },
            },
          },
        },
      },
    },
  };
  await withSteady(xmlSpec, async (s) => {
    // Only the inline root, which has no name, is noted.
    assertEquals(s.startupCodes, ["E1029"]);
    const pet = await get(s, "/pet");
    assertEquals(pet.type, "application/xml");
    assertEquals(pet.warning, null);
    assertEquals(
      pet.body,
      '<Pet id="7">\n  <name>Rex</name>\n  <tags>\n    <tag>good</tag>\n  </tags>\n</Pet>\n',
    );
    const inline = await get(s, "/inline");
    assertEquals(inline.warning, "serialized-as-json");
    assertEquals(JSON.parse(inline.body), { id: 7 });
  });
});
