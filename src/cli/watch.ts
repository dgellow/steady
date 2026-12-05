/**
 * The changes of one file, for --auto-reload.
 *
 * The directory is watched, not the file. Many editors save by writing a
 * new file beside the old one and renaming it over it. A watch on the
 * file follows the old file, which is no longer at the path, and sees no
 * later change. Of the directory's events, those that name the file
 * count. One save is several events (truncate, write, rename): a change
 * is yielded once none has come for `quietMs`.
 */

import { delay } from "@std/async/delay";
import { basename, dirname, join, resolve } from "@std/path";

export interface FileChangesOptions {
  /** How long without an event about the file ends a change. */
  quietMs?: number;
  /** Stops watching; the iteration then ends. */
  signal?: AbortSignal;
}

const DEFAULT_QUIET_MS = 100;

const QUIET = Symbol("quiet");

/** One value per change of the file at `path` (see the module comment). */
export async function* fileChanges(
  path: string,
  options: FileChangesOptions = {},
): AsyncGenerator<void, void, undefined> {
  const quietMs = options.quietMs ?? DEFAULT_QUIET_MS;
  const absolute = resolve(path);
  // The paths of events are those of the directory as watched.
  const directory = await Deno.realPath(dirname(absolute));
  const target = join(directory, basename(absolute));
  const concerns = (event: Deno.FsEvent) =>
    event.kind !== "access" && event.paths.includes(target);

  const watcher = Deno.watchFs(directory, { recursive: false });
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    watcher.close();
  };
  options.signal?.addEventListener("abort", close, { once: true });
  if (options.signal?.aborted) close();

  const events = watcher[Symbol.asyncIterator]();
  try {
    let pending = events.next();
    while (true) {
      const first = await pending;
      if (first.done) return;
      pending = events.next();
      if (!concerns(first.value)) continue;

      // The change lasts while events about the file keep coming.
      let deadline = performance.now() + quietMs;
      while (true) {
        const remaining = deadline - performance.now();
        if (remaining <= 0) break;
        const timer = new AbortController();
        const settled = await Promise.race([
          pending,
          delay(remaining, { signal: timer.signal }).then(
            (): typeof QUIET => QUIET,
            (): typeof QUIET => QUIET,
          ),
        ]);
        timer.abort();
        if (settled === QUIET) break;
        if (settled.done) return;
        pending = events.next();
        if (concerns(settled.value)) deadline = performance.now() + quietMs;
      }
      yield;
    }
  } finally {
    options.signal?.removeEventListener("abort", close);
    close();
  }
}
