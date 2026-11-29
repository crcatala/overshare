import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Gives each run one temporary folder, `overshare-test-XXXXXX`, and removes it afterwards. Workers and the
 * processes they spawn inherit `TMPDIR`, so every `tmpdir()` in the suite lands inside it. A run that is killed
 * leaves only that folder behind.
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
