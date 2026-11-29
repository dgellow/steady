/**
 * Parameter serialization, checked against the Style Examples table of the
 * Parameter Object as OpenAPI 3.1.1 and 3.0.4 give it. They correct the
 * label cells with explode false of 3.0.3 and 3.1.0 (".blue.black.brown")
 * to RFC 6570 (".blue,black,brown"), and tooling does not consider the
 * patch version ("making no distinction between 3.1.0 and 3.1.1"). Each
 * row is a style, an explode value and the serialization of
 *
 *   string  color = "blue"
 *   array   color = ["blue", "black", "brown"]
 *   object  color = { "R": 100, "G": 200, "B": 150 }
 *
 * The parameter's schema has a `const` of that value, so a request passes
 * only when Steady reads the value exactly as the table writes it. Built
 * the way the CLI builds the server (`withSteady`).
 */

import { assertEquals } from "@std/assert";
import { withSteady } from "../fuzz/harness.ts";

type Location = "path" | "query" | "header" | "cookie";
type Kind = "string" | "array" | "object";

const VALUES: Record<Kind, unknown> = {
  string: "blue",
  array: ["blue", "black", "brown"],
  object: { R: 100, G: 200, B: 150 },
};

const SCHEMAS: Record<Kind, Record<string, unknown>> = {
  string: { type: "string", const: VALUES.string },
  array: { type: "array", items: { type: "string" }, const: VALUES.array },
  object: {
    type: "object",
    required: ["R", "G", "B"],
    properties: {
      R: { type: "integer" },
      G: { type: "integer" },
      B: { type: "integer" },
    },
    const: VALUES.object,
  },
};

interface Row {
  style: string;
  explode: boolean;
  kind: Kind;
  /** The cell of the table. */
  serialized: string;
  in: Location[];
}

/** The Style Examples table, cell by cell ("n/a" cells left out). */
const TABLE: Row[] = [
  // matrix: path
  ...cells("matrix", false, ["path"], {
    string: ";color=blue",
    array: ";color=blue,black,brown",
    object: ";color=R,100,G,200,B,150",
  }),
  ...cells("matrix", true, ["path"], {
    string: ";color=blue",
    array: ";color=blue;color=black;color=brown",
    object: ";R=100;G=200;B=150",
  }),
  // label: path
  ...cells("label", false, ["path"], {
    string: ".blue",
    array: ".blue,black,brown",
    object: ".R,100,G,200,B,150",
  }),
  ...cells("label", true, ["path"], {
    string: ".blue",
    array: ".blue.black.brown",
    object: ".R=100.G=200.B=150",
  }),
  // form: query; cookie, for the one cell OpenAPI defines there. Appendix
  // D (3.1.1, 3.0.4): form style in a cookie "is ambiguous for a single
  // value, and incorrect for multiple values", and whether the single
  // value carries RFC 6570's "?" is implementation-defined. The table's
  // own examples have none, as the Cookie header does.
  ...cells("form", false, ["cookie"], { string: "color=blue" }),
  ...cells("form", true, ["cookie"], { string: "color=blue" }),
  ...cells("form", false, ["query"], {
    string: "color=blue",
    array: "color=blue,black,brown",
    object: "color=R,100,G,200,B,150",
  }),
  ...cells("form", true, ["query"], {
    string: "color=blue",
    array: "color=blue&color=black&color=brown",
    object: "R=100&G=200&B=150",
  }),
  // simple: path, header
  ...cells("simple", false, ["path", "header"], {
    string: "blue",
    array: "blue,black,brown",
    object: "R,100,G,200,B,150",
  }),
  ...cells("simple", true, ["path", "header"], {
    string: "blue",
    array: "blue,black,brown",
    object: "R=100,G=200,B=150",
  }),
  // spaceDelimited, pipeDelimited: query (objects since 3.1.0)
  ...cells("spaceDelimited", false, ["query"], {
    array: "color=blue%20black%20brown",
    object: "color=R%20100%20G%20200%20B%20150",
  }),
  ...cells("pipeDelimited", false, ["query"], {
    array: "color=blue%7Cblack%7Cbrown",
    object: "color=R%7C100%7CG%7C200%7CB%7C150",
  }),
  // deepObject: query
  ...cells("deepObject", true, ["query"], {
    object: "color%5BR%5D=100&color%5BG%5D=200&color%5BB%5D=150",
  }),
];

function cells(
  style: string,
  explode: boolean,
  locations: Location[],
  serialized: Partial<Record<Kind, string>>,
): Row[] {
  const rows: Row[] = [];
  for (const kind of ["string", "array", "object"] as const) {
    const cell = serialized[kind];
    if (cell !== undefined) {
      rows.push({ style, explode, kind, serialized: cell, in: locations });
    }
  }
  return rows;
}

