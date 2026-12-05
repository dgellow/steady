# Steady

_Pronounced /ˈstiːdi/, like "steed-y"_

OpenAPI 3.0/3.1 mock server built to be fast and reliable. Validates requests
against specs and generates responses from schemas or examples.

![steady logo](./assets/logo.png)

_Note from the artist: the sword is to fight off bugs in your sdks_

## Installation

```bash
# npm
npm install -g @stdy/cli

# npx (no install)
npx @stdy/cli api.yaml

# Deno
deno install -gAn steady jsr:@steady/cli

# deno run (no install)
deno run -A jsr:@steady/cli api.yaml
```

## Usage

```bash
# Start mock server
steady api.yaml

# Validate spec without starting server
steady validate api.yaml

# Explain a diagnostic code
steady explain E3008

# List all diagnostic codes
steady explain

# Watch for spec changes
steady -r api.yaml
```

### Options

```
steady [command] [options] <spec-file>

Commands:
  validate <spec>    Validate an OpenAPI spec (doesn't start server)
  explain [code...]  Explain diagnostic codes (e.g., steady explain E3008)
  <spec>             Start mock server (default)

Options:
  -p, --port <port>        Override server port (default: from spec or 3000)
  --host <host>            Bind to specific host (default: localhost)
  -r, --auto-reload        Restart on spec file changes, saved in place or by rename
  --log-level <level>      summary | details | full (default: summary)
  --log-format <format>    text | json | ci (default: text, ci when CI=true)
  --log-bodies             Show request/response bodies in summary mode
  -q, --quiet              Suppress per-request logging
  --reject-on-sdk-error    Return 400 for SDK issues (default: true;
                           --reject-on-sdk-error=false serves them)
  --fail-on-ambiguous      Exit 1 on an ambiguous diagnostic (CI mode)
  --fail-on-warnings       Exit 1 on a warning or error, at startup too (CI mode)
  --no-color               Disable colored output (also respects NO_COLOR env)
  -h, --help               Show help
  --version                Show version number

Validator Options:
  --validator-query-array-format=<fmt>  Array query param serialization (see below)
  --validator-query-object-format=<fmt> Object query param serialization (see below)
  --validator-form-array-format=<fmt>   Array form field serialization (see below)
  --validator-form-object-format=<fmt>  Object form field serialization (see below)

Generator Options:
  --generator-array-size=<n>   Exact size for all generated arrays
  --generator-array-min=<n>    Minimum array size (default: 1)
  --generator-array-max=<n>    Maximum array size (default: 1)
  --generator-seed=<n>         Seed for deterministic generation (-1 for random)

Streaming Options:
  --stream-count=<n>           Number of items to stream (default: 5, max: 1000)
  --stream-interval=<n>        Interval between items in ms (default: 100)

An unknown option or an invalid value stops steady with an error that names it.
```

### Exit Codes

```
Exit codes:
  0  passed
  1  an SDK issue in a request, rejected or served; with --fail-on-ambiguous
     also an ambiguous diagnostic, with --fail-on-warnings also a warning or
     error, at startup or in a request (steady validate: see its help)
  2  the command line is wrong (an unknown option, an invalid value)
  3  Steady failed: the spec cannot be loaded, or a request got an internal
     error. A response the spec defines with status 400 or more is not a
     failure.
With -r, the exit code and the summary cover the requests since the last
reload: earlier ones were checked against an earlier version of the spec.

steady validate exits 0 when the spec has no diagnostic of severity error, 1
when it has one (with --fail-on-warnings also a warning), 3 when it cannot be
loaded.
```

### Query Parameter Serialization

Steady supports the full OpenAPI 3.x parameter serialization matrix. By default
(`auto`), Steady reads the `style` and `explode` properties from your OpenAPI
spec for each parameter. You can override this globally via CLI flags or
per-request via headers.

**Array formats** (`--validator-query-array-format`):

| Format     | Example                       | OpenAPI Equivalent             |
| ---------- | ----------------------------- | ------------------------------ |
| `auto`     | Read from spec (default)      | -                              |
| `repeat`   | `colors=red&colors=green`     | `style=form, explode=true`     |
| `comma`    | `colors=red,green,blue`       | `style=form, explode=false`    |
| `space`    | `colors=red%20green%20blue`   | `style=spaceDelimited`         |
| `pipe`     | `colors=red\|green\|blue`     | `style=pipeDelimited`          |
| `brackets` | `colors[]=red&colors[]=green` | PHP/Rails style (non-standard) |

**Object formats** (`--validator-query-object-format`):

