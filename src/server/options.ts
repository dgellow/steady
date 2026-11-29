import type { ServerConfig } from "../types.ts";
import type { GenerateOptions } from "@steady/json-schema";
import type { StreamingOptions } from "../streaming.ts";
import type { RequestOverrides } from "./overrides.ts";

/**
 * Default seed for deterministic generation.
 * Uses a simple hash of "steady" to get a stable number.
 */
export const DEFAULT_SEED = 123456789;

/**
 * Whether to reject requests that have SDK issues (E3xxx diagnostics).
 * X-Steady-Reject-On-Error overrides the server default.
 */
export function getRejectOnSdkError(
  overrides: RequestOverrides,
  config: ServerConfig,
): boolean {
  return overrides.rejectOnSdkError ?? config.rejectOnSdkError ?? true;
}

/**
 * Generator options for a request: the request's overrides, else the
 * server's configuration. A seed of -1 asks for a random one.
 */
export function getEffectiveGeneratorOptions(
  overrides: RequestOverrides,
  config: ServerConfig,
): GenerateOptions {
  const genConfig = config.generator ?? {};
  const seed = overrides.seed ?? genConfig.seed ?? DEFAULT_SEED;
  return {
    arrayMin: overrides.arrayMin ?? genConfig.arrayMin,
    arrayMax: overrides.arrayMax ?? genConfig.arrayMax,
    seed: seed === -1 ? Math.random() * 1000000 : seed,
  };
}

/**
 * Streaming options for a request: the request's overrides, else the
 * server's configuration.
 */
export function getEffectiveStreamingOptions(
  overrides: RequestOverrides,
  config: ServerConfig,
): StreamingOptions {
  const streamConfig = config.streaming ?? {};
  return {
    count: overrides.streamCount ?? streamConfig.count,
    interval: overrides.streamInterval ?? streamConfig.interval,
  };
}
