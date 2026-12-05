/**
 * `fileChanges` yields once per change of a file, however the file is
 * saved: written in place, or written beside it and renamed over it, as
 * many editors save. A watch on the file itself follows the replaced
 * file, and sees nothing after the first rename.
 */

import { assertEquals } from "@std/assert";
import { delay } from "@std/async/delay";
import { fileChanges } from "./watch.ts";

/**
 * A reader of the changes: each call is the next change, or "none" when
 * there is none within `ms`. A request that timed out stays pending and
 * is the one the next call waits for, so no change is lost between calls.
 */
function reader(
  changes: AsyncIterator<void>,
): (ms?: number) => Promise<"change" | "none" | "done"> {
  let pending: Promise<"change" | "done"> | undefined;
  return async (ms = 2000) => {
    pending ??= changes.next().then((r) => r.done ? "done" : "change");
    const timer = new AbortController();
    const result = await Promise.race([
      pending,
      delay(ms, { signal: timer.signal }).then(
        () => "none" as const,
        () => "none" as const,
      ),
    ]);
    timer.abort();
    if (result !== "none") pending = undefined;
    return result;
  };
}

Deno.test("fileChanges: an edit in place, a save by rename, and an edit after it", async () => {
  const directory = await Deno.makeTempDir();
  const path = `${directory}/spec.yaml`;
  await Deno.writeTextFile(path, "a: 1\n");
  const stop = new AbortController();
  const next = reader(
    fileChanges(path, { quietMs: 50, signal: stop.signal })[
      Symbol.asyncIterator
    ](),
  );
  try {
    // Let the watch start before the first change.
    assertEquals(await next(100), "none");

    // Each step is one change, and nothing is left over for the next.
    await Deno.writeTextFile(path, "a: 2\n");
    assertEquals(await next(), "change");
    assertEquals(await next(300), "none");

    await Deno.writeTextFile(`${directory}/spec.yaml.tmp`, "a: 3\n");
    await Deno.rename(`${directory}/spec.yaml.tmp`, path);
    assertEquals(await next(), "change");
    assertEquals(await next(300), "none");

    await Deno.writeTextFile(path, "a: 4\n");
    assertEquals(await next(), "change");

    // Another file in the directory is no change of this one.
    await Deno.writeTextFile(`${directory}/other.yaml`, "b: 1\n");
    assertEquals(await next(300), "none");
  } finally {
    stop.abort();
    assertEquals(await next(), "done");
    await Deno.remove(directory, { recursive: true });
  }
});

Deno.test("fileChanges: the events of one save are one change", async () => {
  const directory = await Deno.makeTempDir();
  const path = `${directory}/spec.yaml`;
  await Deno.writeTextFile(path, "a: 1\n");
  const stop = new AbortController();
  const next = reader(
    fileChanges(path, { quietMs: 100, signal: stop.signal })[
      Symbol.asyncIterator
    ](),
  );
  try {
    assertEquals(await next(100), "none");
    // Truncate, write in parts, then rename a backup away: several events.
    const file = await Deno.open(path, { write: true, truncate: true });
    await file.write(new TextEncoder().encode("a: "));
    await file.write(new TextEncoder().encode("2\n"));
    file.close();
    await Deno.writeTextFile(`${directory}/spec.yaml~`, "a: 1\n");
    assertEquals(await next(), "change");
    assertEquals(await next(400), "none");
  } finally {
    stop.abort();
    assertEquals(await next(), "done");
    await Deno.remove(directory, { recursive: true });
  }
});

Deno.test("fileChanges: after a save by rename, a later edit is seen", async () => {
  const directory = await Deno.makeTempDir();
  const path = `${directory}/spec.yaml`;
  await Deno.writeTextFile(path, "a: 1\n");
  const stop = new AbortController();
  const next = reader(
    fileChanges(path, { quietMs: 50, signal: stop.signal })[
      Symbol.asyncIterator
    ](),
  );
  try {
    assertEquals(await next(100), "none");
    await Deno.writeTextFile(`${directory}/spec.yaml.tmp`, "a: 2\n");
    await Deno.rename(`${directory}/spec.yaml.tmp`, path);
    // However many changes the rename was, take them all.
    while (await next(300) === "change");

    await Deno.writeTextFile(path, "a: 3\n");
    assertEquals(await next(), "change");
  } finally {
    stop.abort();
    assertEquals(await next(), "done");
    await Deno.remove(directory, { recursive: true });
  }
});