| Format       | Example                              | OpenAPI Equivalent          |
| ------------ | ------------------------------------ | --------------------------- |
| `auto`       | Read from spec (default)             | -                           |
| `flat`       | `role=admin&firstName=Alex`          | `style=form, explode=true`  |
| `flat-comma` | `id=role,admin,firstName,Alex`       | `style=form, explode=false` |
| `flat-space` | `id=role%20admin%20firstName%20Alex` | `style=spaceDelimited`      |
| `flat-pipe`  | `id=role\|admin\|firstName\|Alex`    | `style=pipeDelimited`       |
| `brackets`   | `id[role]=admin&id[firstName]=Alex`  | `style=deepObject`          |
| `dots`       | `id.role=admin&id.firstName=Alex`    | Non-standard (SDK compat)   |

### Form Parameter Serialization

Form body parameters (application/x-www-form-urlencoded) use the same formats as
query parameters. Configure via CLI flags or per-request headers.

**Array formats** (`--validator-form-array-format`):

| Format     | Example                  | OpenAPI Equivalent             |
| ---------- | ------------------------ | ------------------------------ |
| `auto`     | Read from spec (default) | -                              |
| `repeat`   | `tags=a&tags=b`          | `style=form, explode=true`     |
| `comma`    | `tags=a,b`               | `style=form, explode=false`    |
| `space`    | `tags=a%20b`             | `style=spaceDelimited`         |
| `pipe`     | `tags=a\|b`              | `style=pipeDelimited`          |
| `brackets` | `tags[]=a&tags[]=b`      | PHP/Rails style (non-standard) |

**Object formats** (`--validator-form-object-format`):

| Format       | Example                        | OpenAPI Equivalent          |
| ------------ | ------------------------------ | --------------------------- |
| `auto`       | Read from spec (default)       | -                           |
| `flat`       | `name=sam&age=30`              | `style=form, explode=true`  |
| `flat-comma` | `id=role,admin,firstName,Alex` | `style=form, explode=false` |
| `flat-space` | `id=role%20admin`              | `style=spaceDelimited`      |
| `flat-pipe`  | `id=role\|admin`               | `style=pipeDelimited`       |
| `brackets`   | `user[name]=sam`               | `style=deepObject`          |
| `dots`       | `user.name=sam`                | Non-standard (SDK compat)   |

### Port Configuration

The server port is determined in this order:

1. `-p, --port` CLI flag
2. `servers[0].url` port in your spec
3. Default: 3000

```yaml
# Option 1: CLI flag takes precedence
steady -p 8080 api.yaml

# Option 2: Set in spec
servers:
  - url: http://localhost:8080
```

## Response Generation

Steady generates responses in this order:

1. `example` field on the media type
2. First entry from `examples` map
3. Generated from `schema` (if present)

```yaml
responses:
  200:
    content:
      application/json:
        # Option 1: explicit example (preferred)
        example:
          id: 123
          name: "Alice"

        # Option 2: multiple examples
        examples:
          success:
            value: { id: 123, name: "Alice" }

        # Option 3: generate from schema
        schema:
          $ref: "#/components/schemas/User"
```

## Request Validation

Requests are validated against:

- **Path parameters** - type coercion and schema validation
- **Query parameters** - required check, type validation
- **Headers** - required headers, schema validation
- **Cookies** - required cookies, schema validation
- **Request body** - JSON Schema validation, content-type check

By default, a request with an SDK issue (a structural validation failure) gets
400 with the diagnostics in its body. Other findings (content notes, ambiguous
cases, spec issues) are reported in `X-Steady-*` response headers on the mock
response. `--reject-on-sdk-error=false` serves the mock response for SDK issues
too, with the diagnostics in the headers.

### Request Headers

Override server behavior for individual requests:

| Header                         | Description                                                                                     |
| ------------------------------ | ----------------------------------------------------------------------------------------------- |
| `X-Steady-Reject-On-Error`     | `false` to serve SDK issues on this request (`true` to reject them when the server serves them) |
| `X-Steady-Query-Array-Format`  | Override array query param serialization format                                                 |
| `X-Steady-Query-Object-Format` | Override object query param serialization format                                                |
| `X-Steady-Form-Array-Format`   | Override array form field serialization format                                                  |
| `X-Steady-Form-Object-Format`  | Override object form field serialization format                                                 |
| `X-Steady-Array-Size`          | Override array size (sets both min and max)                                                     |
| `X-Steady-Array-Min`           | Override minimum array size                                                                     |
| `X-Steady-Array-Max`           | Override maximum array size                                                                     |
| `X-Steady-Seed`                | Override random seed (`-1` for non-deterministic)                                               |
| `X-Steady-Stream-Count`        | Number of items to stream (default: 5)                                                          |
| `X-Steady-Stream-Interval-Ms`  | Interval between streamed items in ms (default: 100)                                            |

