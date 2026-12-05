/**
 * `steady -r` across reloads, through the CLI: the spec is saved by
 * rename (as many editors save) and then edited in place, and each save
 * is served. The summary and the exit code cover the server running at
 * the end, and the summary says so.
 */

import { assert, assertEquals, assertMatch } from "@std/assert";
import { delay } from "@std/async/delay";

function spec(paths: string[]): string {
  return JSON.stringify({
    openapi: "3.1.0",
    info: { title: "reload", version: "1" },
    paths: Object.fromEntries(
      paths.map((
        path,
      ) => [path, {
        get: { responses: { "200": { description: "ok" } } },
      }]),
    ),
  });
}

async function status(url: string): Promise<number | null> {
  try {
    const response = await fetch(url);
    await response.body?.cancel();
    return response.status;
  } catch {
    return null;
  }
}

/** Polls `url` until it answers `expected`, for at most `ms`. */
async function until(
  url: string,
  expected: number,
  ms = 10_000,
): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await status(url) === expected) return true;
    await delay(100);
  }
  return false;
}

Deno.test("-r: a save by rename and a later edit are served; the summary covers the last server", async () => {
  const directory = await Deno.makeTempDir();
  const path = `${directory}/spec.json`;
  await Deno.writeTextFile(path, spec(["/a"]));
  const port = 5700 + Math.floor(Math.random() * 500);
  const base = `http://localhost:${port}`;
  const process = new Deno.Command("deno", {
    args: [
      "run",
      "--allow-read",
      "--allow-write",
      "--allow-net",
      "--allow-env",
      "cmd/steady.ts",
      "-r",
      "-q",
      "--no-color",
      // The text summary, also where the CLI detects CI and would print
      // the CI format.
      "--log-format",
      "text",
      "--port",
      String(port),
      path,
    ],
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  let killed = false;
  try {
    assert(await until(`${base}/a`, 200), "the server did not start");

    // Saved by rename: written beside the spec, renamed over it.
    await Deno.writeTextFile(`${path}.tmp`, spec(["/a", "/b"]));
    await Deno.rename(`${path}.tmp`, path);
    assert(await until(`${base}/b`, 200), "the save by rename was not served");

    // Then edited in place.
    await Deno.writeTextFile(path, spec(["/a", "/b", "/c"]));
    assert(await until(`${base}/c`, 200), "the edit after it was not served");
    assertEquals(await status(`${base}/a`), 200);

    process.kill("SIGINT");
    killed = true;
    const output = await process.output();
    const stdout = new TextDecoder().decode(output.stdout);

    // The requests before were checked against earlier versions of the
    // spec (the 404s of the polling among them): the last server answered
    // two requests, both valid.
    assertEquals(output.code, 0, stdout);
    assertMatch(stdout, /Session: 2 requests \(100% structurally valid\)/);
    assertMatch(
      stdout,
      /After 2 reloads: this summary and the exit code cover the requests since the last one\. \d+ earlier requests? (was|were) checked against earlier versions of the spec\./,
    );
  } finally {
    if (!killed) {
      process.kill("SIGINT");
      await process.output();
    }
    await Deno.remove(directory, { recursive: true });
  }
});
