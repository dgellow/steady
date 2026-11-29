/**
 * The allOf + additionalProperties pitfall: a member of an allOf with
 * `additionalProperties: false` sees only its own `properties`, so the
 * properties of its sibling members are "additional" to it. The request
 * is invalid against the schema as written, and the mistake is the
 * spec's: Steady attributes those E3009s to the spec and serves the
 * request. A property no member evaluates stays an SDK issue. Built the
 * way the CLI builds the server (`withSteady`).
 */

import { assertEquals } from "@std/assert";
import { type Session, specWithBody, withSteady } from "../fuzz/harness.ts";

const CLOSED = {
  type: "object",
  properties: { b: { type: "string" } },
  additionalProperties: false,
};

async function post(s: Session, body: unknown) {
  const reply = await s.send("POST", "/x", {
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const count = Number(reply.headers.get("x-steady-error-count") ?? "0");
  const messages: string[] = [];
  for (let i = 1; i <= count; i++) {
    messages.push(
      decodeURIComponent(
        reply.headers.get(`x-steady-error-${i}-message`) ?? "",
      ),
    );
  }
  const errors: { message: string; category: string }[] = reply.status === 400
    ? JSON.parse(reply.body).steady.errors
    : [];
  return {
    status: reply.status,
    valid: reply.headers.get("x-steady-request-valid"),
    messages,
    categories: errors.map((e) => `${e.category}: ${e.message}`),
  };
}

const BEHIND_REF = {
  schema: { allOf: [{ $ref: "#/components/schemas/Base" }, CLOSED] },
  components: {
    Base: { type: "object", properties: { a: { type: "string" } } },
  },
};

const SPECS: Record<string, Parameters<typeof specWithBody>[0]> = {
  "inline members": {
    schema: {
      allOf: [
        { type: "object", properties: { a: { type: "string" } } },
        CLOSED,
      ],
    },
    components: {},
  },
  "a member behind $ref": BEHIND_REF,
  "a member of a nested allOf": {
    schema: {
      allOf: [{ allOf: [{ $ref: "#/components/schemas/Base" }] }, CLOSED],
    },
    components: {
      Base: { type: "object", properties: { a: { type: "string" } } },
    },
  },
};

for (const [name, parts] of Object.entries(SPECS)) {
  Deno.test(`${name}: a property of a sibling member is the spec's E3009, served`, async () => {
    await withSteady(specWithBody(parts), async (s) => {
      const reply = await post(s, { a: "x", b: "y" });
      assertEquals(reply.status, 200);
      assertEquals(reply.valid, "true");
      assertEquals(reply.messages, ["Unknown property: a"]);
    });
  });
}

Deno.test("unevaluatedProperties: false in a member does not see its siblings either", async () => {
  const parts = {
    schema: {
      allOf: [
        { $ref: "#/components/schemas/Base" },
        {
          type: "object",
          properties: { b: { type: "string" } },
          unevaluatedProperties: false,
        },
      ],
    },
    components: {
      Base: { type: "object", properties: { a: { type: "string" } } },
    },
  };
  await withSteady(specWithBody(parts), async (s) => {
    const reply = await post(s, { a: "x", b: "y" });
    assertEquals(reply.status, 200);
    assertEquals(reply.valid, "true");
    assertEquals(reply.messages, ["Unknown property: a"]);
  });
});

Deno.test("a property no member evaluates is still an SDK issue", async () => {
  await withSteady(specWithBody(BEHIND_REF), async (s) => {
    const reply = await post(s, { a: "x", b: "y", zz: 1 });
    assertEquals(reply.status, 400);
    assertEquals(reply.valid, "false");
    assertEquals(reply.categories, [
      "spec-issue: Unknown property: a",
      "sdk-issue: Unknown property: zz",
    ]);
  });
});
