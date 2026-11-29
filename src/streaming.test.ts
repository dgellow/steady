/**
 * Tests for streaming response generator (NDJSON and SSE)
 */

import { assertEquals, assertStringIncludes } from "@std/assert";
import { delay } from "@std/async/delay";
import type { Schema } from "@steady/json-schema";
import {
  createStreamingResponse,
  getStreamFormat,
  isNDJSONExample,
  isSSEEventSequence,
  isStreamingContentType,
  parseNDJSONExample,
  parseStreamingOptions,
} from "./streaming.ts";
import { SchemaRegistry } from "@steady/json-schema";

/** The whole body of a stream, as text. */
function readAll(stream: ReadableStream<Uint8Array>): Promise<string> {
  return new Response(stream).text();
}

Deno.test("isStreamingContentType: recognizes NDJSON content types", () => {
  assertEquals(isStreamingContentType("application/x-ndjson"), true);
  assertEquals(isStreamingContentType("application/ndjson"), true);
  assertEquals(isStreamingContentType("application/jsonl"), true);
  assertEquals(isStreamingContentType("application/x-jsonl"), true);
  assertEquals(isStreamingContentType("application/jsonlines"), true);
  assertEquals(isStreamingContentType("application/x-jsonlines"), true);
  assertEquals(isStreamingContentType("application/json-lines"), true);
  assertEquals(isStreamingContentType("application/x-ldjson"), true);
  assertEquals(isStreamingContentType("application/json-seq"), true);
  assertEquals(isStreamingContentType("text/x-ndjson"), true);
});

Deno.test("isStreamingContentType: recognizes SSE content type", () => {
  assertEquals(isStreamingContentType("text/event-stream"), true);
});

Deno.test("isStreamingContentType: rejects non-streaming types", () => {
  assertEquals(isStreamingContentType("application/json"), false);
  assertEquals(isStreamingContentType("text/plain"), false);
  assertEquals(isStreamingContentType("text/html"), false);
});

Deno.test("isStreamingContentType: handles content type with parameters", () => {
  assertEquals(
    isStreamingContentType("application/x-ndjson; charset=utf-8"),
    true,
  );
  assertEquals(
    isStreamingContentType("text/event-stream; charset=utf-8"),
    true,
  );
});

Deno.test("isStreamingContentType: is case insensitive", () => {
  assertEquals(isStreamingContentType("APPLICATION/X-NDJSON"), true);
  assertEquals(isStreamingContentType("Text/Event-Stream"), true);
});

Deno.test("getStreamFormat: returns ndjson for NDJSON types", () => {
  assertEquals(getStreamFormat("application/x-ndjson"), "ndjson");
  assertEquals(getStreamFormat("application/ndjson"), "ndjson");
  assertEquals(getStreamFormat("application/jsonl"), "ndjson");
  assertEquals(getStreamFormat("application/x-jsonl"), "ndjson");
  assertEquals(getStreamFormat("application/jsonlines"), "ndjson");
  assertEquals(getStreamFormat("application/x-jsonlines"), "ndjson");
  assertEquals(getStreamFormat("application/json-lines"), "ndjson");
  assertEquals(getStreamFormat("application/x-ldjson"), "ndjson");
  assertEquals(getStreamFormat("application/json-seq"), "ndjson");
  assertEquals(getStreamFormat("text/x-ndjson"), "ndjson");
});

Deno.test("getStreamFormat: returns sse for SSE type", () => {
  assertEquals(getStreamFormat("text/event-stream"), "sse");
});

Deno.test("getStreamFormat: returns null for non-streaming types", () => {
  assertEquals(getStreamFormat("application/json"), null);
  assertEquals(getStreamFormat("text/plain"), null);
});

Deno.test("parseStreamingOptions: parses count header", () => {
  const req = new Request("http://localhost/test", {
    headers: { "X-Steady-Stream-Count": "10" },
  });
  const options = parseStreamingOptions(req);
  assertEquals(options.count, 10);
});

Deno.test("parseStreamingOptions: parses interval header", () => {
  const req = new Request("http://localhost/test", {
    headers: { "X-Steady-Stream-Interval-Ms": "200" },
  });
  const options = parseStreamingOptions(req);
  assertEquals(options.interval, 200);
});

Deno.test("parseStreamingOptions: ignores invalid count", () => {
  const req = new Request("http://localhost/test", {
    headers: { "X-Steady-Stream-Count": "abc" },
  });
  const options = parseStreamingOptions(req);
  assertEquals(options.count, undefined);
});

Deno.test("parseStreamingOptions: rejects count over 1000", () => {
  const req = new Request("http://localhost/test", {
    headers: { "X-Steady-Stream-Count": "5000" },
  });
  const options = parseStreamingOptions(req);
  assertEquals(options.count, undefined);
});

