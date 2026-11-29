/**
 * The README promises deterministic generation for a seed
 * (`--generator-seed`, `X-Steady-Seed`): the same request gets the same
 * body, whenever it is sent.
 */

import { assertEquals } from "@std/assert";
import { delay } from "@std/async/delay";
import { withSteady } from "../fuzz/harness.ts";

Deno.test("the same request gets the same body later, dates included", async () => {
  const spec = {
    openapi: "3.1.0",
    info: { title: "determinism", version: "1" },
    paths: {
      "/d": {
        get: {
          responses: {
            "200": {
              description: "ok",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    required: ["at", "on", "id"],
                    properties: {
                      at: { type: "string", format: "date-time" },
                      on: { type: "string", format: "date" },
                      id: { type: "string", format: "uuid" },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  };
  await withSteady(spec, async (s) => {
    const first = await s.send("GET", "/d");
    await delay(20);
    const second = await s.send("GET", "/d");
    assertEquals(second.body, first.body);
  });
});
