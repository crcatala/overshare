import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Gives each Vitest process one temporary folder, `overshare-test-XXXXXX`, and removes it when Vitest exits.
 * Workers inherit `TMPDIR`, so their `tmpdir()` lands inside it, as does that of a child process given their
 * environment. A child given its own environment without `TMPDIR` uses the system default (tsx keeps its cache
 * there). A run that is killed leaves the folder behind.
 */
export default function setup() {
  const previous = process.env.TMPDIR;
  const root = mkdtempSync(join(tmpdir(), "overshare-test-"));
  process.env.TMPDIR = root;

  return () => {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  };
}