Deno.test("parseStreamingOptions: rejects negative interval", () => {
  const req = new Request("http://localhost/test", {
    headers: { "X-Steady-Stream-Interval-Ms": "-100" },
  });
  const options = parseStreamingOptions(req);
  assertEquals(options.interval, undefined);
});

Deno.test("createStreamingResponse: NDJSON from a schema: each line is an item and nothing else", async () => {
  const doc = {
    type: "object",
    properties: {
      id: { const: 1 },
      name: { const: "a" },
    },
    required: ["id", "name"],
    additionalProperties: false,
  } satisfies Schema;

  const registry = SchemaRegistry.fromSpec({ schema: doc });
  const { stream } = createStreamingResponse(
    registry,
    doc,
    "ndjson",
    { count: 3, interval: 0 },
  );

  assertEquals(
    await readAll(stream),
    '{"id":1,"name":"a"}\n'.repeat(3),
  );
});

Deno.test("createStreamingResponse: NDJSON from a schema: an item that is not an object is not wrapped", async () => {
  const doc = { type: "string", const: "tick" } satisfies Schema;
  const registry = SchemaRegistry.fromSpec({ schema: doc });
  const { stream } = createStreamingResponse(
    registry,
    doc,
    "ndjson",
    { count: 2, interval: 0 },
  );

  assertEquals(await readAll(stream), '"tick"\n"tick"\n');
});

Deno.test("createStreamingResponse: SSE from a schema: the generated events and no others", async () => {
  const doc = {
    type: "object",
    properties: { value: { const: 7 } },
    required: ["value"],
  } satisfies Schema;

  const registry = SchemaRegistry.fromSpec({ schema: doc });
  const { stream } = createStreamingResponse(
    registry,
    doc,
    "sse",
    { count: 2, interval: 0 },
  );

  assertEquals(
    await readAll(stream),
    'id: 0\nevent: message\ndata: {"value":7}\n\n' +
      'id: 1\nevent: message\ndata: {"value":7}\n\n',
  );
});

Deno.test("createStreamingResponse: uses deterministic seeds", async () => {
  const doc = {
    type: "object",
    properties: {
      id: { type: "integer" },
      at: { type: "string", format: "date-time" },
    },
    required: ["id", "at"],
  } satisfies Schema;

  const registry = SchemaRegistry.fromSpec({ schema: doc });
  const generate = () =>
    readAll(
      createStreamingResponse(
        registry,
        doc,
        "ndjson",
        { count: 2, interval: 0, generatorOptions: { seed: 42 } },
      ).stream,
    );

  const first = await generate();
  await delay(5);
  assertEquals(await generate(), first);
});

Deno.test("createStreamingResponse: handles $ref schemas", async () => {
  const doc = {
    components: {
      schemas: {
        Event: {
          type: "object",
          properties: {
            type: { const: "created" },
          },
          required: ["type"],
        },
      },
    },
  };

  const registry = SchemaRegistry.fromSpec(doc);
  const { stream } = createStreamingResponse(
    registry,
    { $ref: "#/components/schemas/Event" },
    "ndjson",
    { count: 1, interval: 0 },
  );

  assertEquals(await readAll(stream), '{"type":"created"}\n');
});

// SSE Example Sequence Tests

Deno.test("isSSEEventSequence: recognizes valid event sequences", () => {
  const validSequence = [
    { event: "message", data: { text: "Hello" } },
    { event: "progress", data: { percent: 50 } },
    { event: "done", data: {} },
  ];
  assertEquals(isSSEEventSequence(validSequence), true);
});

Deno.test("isSSEEventSequence: accepts events with only data field", () => {
  const dataOnly = [
    { data: { text: "Hello" } },
    { data: { text: "World" } },
  ];
  assertEquals(isSSEEventSequence(dataOnly), true);
});

Deno.test("isSSEEventSequence: rejects non-array", () => {
  assertEquals(isSSEEventSequence({ data: "test" }), false);
  assertEquals(isSSEEventSequence("test"), false);
  assertEquals(isSSEEventSequence(null), false);
});

Deno.test("isSSEEventSequence: rejects empty array", () => {
  assertEquals(isSSEEventSequence([]), false);
});

Deno.test("isSSEEventSequence: rejects array without event/data fields", () => {
  const invalidSequence = [
    { text: "Hello" },
    { text: "World" },
  ];
  assertEquals(isSSEEventSequence(invalidSequence), false);
});

