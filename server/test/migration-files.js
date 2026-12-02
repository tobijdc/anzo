// Migration test fixtures: the expected file list comes from the migrations directory, never a literal roster, so a new
// migration cannot make an unrelated test red while a runner that skips, reorders or double-applies a file still fails.
import fs from 'node:fs';
import path from 'node:path';

/** Every .sql file in the migrations directory, in filename order (the NNN_ prefixes are zero-padded). */
export function migrationFiles(dir) {
  return fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
}

/**
 * Copy the explicit subset `keep` into `target` (a database of that earlier shape), and return the files a full run must
 * still apply, in order: the directory's complete list minus the copied subset. The subset is the fixture; the rest is
 * derived, so only a genuinely partial schema is spelled out.
 */
export function migrationFixture(dir, target, keep) {
  const files = migrationFiles(dir);
  const copied = files.filter(keep);
  fs.mkdirSync(target, { recursive: true });
  for (const f of copied) fs.copyFileSync(path.join(dir, f), path.join(target, f));
  return files.filter((f) => !copied.includes(f));
}
