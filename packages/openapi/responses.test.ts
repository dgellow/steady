import { assertEquals } from "@std/assert";
import {
  isInterimStatus,
  isNullBodyStatus,
  isRedirectStatus,
  parseResponseKey,
  selectResponse,
} from "./responses.ts";

/** The statuses from 100 to 599 for which `predicate` holds. */
function statusesWhere(predicate: (status: number) => boolean): number[] {
  const found = [];
  for (let status = 100; status < 600; status++) {
    if (predicate(status)) found.push(status);
  }
  return found;
}

Deno.test("parseResponseKey: status codes, ranges, default and extensions", () => {
  assertEquals(parseResponseKey("200"), { kind: "status", status: 200 });
  assertEquals(parseResponseKey("100"), { kind: "status", status: 100 });
  assertEquals(parseResponseKey("599"), { kind: "status", status: 599 });
  assertEquals(parseResponseKey("2XX"), {
    kind: "range",
    range: 2,
    lowercase: false,
  });
  assertEquals(parseResponseKey("5xx"), {
    kind: "range",
    range: 5,
    lowercase: true,
  });
  assertEquals(parseResponseKey("default"), { kind: "default" });
  assertEquals(parseResponseKey("x-foo"), { kind: "extension" });
});

Deno.test("parseResponseKey: anything else is invalid", () => {
  for (
    const key of [
      "",
      "20",
      "2000",
      "099",
      "600",
      "6XX",
      "0XX",
      "2X",
      "2Xx",
      "2xX",
      "2X0",
      "2XXX",
      "200 OK",
      "Default",
      "X-foo",
      " 200",
      "２００",
    ]
  ) {
    assertEquals(parseResponseKey(key), { kind: "invalid" }, key);
  }
});

Deno.test("selectResponse: prefers 200, 201, 204, then the lowest other success", () => {
  assertEquals(selectResponse({ "204": {}, "201": {}, "200": {} }), {
    status: 200,
    key: "200",
  });
  assertEquals(selectResponse({ "404": {}, "204": {}, "201": {} }), {
    status: 201,
    key: "201",
  });
  assertEquals(selectResponse({ "404": {}, "206": {}, "202": {} }), {
    status: 202,
    key: "202",
  });
});

Deno.test("selectResponse: an explicit status before the range of its class", () => {
  assertEquals(selectResponse({ "2XX": {}, "201": {} }), {
    status: 201,
    key: "201",
  });
  assertEquals(selectResponse({ "3XX": {}, "303": {} }), {
    status: 303,
    key: "303",
  });
  assertEquals(selectResponse({ "4XX": {}, "404": {} }), {
    status: 404,
    key: "404",
  });
});

Deno.test("selectResponse: a range answers the x00 status of its class", () => {
  assertEquals(selectResponse({ "2XX": {}, "4XX": {} }), {
    status: 200,
    key: "2XX",
  });
  assertEquals(selectResponse({ "404": {}, "2xx": {} }), {
    status: 200,
    key: "2xx",
  });
  assertEquals(selectResponse({ "2xx": {}, "2XX": {} }), {
    status: 200,
    key: "2XX",
  });
  assertEquals(selectResponse({ "3XX": {}, "500": {} }), {
    status: 300,
    key: "3XX",
  });
  assertEquals(selectResponse({ "4XX": {} }), { status: 400, key: "4XX" });
});

Deno.test("selectResponse: a redirect, then an informational status, before default", () => {
  assertEquals(selectResponse({ "303": {}, "400": {}, default: {} }), {
    status: 303,
    key: "303",
  });
  assertEquals(selectResponse({ "101": {}, "400": {} }), {
    status: 101,
    key: "101",
  });
  assertEquals(selectResponse({ "101": {}, "302": {} }), {
    status: 302,
    key: "302",
  });
});

Deno.test("selectResponse: an interim status is never the answer", () => {
  assertEquals(selectResponse({ "100": {}, "103": {}, "1XX": {} }), {
    status: 200,
    key: null,
  });
  assertEquals(selectResponse({ "103": {}, "404": {} }), {
    status: 404,
    key: "404",
  });
});

Deno.test("status predicates: null body, redirect and interim statuses", () => {
  assertEquals(statusesWhere(isNullBodyStatus), [101, 103, 204, 205, 304]);
  assertEquals(statusesWhere(isRedirectStatus), [301, 302, 303, 307, 308]);
  assertEquals(
    statusesWhere(isInterimStatus),
    statusesWhere((s) => s < 200 && s !== 101),
  );
});

Deno.test("selectResponse: default answers 200, before any error", () => {
  assertEquals(selectResponse({ default: {} }), {
    status: 200,
    key: "default",
  });
  assertEquals(selectResponse({ default: {}, "400": {}, "5XX": {} }), {
    status: 200,
    key: "default",
  });
});

Deno.test("selectResponse: only errors: the lowest, 4xx before 5xx", () => {
  assertEquals(selectResponse({ "500": {}, "404": {}, "401": {} }), {
    status: 401,
    key: "401",
  });
  assertEquals(selectResponse({ "5XX": {}, "4XX": {} }), {
    status: 400,
    key: "4XX",
  });
  assertEquals(selectResponse({ "4XX": {}, "500": {} }), {
    status: 400,
    key: "4XX",
  });
});

Deno.test("selectResponse: without a usable member, 200 and no key", () => {
  assertEquals(selectResponse({}), { status: 200, key: null });
  assertEquals(selectResponse(undefined), { status: 200, key: null });
  assertEquals(selectResponse({ "x-ext": {}, "200 OK": {} }), {
    status: 200,
    key: null,
  });
});