Deno.test("createStreamingResponse: SSE with example event sequence", async () => {
  const doc = { type: "object" } satisfies Schema;
  const registry = SchemaRegistry.fromSpec({ schema: doc });

  const exampleEvents = [
    { event: "start", data: { message: "Starting..." } },
    { event: "progress", data: { percent: 50 } },
    { event: "complete", data: { result: "success" } },
  ];

  const { stream } = createStreamingResponse(
    registry,
    doc,
    "sse",
    { example: exampleEvents, interval: 0 },
  );

  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let fullText = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    fullText += decoder.decode(value);
  }

  // Should have the three events
  assertStringIncludes(fullText, "event: start");
  assertStringIncludes(fullText, "event: progress");
  assertStringIncludes(fullText, "event: complete");
  assertStringIncludes(fullText, '"message":"Starting..."');
  assertStringIncludes(fullText, '"percent":50');
  assertStringIncludes(fullText, '"result":"success"');

  // Should NOT have auto-added done event (last event is "complete")
  // Count occurrences of "event: done" - should be 0
  const doneMatches = fullText.match(/event: done/g);
  assertEquals(doneMatches, null);
});

Deno.test("createStreamingResponse: SSE example: the example's events and no others", async () => {
  const doc = { type: "object" } satisfies Schema;
  const registry = SchemaRegistry.fromSpec({ schema: doc });

  const exampleEvents = [
    { event: "message", data: { text: "Hello" } },
    { event: "message", data: { text: "World" } },
  ];

  const { stream } = createStreamingResponse(
    registry,
    doc,
    "sse",
    { example: exampleEvents, interval: 0 },
  );

  assertEquals(
    await readAll(stream),
    'id: 0\nevent: message\ndata: {"text":"Hello"}\n\n' +
      'id: 1\nevent: message\ndata: {"text":"World"}\n\n',
  );
});

Deno.test("createStreamingResponse: SSE example in the OpenAI style, as the README shows it", async () => {
  const doc = { type: "object" } satisfies Schema;
  const registry = SchemaRegistry.fromSpec({ schema: doc });

  const { stream } = createStreamingResponse(
    registry,
    doc,
    "sse",
    {
      interval: 0,
      example: [
        { event: "message", data: { delta: { content: "Hello" } } },
        { event: null, id: null, data: "[DONE]" },
      ],
    },
  );

  assertEquals(
    await readAll(stream),
    'id: 0\nevent: message\ndata: {"delta":{"content":"Hello"}}\n\n' +
      "data: [DONE]\n\n",
  );
});

Deno.test("createStreamingResponse: SSE supports custom event IDs", async () => {
  const doc = { type: "object" } satisfies Schema;
  const registry = SchemaRegistry.fromSpec({ schema: doc });

  const exampleEvents = [
    { id: "evt-001", event: "message", data: { text: "Hello" } },
    { id: "evt-002", event: "done", data: {} },
  ];

  const { stream } = createStreamingResponse(
    registry,
    doc,
    "sse",
    { example: exampleEvents, interval: 0 },
  );

  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let fullText = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    fullText += decoder.decode(value);
  }

  assertStringIncludes(fullText, "id: evt-001");
  assertStringIncludes(fullText, "id: evt-002");
});

Deno.test("createStreamingResponse: SSE supports retry field", async () => {
  const doc = { type: "object" } satisfies Schema;
  const registry = SchemaRegistry.fromSpec({ schema: doc });

  const exampleEvents = [
    { event: "message", data: { text: "Hello" }, retry: 5000 },
    { event: "done", data: {} },
  ];

  const { stream } = createStreamingResponse(
    registry,
    doc,
    "sse",
    { example: exampleEvents, interval: 0 },
  );

  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let fullText = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    fullText += decoder.decode(value);
  }

  assertStringIncludes(fullText, "retry: 5000");
});

// NDJSON Example Tests

Deno.test("isNDJSONExample: recognizes array of objects", () => {
  const arrayExample = [
    { id: 1, name: "Alice" },
    { id: 2, name: "Bob" },
    { id: 3, name: "Charlie" },
  ];
  assertEquals(isNDJSONExample(arrayExample), true);
});

Deno.test("isNDJSONExample: recognizes multiline string of JSON objects", () => {
  const multilineExample = `{"id":1,"name":"Alice"}
{"id":2,"name":"Bob"}
{"id":3,"name":"Charlie"}`;
  assertEquals(isNDJSONExample(multilineExample), true);
});

Deno.test("isNDJSONExample: rejects SSE event sequences (has event/data fields)", () => {
  const sseSequence = [
    { event: "message", data: { text: "Hello" } },
    { event: "done", data: {} },
  ];
  // Should be false - these are SSE events, not NDJSON objects
  assertEquals(isNDJSONExample(sseSequence), false);
});

Deno.test("isNDJSONExample: rejects empty array", () => {
  assertEquals(isNDJSONExample([]), false);
});

Deno.test("isNDJSONExample: rejects non-object array items", () => {
  assertEquals(isNDJSONExample([1, 2, 3]), false);
  assertEquals(isNDJSONExample(["a", "b", "c"]), false);
});

