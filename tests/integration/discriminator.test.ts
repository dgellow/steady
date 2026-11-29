/**
 * A discriminator says which variant of a oneOf or anyOf a request was
 * meant for (OpenAPI 3.0.4 and 3.1.1, Discriminator Object): the value is
 * the name of a component schema, unless `mapping` has an entry for it.
 * When the composition fails, the diagnostics are those of the variant the
 * value names; E3011 only when it names none. Built the way the CLI builds
 * the server (`withSteady`).
 */

import { assertEquals } from "@std/assert";
import { type Session, specWithBody, withSteady } from "../fuzz/harness.ts";

const pet = (sound: string) => ({
  type: "object",
  required: ["petType", sound],
  properties: { petType: { type: "string" }, [sound]: { type: "integer" } },
});
const PETS = { Cat: pet("meow"), Dog: pet("bark") };
const REFS = [
  { $ref: "#/components/schemas/Cat" },
  { $ref: "#/components/schemas/Dog" },
];

interface Reported {
  code: string;
  category: string;
  path: string;
  message: string;
  expected?: unknown;
}

async function post(s: Session, body: unknown) {
  const reply = await s.send("POST", "/x", {
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const errors: Reported[] = reply.status === 400
    ? JSON.parse(reply.body).steady.errors
    : [];
  return {
    status: reply.status,
    errors: errors.map((e) => `${e.code} ${e.category} ${e.path} ${e.message}`),
    expected: errors.map((e) => e.expected),
  };
}

for (const keyword of ["oneOf", "anyOf"]) {
  Deno.test(`${keyword}: the value names a component schema; the errors are that variant's`, async () => {
    const schema = {
      [keyword]: REFS,
      discriminator: { propertyName: "petType" },
    };
    await withSteady(
      specWithBody({ schema, components: PETS }),
      async (s) => {
        assertEquals((await post(s, { petType: "Cat", meow: 1 })).status, 200);
        const wrong = await post(s, { petType: "Cat", meow: "loud" });
        assertEquals(wrong.status, 400);
        assertEquals(wrong.errors, [
          "E3008 sdk-issue body.meow Expected type integer, got string",
        ]);

        const unknown = await post(s, { petType: "Cow", moo: 1 });
        assertEquals(unknown.status, 400);
        assertEquals(unknown.errors, [
          'E3011 sdk-issue body.petType Invalid discriminator value "Cow" for property "petType"',
        ]);
        assertEquals(unknown.expected, [["Cat", "Dog"]]);
      },
    );
  });
}

Deno.test("mapping: an entry names a schema, and a value without one is still a component name", async () => {
  const schema = {
    oneOf: REFS,
    discriminator: {
      propertyName: "petType",
      mapping: { cat: "Cat", dog: "#/components/schemas/Dog" },
    },
  };
  await withSteady(specWithBody({ schema, components: PETS }), async (s) => {
    for (const petType of ["cat", "Cat"]) {
      const reply = await post(s, { petType, meow: "loud" });
      assertEquals(reply.errors, [
        "E3008 sdk-issue body.meow Expected type integer, got string",
      ]);
    }
    const dog = await post(s, { petType: "dog", bark: "woof" });
    assertEquals(dog.errors, [
      "E3008 sdk-issue body.bark Expected type integer, got string",
    ]);
    const unknown = await post(s, { petType: "cow" });
    assertEquals(unknown.expected, [["cat", "Cat", "dog", "Dog"]]);
  });
});

Deno.test("inline variants are told apart by their const", async () => {
  const schema = {
    oneOf: [
      {
        type: "object",
        required: ["type"],
        properties: { type: { const: "card" }, number: { type: "string" } },
      },
      {
        type: "object",
        required: ["type"],
        properties: { type: { const: "bank" }, iban: { type: "string" } },
      },
    ],
    discriminator: { propertyName: "type" },
  };
  await withSteady(specWithBody({ schema, components: {} }), async (s) => {
    const wrong = await post(s, { type: "card", number: 5 });
    assertEquals(wrong.errors, [
      "E3008 sdk-issue body.number Expected type string, got number",
    ]);
    const unknown = await post(s, { type: "crypto" });
    assertEquals(unknown.errors, [
      'E3011 sdk-issue body.type Invalid discriminator value "crypto" for property "type"',
    ]);
    assertEquals(unknown.expected, [["card", "bank"]]);
  });
});

Deno.test("the variant the value names fails for the spec's reason: the request is served", async () => {
  // As json2video.com's POST /movies: the variant is an allOf whose second
  // member closes the object without seeing the first (SAM-995).
  const components = {
    video: {
      allOf: [
        {
          type: "object",
          required: ["type"],
          additionalProperties: false,
          properties: { type: { enum: ["video"] }, src: { type: "string" } },
        },
        {
          type: "object",
          additionalProperties: false,
          properties: { loop: { type: "integer" } },
        },
      ],
    },
    image: {
      type: "object",
      required: ["type"],
      properties: { type: { enum: ["image"] } },
    },
  };
  const schema = {
    oneOf: [
      { $ref: "#/components/schemas/video" },
      { $ref: "#/components/schemas/image" },
    ],
    discriminator: { propertyName: "type" },
  };
  await withSteady(specWithBody({ schema, components }), async (s) => {
    const reply = await post(s, { type: "video", src: "a.mp4" });
    assertEquals(reply.status, 200);
  });
});

Deno.test("an absent discriminating property is not reported from the discriminator", async () => {
  const schema = {
    oneOf: REFS,
    discriminator: { propertyName: "petType" },
  };
  await withSteady(specWithBody({ schema, components: PETS }), async (s) => {
    const reply = await post(s, { meow: 1 });
    assertEquals(reply.status, 400);
    assertEquals(
      reply.errors.some((e) => e.includes("discriminator")),
      false,
      reply.errors.join("\n"),
    );
  });
});
