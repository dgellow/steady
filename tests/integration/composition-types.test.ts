/**
 * A oneOf or anyOf whose variants all fail. When no variant accepts the
 * JSON type of the value, the request is wrong whichever variant was
 * meant: types are structural, the SDK's responsibility (vision, "the
 * model"). Which variant was meant stays ambiguous (E3012) only when
 * several accept the type. `null` stays as it was: null for a
 * non-nullable value is context-dependent (E5001).
 */

import { assertEquals } from "@std/assert";
import { type Session, withSteady } from "../fuzz/harness.ts";

const EXPR = {
  anyOf: [
    { type: "number" },
    {
      type: "object",
      properties: {
        op: { const: "neg" },
        of: { $ref: "#/components/schemas/Expr" },
      },
      required: ["op", "of"],
    },
    {
      type: "object",
      properties: {
        op: { const: "add" },
        args: { type: "array", items: { $ref: "#/components/schemas/Expr" } },
      },
      required: ["op", "args"],
    },
  ],
};

const spec = (schema: unknown, schemas: Record<string, unknown> = {}) => ({
  openapi: "3.1.0",
  info: { title: "composition", version: "1" },
  paths: {
    "/e": {
      post: {
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["v"],
                properties: { v: schema },
              },
            },
          },
        },
        responses: { "200": { description: "ok" } },
      },
    },
  },
  components: { schemas },
});

async function post(s: Session, value: unknown) {
  const reply = await s.send("POST", "/e", {
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ v: value }),
  });
  const body = reply.status === 400 ? JSON.parse(reply.body) : null;
  return {
    status: reply.status,
    valid: reply.headers.get("x-steady-request-valid"),
    errors: body?.steady?.errors ?? [],
  };
}

Deno.test("no variant accepts the type: a structural error, rejected", async () => {
  await withSteady(spec(EXPR, { Expr: EXPR }), async (s) => {
    const top = await post(s, "notanexpr");
    assertEquals(top.status, 400);
    assertEquals(top.valid, "false");
    assertEquals(top.errors.map((e: { code: string }) => e.code), ["E3008"]);
    assertEquals(top.errors[0].path, "body.v");
    assertEquals(
      top.errors[0].message,
      "Expected type number or object, got string",
    );

    const nested = await post(s, {
      op: "add",
      args: [1, { op: "neg", of: "x" }],
    });
    assertEquals(nested.status, 400);
    assertEquals(nested.errors[0].path, "body.v.args.1.of");
  });
});

Deno.test("oneOf of two types, a value of a third", async () => {
  await withSteady(
    spec({ oneOf: [{ type: "string" }, { type: "integer" }] }),
    async (s) => {
      const reply = await post(s, true);
      assertEquals(reply.status, 400);
      assertEquals(reply.errors[0].code, "E3008");
      assertEquals(
        reply.errors[0].message,
        "Expected type string or integer, got boolean",
      );
      assertEquals((await post(s, 5)).status, 200);
      assertEquals((await post(s, "five")).status, 200);
    },
  );
});

Deno.test("null that no variant accepts is not rejected", async () => {
  await withSteady(
    spec({ oneOf: [{ type: "string" }, { type: "integer" }] }),
    async (s) => {
      const reply = await post(s, null);
      assertEquals(reply.status, 200);
    },
  );
});

Deno.test("several variants accept the type: still ambiguous, served", async () => {
  const schema = {
    oneOf: [
      {
        type: "object",
        required: ["a"],
        properties: { a: { type: "string" } },
      },
      {
        type: "object",
        required: ["b"],
        properties: { b: { type: "string" } },
      },
    ],
  };
  await withSteady(spec(schema), async (s) => {
    const reply = await post(s, { c: 1 });
    assertEquals(reply.status, 200);
    assertEquals(reply.valid, "true");
  });
});