```bash
# Serve this request even when it has SDK issues
curl -H "X-Steady-Reject-On-Error: false" http://localhost:3000/users

# Request 50 items in arrays
curl -H "X-Steady-Array-Size: 50" http://localhost:3000/users

# Get random (non-deterministic) responses
curl -H "X-Steady-Seed: -1" http://localhost:3000/users

# Override query format for SDK testing
curl -H "X-Steady-Query-Object-Format: dots" "http://localhost:3000/search?filter.level=high"
```

### Response Headers

Informational headers returned by the server:

| Header                    | Description                                                                                                                  |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `X-Steady-Request-Valid`  | Whether the request passed SDK validation                                                                                    |
| `X-Steady-Error-Count`    | Number of diagnostic issues found                                                                                            |
| `X-Steady-Matched-Path`   | The OpenAPI path pattern that matched                                                                                        |
| `X-Steady-Example-Source` | How the response was generated: `generated` or `none`                                                                        |
| `X-Steady-Streaming`      | Set to `true` for streaming responses                                                                                        |
| `X-Steady-Override-Error` | The `X-Steady-*` request headers whose value could not be used, and why; the server's setting was used instead (also logged) |

The first 10 diagnostics also add `X-Steady-Error-N-Code`,
`X-Steady-Error-N-Path` and `X-Steady-Error-N-Message` (N from 1 to 10).
`X-Steady-Error-Count` is always the full count; the full list is in the body of
a rejection, the session report and the log. The bound keeps the response
readable by HTTP clients: Python's `http.client` refuses more than 100 header
lines, and Node's `fetch` more than 16 KiB of headers. A path longer than 256
characters and a message longer than 384 are cut and end in `...`.

Path, message and `X-Steady-Matched-Path` can quote the request or the spec, so
characters outside visible ASCII, and `%` itself, are percent-encoded as UTF-8.
Read them back with a percent-decoder, for example `decodeURIComponent` in
JavaScript or `urllib.parse.unquote` in Python.

## Streaming Responses

Steady supports streaming responses for NDJSON and Server-Sent Events (SSE):

| Content Type           | Format | Description            |
| ---------------------- | ------ | ---------------------- |
| `application/x-ndjson` | NDJSON | Newline-delimited JSON |
| `application/jsonl`    | NDJSON | JSON Lines             |
| `application/json-seq` | NDJSON | JSON Sequence          |
| `text/event-stream`    | SSE    | Server-Sent Events     |

### Streaming Headers

| Header                        | Description                                 |
| ----------------------------- | ------------------------------------------- |
| `X-Steady-Stream-Count`       | Number of items to stream (default: 5)      |
| `X-Steady-Stream-Interval-Ms` | Interval between items in ms (default: 100) |

```bash
# Stream 10 items with 50ms delay
curl -H "X-Steady-Stream-Count: 10" \
     -H "X-Steady-Stream-Interval-Ms: 50" \
     http://localhost:3000/events
```

### NDJSON Example

```yaml
/metrics:
  get:
    responses:
      "200":
        content:
          application/x-ndjson:
            schema:
              type: object
              required: [id, value]
              properties:
                id: { type: integer }
                value: { type: number }
```

Output, each line an item generated from the schema (first two lines, default
seed):

```
{"id":10,"value":60.796126751599886}
{"id":62,"value":67.01414588234115}
...
```

### SSE with Event Sequences

Define realistic SSE flows with different event types using array examples:

```yaml
/events:
  get:
    responses:
      "200":
        content:
          text/event-stream:
            example:
              - event: start
                data: { status: "processing" }
              - event: progress
                data: { percent: 50 }
              - event: progress
                data: { percent: 100 }
              - event: complete
                data: { result: "success" }
```

Output:

```
id: 0
event: start
data: {"status":"processing"}

id: 1
event: progress
data: {"percent":50}

id: 2
event: progress
data: {"percent":100}

id: 3
event: complete
data: {"result":"success"}
```

SSE events support these fields:

- `event` - Event type name (default: "message"; set to `null` or `""` to omit)
- `data` - Event payload (required; strings output as-is, objects JSON-encoded)
- `id` - Custom event ID (auto-generated if omitted; set to `null` to omit)
- `retry` - Reconnection timeout in milliseconds

Steady sends the example's events and no others; the end of the response ends
the stream.

