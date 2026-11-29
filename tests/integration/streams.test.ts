/**
 * A streamed response holds what the spec describes and nothing else: each
 * NDJSON line is an item of the item schema, each SSE event's data is one.
 * Built the way the CLI builds the server (`withSteady`).
 */

import { assert, assertEquals } from "@std/assert";
import { type Schema, TreeValidator } from "@steady/json-schema";
import { withSteady } from "../fuzz/harness.ts";

const streamSpec = (mediaType: string, schema: Schema) => ({
  openapi: "3.1.0",
  info: { title: "streams", version: "1" },
  paths: {
    "/s": {
      get: {
        responses: {
          "200": {
            description: "a stream",
            content: { [mediaType]: { schema } },
          },
        },
      },
    },
  },
});

const ITEMS: Schema[] = [
  {
    type: "object",
    required: ["id", "at"],
    properties: {
      id: { type: "integer" },
      at: { type: "string", format: "date-time" },
    },
    additionalProperties: false,
  },
  { type: "string" },
  { type: "array", items: { type: "integer" } },
];

const STREAM = {
  headers: { "X-Steady-Stream-Count": "3", "X-Steady-Stream-Interval-Ms": "0" },
};

function assertValid(value: unknown, schema: Schema): void {
  const result = new TreeValidator({ direction: "response" }).validate(
    value,
    schema,
    "#",
    [],
  );
  assert(
    result.valid,
    `${JSON.stringify(value)} is not valid for ${JSON.stringify(schema)}`,
  );
}

Deno.test("each NDJSON line is an item of the item schema", async () => {
  for (const schema of ITEMS) {
    await withSteady(streamSpec("application/x-ndjson", schema), async (s) => {
      const reply = await s.send("GET", "/s", STREAM);
      assertEquals(reply.status, 200);
      const lines = reply.body.split("\n");
      assertEquals(lines.pop(), "");
      assertEquals(lines.length, 3);
      for (const line of lines) assertValid(JSON.parse(line), schema);
    });
  }
});

Deno.test("each SSE event carries an item of the schema, and there is no other event", async () => {
  for (const schema of ITEMS) {
    await withSteady(streamSpec("text/event-stream", schema), async (s) => {
      const reply = await s.send("GET", "/s", STREAM);
      assertEquals(reply.status, 200);
      const events = reply.body.split("\n\n");
      assertEquals(events.pop(), "");
      assertEquals(events.length, 3);
      events.forEach((event, index) => {
        const [id, type, data, ...rest] = event.split("\n");
        assertEquals([id, type, rest], [`id: ${index}`, "event: message", []]);
        const prefix = "data: ";
        if (data === undefined || !data.startsWith(prefix)) {
          throw new Error(`event without data: ${JSON.stringify(event)}`);
        }
        assertValid(JSON.parse(data.slice(prefix.length)), schema);
      });
    });
  }
});
