import process from "node:process";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";

/** Whether this test run has root's rights. */
export const IS_ROOT = process.geteuid?.() === 0;

/** The uid and gid of nobody, which owns nothing the tests read or write. */
const NOBODY = 65534;

/**
 * Runs `fn` without root's rights: as root, with nobody's effective uid and gid for its
 * duration; else as it is. Rights come back before this returns.
 */
export async function unprivileged<T>(fn: () => Promise<T> | T): Promise<T> {
  if (!IS_ROOT) return await fn();
  process.setegid!(NOBODY);
  process.seteuid!(NOBODY);
  try {
    return await fn();
  } finally {
    process.seteuid!(0);
    process.setegid!(0);
  }
}

type FsPromises = typeof fsp;

/**
 * Runs `fn` while `node:fs/promises`'s `name` is `wrap(original)`, for every module that imports
 * it, to make a race happen at a known point. Node.js only: Deno's modules do not follow.
 */
export async function withFsHook<K extends keyof FsPromises, T>(
  name: K,
  wrap: (original: FsPromises[K]) => FsPromises[K],
  fn: () => Promise<T>,
): Promise<T> {
  const original = fsp[name];
  (fsp as Record<K, FsPromises[K]>)[name] = wrap(original);
  syncBuiltinESMExports();
  try {
    return await fn();
  } finally {
    (fsp as Record<K, FsPromises[K]>)[name] = original;
    syncBuiltinESMExports();
  }
}