### OpenAI-Style SSE

For APIs like OpenAI that use data-only terminal events, set `event` and `id` to
`null`:

```yaml
example:
  - event: message
    data: { delta: { content: "Hello" } }
  - event: null
    id: null
    data: "[DONE]"
```

Output:

```
id: 0
event: message
data: {"delta":{"content":"Hello"}}

data: [DONE]
```

## Special Endpoints

- `GET /_x-steady/health` - Health check with schema stats
- `GET /_x-steady/spec` - Returns the loaded OpenAPI spec as JSON

## JSON Schema Support

Validates against JSON Schema draft 2020-12. Compliance is measured with the
official JSON Schema Test Suite on every test run. The pass count and every
failing case are recorded in
`packages/json-schema/__snapshots__/test-suite.test.ts.snap`.

**Validated:**

- Types: `string`, `number`, `integer`, `boolean`, `null`, `array`, `object`
- String: `minLength`, `maxLength`, `format`
- Number: `minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum`,
  `multipleOf`
- Array: `items`, `prefixItems`, `minItems`, `maxItems`, `uniqueItems`,
  `contains`, `minContains`, `maxContains`, `unevaluatedItems`
- Object: `properties`, `required`, `dependentRequired`, `additionalProperties`,
  `unevaluatedProperties`, `propertyNames`, `minProperties`, `maxProperties`
- Composition: `allOf`, `anyOf`, `oneOf`, `not`
- References: `$ref`, `$defs`, `$anchor`, `$id`
- `const`, `enum`, `default`

A property that `unevaluatedProperties: false` does not allow is reported like
one that `additionalProperties: false` does not allow (E3009). A property that
`dependentRequired` requires is reported like a missing required property
(E3007). How many items match `contains`, the items after `items: false`, the
items `unevaluatedItems: false` does not allow and property names are content
notes (E4005, E4002): the request is served.

**Not evaluated, by design.** Steady reads these keywords and never applies
them. A spec that uses them gets one note at startup (E1024):

- Regular expressions: `pattern`, `patternProperties`. A regular expression
  decides how long matching takes, and some need exponential time on a short
  string. A mock server must not be stoppable by its spec. Strings are not
  checked against `pattern`. An object with `patternProperties` gets no
  additional-property errors.
- Conditional schemas: `if`/`then`/`else`, `dependentSchemas`.

Any property or item may be evaluated by one of these keywords. Where one of
them applies, `unevaluatedProperties` and `unevaluatedItems` therefore count
every property and item as evaluated, and reject none.

**Not validated yet.** Data that violates these keywords is accepted, and
`unevaluated*` count every property and item as evaluated where they apply:

- `$dynamicRef` / `$dynamicAnchor`

**References to another document.** Steady reads one document. A `$ref` to
another file or URL stops startup (E1004); bundle the spec into one document
first.

## Diagnostics

Steady attributes every validation issue to a responsible party — SDK, spec, or
ambiguous — using compiler-style output:

```
error[E3002]: Missing required query parameter
 --> GET /users
  |
  |  Required parameter 'limit' not found in query string
  |
  = expected: query parameter 'limit' (type: integer)
  = Add the required parameter to the request

For details, try: steady explain E3002
```

Use `steady explain <code>` for detailed documentation on any diagnostic code,
including what it means, why it's categorized that way, and what to do about it.

## Development

```bash
git clone https://github.com/dgellow/steady.git
cd steady
git submodule update --init  # fetch test fixtures

# Run tests
deno task test

# Type check
deno task check

# Lint + format
deno task lint
deno task fmt

# Run all checks
deno task test-all
```

### Project Structure

```
steady/
├── cmd/steady.ts              # CLI entry point
├── src/
│   ├── server.ts              # HTTP server, route matching
│   ├── validator.ts           # Request validation
│   ├── errors.ts              # Error types with attribution
│   └── logging/               # Request logging utilities
├── packages/
│   ├── json-pointer/          # @steady/json-pointer - RFC 6901
│   ├── json-schema/           # @steady/json-schema - JSON Schema processor
│   └── openapi/               # @steady/openapi - OpenAPI 3.x parser
└── tests/
    └── edge-cases/            # Edge case tests
```

### Tasks

```bash
deno task dev               # Dev server with watch
deno task start             # Production server
deno task test              # Run all tests
deno task test packages/json-schema/  # Tests of one directory or file
deno task check             # Type check
deno task lint              # Lint
deno task fmt               # Format
deno task check-boundaries  # Verify package dependencies
```

## Acknowledgements

Thanks to Stephen Downward for contributing the logo design.
