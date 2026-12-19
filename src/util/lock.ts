import { closeSync, existsSync, mkdirSync, openSync, statSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";

const DEFAULT_STALE_MS = 60_000;
const DEFAULT_MAX_RETRIES = 200;
const WAIT_MS = 25;

/**
 * Advisory file lock using atomic `wx` create, with stale-lock takeover.
 * Keeps concurrent writers (e.g. parallel runs, CLI approvals, reflection) from
 * corrupting hash-chained logs or lesson files.
 */
export function withFileLock<T>(lockPath: string, fn: () => T, staleMs = DEFAULT_STALE_MS): T {
  mkdirSync(dirname(lockPath), { recursive: true });
  for (let i = 0; ; i++) {
    try {
      closeSync(openSync(lockPath, "wx"));
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      if (existsSync(lockPath)) {
        try {
          if (Date.now() - statSync(lockPath).mtimeMs > staleMs) {
            unlinkSync(lockPath);
            continue;
          }
        } catch { /* raced with unlock */ }
      }
      if (i > DEFAULT_MAX_RETRIES) {
        throw new Error(`Resource is locked by another process (${lockPath}). If none is running, remove the lock file.`);
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, WAIT_MS);
    }
  }
  try {
    return fn();
  } finally {
    try { unlinkSync(lockPath); } catch { /* already gone */ }
  }
}
