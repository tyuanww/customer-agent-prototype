import { existsSync, mkdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export function desktopRepoRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
}

type OffRepoIndexPath = string & { readonly offRepoIndex: unique symbol };

function realpathExisting(path: string): string {
  const missing: string[] = [];
  let current = resolve(path);
  while (!existsSync(current)) {
    missing.push(basename(current));
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  const existing = existsSync(current) ? realpathSync(current) : current;
  return missing.reverse().reduce((dir, name) => join(dir, name), existing);
}

export function assertOffRepoIndexPath(indexPath: string, repoRoot: string): OffRepoIndexPath {
  const resolvedRoot = realpathExisting(repoRoot);
  const resolvedIndex = realpathExisting(indexPath);
  const rel = relative(resolvedRoot, resolvedIndex);
  if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`)) {
    throw new Error('retrieval index must stay outside the git worktree');
  }
  return resolvedIndex as OffRepoIndexPath;
}

export function writeIndexAtomically(indexPath: OffRepoIndexPath, body: string): void {
  mkdirSync(dirname(indexPath), { recursive: true });
  const tempPath = `${indexPath}.${process.pid}.tmp`;
  writeFileSync(tempPath, body);
  renameSync(tempPath, indexPath);
}