/** A spec with one operation and one parameter `color`. */
function specFor(row: Row, location: Location) {
  return {
    openapi: "3.1.0",
    info: { title: "styles", version: "1" },
    paths: {
      [location === "path" ? "/p/{color}" : "/p"]: {
        get: {
          parameters: [{
            name: "color",
            in: location,
            required: true,
            style: row.style,
            explode: row.explode,
            schema: SCHEMAS[row.kind],
          }],
          responses: { "200": { description: "ok" } },
        },
      },
    },
  };
}

/** The request that carries the table's serialization at `location`. */
function requestFor(
  row: Row,
  location: Location,
): { path: string; headers: Record<string, string> } {
  switch (location) {
    case "path":
      return { path: `/p/${row.serialized}`, headers: {} };
    case "query":
      return { path: `/p?${row.serialized}`, headers: {} };
    case "header":
      return { path: "/p", headers: { color: row.serialized } };
    case "cookie":
      return { path: "/p", headers: { cookie: row.serialized } };
  }
}

for (const row of TABLE) {
  for (const location of row.in) {
    const name =
      `${location} ${row.style} explode=${row.explode} ${row.kind}: ${row.serialized}`;
    Deno.test(name, async () => {
      await withSteady(specFor(row, location), async (s) => {
        const { path, headers } = requestFor(row, location);
        const reply = await s.send("GET", path, { headers });
        assertEquals(reply.status, 200, reply.body);
        assertEquals(reply.headers.get("x-steady-error-count"), "0");
      });
    });
  }
}

Deno.test("path: a delimiter inside a value is percent-encoded, and is not a delimiter", async () => {
  const cases: [string, boolean, string, unknown][] = [
    ["simple", false, "a%2Cb,c", ["a,b", "c"]],
    ["label", true, ".a%2Eb.c", ["a.b", "c"]],
    ["matrix", true, ";color=a%3Bb;color=c", ["a;b", "c"]],
    ["simple", false, "hello%20world", "hello world"],
  ];
  for (const [style, explode, segment, value] of cases) {
    const schema = Array.isArray(value)
      ? { type: "array", items: { type: "string" }, const: value }
      : { type: "string", const: value };
    const spec = {
      openapi: "3.1.0",
      info: { title: "styles", version: "1" },
      paths: {
        "/p/{color}": {
          get: {
            parameters: [{
              name: "color",
              in: "path",
              required: true,
              style,
              explode,
              schema,
            }],
            responses: { "200": { description: "ok" } },
          },
        },
      },
    };
    await withSteady(spec, async (s) => {
      const reply = await s.send("GET", `/p/${segment}`);
      assertEquals(reply.status, 200, `${segment}: ${reply.body}`);
    });
  }
});

Deno.test("path: a label or matrix value without its prefix is E3014", async () => {
  for (const [style, segment] of [["label", "blue"], ["matrix", "blue"]]) {
    const spec = {
      openapi: "3.1.0",
      info: { title: "styles", version: "1" },
      paths: {
        "/p/{color}": {
          get: {
            parameters: [{
              name: "color",
              in: "path",
              required: true,
              style,
              schema: { type: "string" },
            }],
            responses: { "200": { description: "ok" } },
          },
        },
      },
    };
    await withSteady(spec, async (s) => {
      const reply = await s.send("GET", `/p/${segment}`);
      assertEquals(reply.status, 400, reply.body);
      assertEquals(
        JSON.parse(reply.body).steady.errors[0].code,
        "E3014",
        reply.body,
      );
    });
  }
});

Deno.test("a style OpenAPI does not define for the location is E1028, and read in the default style", async () => {
  const param = (name: string, location: Location, style: string) => ({
    name,
    in: location,
    required: true,
    style,
    schema: { type: "array", items: { type: "string" } },
  });
  const spec = {
    openapi: "3.1.0",
    info: { title: "styles", version: "1" },
    paths: {
      "/p/{a}": {
        get: {
          parameters: [
            param("a", "path", "form"),
            param("b", "query", "simple"),
            param("c", "header", "form"),
            param("d", "cookie", "simple"),
            param("e", "query", "pipeDelimited"),
          ],
          responses: { "200": { description: "ok" } },
        },
      },
    },
  };
  await withSteady(spec, async (s) => {
    assertEquals(s.startupCodes, ["E1028", "E1028", "E1028", "E1028"]);
    assertEquals(s.startupPointers, [
      "#/paths/~1p~1{a}/get/parameters/0/style",
      "#/paths/~1p~1{a}/get/parameters/1/style",
      "#/paths/~1p~1{a}/get/parameters/2/style",
      "#/paths/~1p~1{a}/get/parameters/3/style",
    ]);
    const reply = await s.send("GET", "/p/x,y?b=1&b=2&e=3%7C4", {
      headers: { c: "5,6", cookie: "d=7" },
    });
    assertEquals(reply.status, 200, reply.body);
  });
});
