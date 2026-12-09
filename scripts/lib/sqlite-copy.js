import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export function createSharedSqliteCopy(groupId) {
  const gid = groupId ?? Number(execFileSync('getent', ['group', 'anzo-ops'], { encoding: 'utf8' }).trim().split(':')[2]);
  if (!Number.isInteger(gid) || gid < 0) throw new Error('could not resolve the anzo-ops group');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `anzo-integrity-${process.pid}-${Date.now()}-`));
  try {
    fs.chownSync(dir, -1, gid);
    fs.chmodSync(dir, 0o2770);
    const copy = path.join(dir, 'anzo.sqlite');
    const fd = fs.openSync(copy, 'wx', 0o660);
    fs.closeSync(fd);
    fs.chownSync(copy, -1, gid);
    fs.chmodSync(copy, 0o660);
    return { dir, copy };
  } catch (err) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}