Deno.test("isNDJSONExample: rejects invalid JSON multiline string", () => {
  const invalidJson = `not valid json
also not valid`;
  assertEquals(isNDJSONExample(invalidJson), false);
});

Deno.test("isNDJSONExample: rejects single-line non-JSON string", () => {
  assertEquals(isNDJSONExample("just a string"), false);
});

Deno.test("isNDJSONExample: accepts single JSON object string", () => {
  assertEquals(isNDJSONExample('{"id":1}'), true);
});

Deno.test("parseNDJSONExample: parses multiline string to array", () => {
  const multilineExample = `{"id":1,"name":"Alice"}
{"id":2,"name":"Bob"}
{"id":3,"name":"Charlie"}`;
  const parsed = parseNDJSONExample(multilineExample);
  assertEquals(parsed, [
    { id: 1, name: "Alice" },
    { id: 2, name: "Bob" },
    { id: 3, name: "Charlie" },
  ]);
});

Deno.test("parseNDJSONExample: skips empty lines", () => {
  const withEmptyLines = `{"id":1}

{"id":2}
`;
  const parsed = parseNDJSONExample(withEmptyLines);
  assertEquals(parsed, [{ id: 1 }, { id: 2 }]);
});

Deno.test("parseNDJSONExample: returns array as-is", () => {
  const arrayExample = [{ id: 1 }, { id: 2 }];
  const parsed = parseNDJSONExample(arrayExample);
  assertEquals(parsed, arrayExample);
});

Deno.test("createStreamingResponse: NDJSON with array example", async () => {
  const doc = { type: "object" } satisfies Schema;
  const registry = SchemaRegistry.fromSpec({ schema: doc });

  const exampleData = [
    { id: 1, status: "pending" },
    { id: 2, status: "processing" },
    { id: 3, status: "complete" },
  ];

  const { stream } = createStreamingResponse(
    registry,
    doc,
    "ndjson",
    { example: exampleData, interval: 0 },
  );

  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let fullText = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    fullText += decoder.decode(value);
  }

  const lines = fullText.trim().split("\n");
  assertEquals(lines.length, 3);

  // Each line should match the example objects exactly
  assertEquals(JSON.parse(lines[0]!), { id: 1, status: "pending" });
  assertEquals(JSON.parse(lines[1]!), { id: 2, status: "processing" });
  assertEquals(JSON.parse(lines[2]!), { id: 3, status: "complete" });
});

Deno.test("createStreamingResponse: NDJSON with multiline string example", async () => {
  const doc = { type: "object" } satisfies Schema;
  const registry = SchemaRegistry.fromSpec({ schema: doc });

  const multilineExample = `{"event":"start","data":{"jobId":"123"}}
{"event":"progress","data":{"percent":50}}
{"event":"done","data":{"result":"success"}}`;

  const { stream } = createStreamingResponse(
    registry,
    doc,
    "ndjson",
    { example: multilineExample, interval: 0 },
  );

  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let fullText = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    fullText += decoder.decode(value);
  }

  const lines = fullText.trim().split("\n");
  assertEquals(lines.length, 3);

  assertEquals(JSON.parse(lines[0]!), {
    event: "start",
    data: { jobId: "123" },
  });
  assertEquals(JSON.parse(lines[1]!), {
    event: "progress",
    data: { percent: 50 },
  });
  assertEquals(JSON.parse(lines[2]!), {
    event: "done",
    data: { result: "success" },
  });
});

Deno.test("createStreamingResponse: NDJSON example does not add _stream metadata", async () => {
  const doc = { type: "object" } satisfies Schema;
  const registry = SchemaRegistry.fromSpec({ schema: doc });

  const exampleData = [{ id: 1, name: "test" }];

  const { stream } = createStreamingResponse(
    registry,
    doc,
    "ndjson",
    { example: exampleData, interval: 0 },
  );

  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let fullText = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    fullText += decoder.decode(value);
  }

  const parsed = JSON.parse(fullText.trim());
  // Example-based NDJSON should NOT have _stream metadata
  assertEquals(parsed._stream, undefined);
  assertEquals(parsed, { id: 1, name: "test" });
});

Deno.test("createStreamingResponse: NDJSON with invalid example returns warning and falls back to schema", async () => {
  const doc = {
    type: "object",
    properties: { id: { const: 5 } },
    required: ["id"],
  } satisfies Schema;
  const registry = SchemaRegistry.fromSpec({ schema: doc });

  // Invalid example: plain string, not JSON
  const { stream, warnings } = createStreamingResponse(
    registry,
    doc,
    "ndjson",
    { example: "not valid json", count: 1, interval: 0 },
  );

  assertEquals(warnings.length, 1);
  assertStringIncludes(warnings[0]!, "NDJSON example provided but not valid");
  // Generated from the schema
  assertEquals(await readAll(stream), '{"id":5}\n');
});
