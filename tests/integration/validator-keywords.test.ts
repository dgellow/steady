/**
 * The keywords of JSON Schema 2020-12 about which items and properties a
 * value has, in requests, and what each violation is attributed to. Built
 * the way the CLI builds the server (`withSteady`).
 *
 * - A property required by `dependentRequired` is missing: like a missing
 *   required property (E3007), an SDK issue.
 * - A property `unevaluatedProperties: false` does not allow: like one
 *   `additionalProperties: false` does not allow (E3009).
 * - How many items match `contains`, the items after a closed tuple, the
 *   unevaluated items, property names: about what the value contains, so a
 *   content note (E4005, E4002). The request is served.
 */

import { assertEquals } from "@std/assert";
import { type Session, specWithBody, withSteady } from "../fuzz/harness.ts";

async function post(s: Session, body: unknown) {
  const reply = await s.send("POST", "/x", {
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const errors = reply.status === 400
    ? JSON.parse(reply.body).steady.errors
    : [];
  const count = Number(reply.headers.get("x-steady-error-count") ?? "0");
  const reported: { code: string; message: string }[] = [];
  for (let i = 1; i <= count; i++) {
    reported.push({
      code: reply.headers.get(`x-steady-error-${i}-code`) ?? "",
      message: decodeURIComponent(
        reply.headers.get(`x-steady-error-${i}-message`) ?? "",
      ),
    });
  }
  return { status: reply.status, errors, reported };
}

Deno.test("dependentRequired: a missing dependent property is E3007, rejected", async () => {
  const schema = {
    type: "object",
    properties: { card: { type: "string" }, cvv: { type: "string" } },
    dependentRequired: { card: ["cvv"] },
  };
  await withSteady(specWithBody({ schema, components: {} }), async (s) => {
    assertEquals(s.startupCodes, []);
    assertEquals((await post(s, { card: "4111", cvv: "123" })).status, 200);
    assertEquals((await post(s, {})).status, 200);
    const reply = await post(s, { card: "4111" });
    assertEquals(reply.status, 400);
    assertEquals(reply.reported, [{
      code: "E3007",
      message: 'Missing property "cvv", required when "card" is present',
    }]);
  });
});

Deno.test("unevaluatedProperties: false: an unknown property is E3009, a property of an allOf member is known", async () => {
  const schema = {
    allOf: [
      { $ref: "#/components/schemas/Base" },
      { properties: { name: { type: "string" } } },
    ],
    unevaluatedProperties: false,
  };
  const components = {
    Base: { type: "object", properties: { id: { type: "integer" } } },
  };
  await withSteady(specWithBody({ schema, components }), async (s) => {
    assertEquals(s.startupCodes, []);
    assertEquals((await post(s, { id: 1, name: "a" })).status, 200);
    const reply = await post(s, { id: 1, name: "a", nmae: "b" });
    assertEquals(reply.status, 400);
    assertEquals(reply.reported, [{
      code: "E3009",
      message: "Unknown property: nmae",
    }]);
    assertEquals(reply.errors[0].path, "body");
  });
});

Deno.test("unevaluatedProperties: false beside a conditional schema rejects no property", async () => {
  const schema = {
    type: "object",
    properties: { kind: { type: "string" } },
    if: { properties: { kind: { const: "card" } } },
    then: { properties: { number: { type: "string" } } },
    unevaluatedProperties: false,
  };
  await withSteady(specWithBody({ schema, components: {} }), async (s) => {
    assertEquals(s.startupCodes, ["E1024"]);
    const reply = await post(s, { kind: "card", number: "4111" });
    assertEquals(reply.status, 200);
    assertEquals(reply.reported, []);
  });
});

Deno.test("a tuple: items applies after prefixItems, and items: false closes it", async () => {
  const schema = {
    type: "object",
    required: ["point", "row"],
    properties: {
      point: {
        type: "array",
        prefixItems: [{ type: "number" }, { type: "number" }],
        items: false,
      },
      row: {
        type: "array",
        prefixItems: [{ type: "string" }],
        items: { type: "integer" },
      },
    },
  };
  await withSteady(specWithBody({ schema, components: {} }), async (s) => {
    const valid = await post(s, { point: [1, 2], row: ["x", 2, 3] });
    assertEquals(valid.status, 200);
    assertEquals(valid.reported, []);

    const long = await post(s, { point: [1, 2, 3], row: ["x"] });
    assertEquals(long.status, 200);
    assertEquals(long.reported, [{
      code: "E4005",
      message: "Array has 3 items. The schema allows at most 2 (items: false)",
    }]);

    const wrong = await post(s, { point: [1, 2], row: ["x", "y"] });
    assertEquals(wrong.status, 400);
    assertEquals(wrong.errors[0].code, "E3010");
    assertEquals(wrong.errors[0].path, "body.row.1");
  });
});

Deno.test("contains, minContains, maxContains: a content note, served", async () => {
  const schema = {
    type: "object",
    properties: {
      roles: {
        type: "array",
        items: { type: "string" },
        contains: { const: "owner" },
        maxContains: 1,
      },
    },
  };
  await withSteady(specWithBody({ schema, components: {} }), async (s) => {
    assertEquals((await post(s, { roles: ["owner", "viewer"] })).reported, []);
    const none = await post(s, { roles: ["viewer"] });
    assertEquals(none.status, 200);
    assertEquals(none.reported, [{
      code: "E4005",
      message: "Array has 0 items that match contains. At least 1 must",
    }]);
    const two = await post(s, { roles: ["owner", "owner"] });
    assertEquals(two.reported.map((r) => r.code), ["E4005"]);
  });
});

Deno.test("propertyNames: a content note, served", async () => {
  const schema = {
    type: "object",
    propertyNames: { maxLength: 4 },
    additionalProperties: { type: "string" },
  };
  await withSteady(specWithBody({ schema, components: {} }), async (s) => {
    assertEquals((await post(s, { env: "prod" })).reported, []);
    const reply = await post(s, { environment: "prod" });
    assertEquals(reply.status, 200);
    assertEquals(reply.reported, [{
      code: "E4002",
      message:
        'Property name "environment" is not allowed by propertyNames: longer than 4 characters',
    }]);
  });
});

Deno.test("unevaluatedItems: false: a content note, served", async () => {
  const schema = {
    type: "object",
    properties: {
      pair: {
        type: "array",
        prefixItems: [{ type: "string" }, { type: "string" }],
        unevaluatedItems: false,
      },
    },
  };
  await withSteady(specWithBody({ schema, components: {} }), async (s) => {
    assertEquals((await post(s, { pair: ["a", "b"] })).reported, []);
    const reply = await post(s, { pair: ["a", "b", "c"] });
    assertEquals(reply.status, 200);
    assertEquals(reply.reported, [{
      code: "E4002",
      message:
        "Item at 2 is not evaluated by any schema, and unevaluatedItems is false",
    }]);
  });
});
