import { existsSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, resolve, sep } from "node:path";
import { expandHome } from "../config.js";

/**
 * Resolve symlinks of a path that may not exist yet: the deepest existing ancestor is resolved and the
 * rest is appended, so a new file inside a symlinked folder is still judged by where it really lands.
 */
export function realTarget(path: string): string {
  let existing = path;
  const tail: string[] = [];
  while (!existsSync(existing)) {
    const parent = dirname(existing);
    if (parent === existing) break;
    tail.unshift(existing.slice(parent.length).replace(/^[\\/]/, ""));
    existing = parent;
  }
  return tail.length ? resolve(realpathSync(existing), ...tail) : realpathSync(existing);
}

export function isInside(path: string, roots: readonly string[]): boolean {
  const real = realTarget(path);
  return roots.some((root) => {
    const r = existsSync(root) ? realpathSync(root) : root;
    return real === r || real.startsWith(r.endsWith(sep) ? r : r + sep);
  });
}

/** An absolute path given by the model, the browser or the command line (`~` is the home folder). */
export function absolutePath(raw: string, what: string): string {
  const p = expandHome(raw.trim());
  if (!isAbsolute(p)) throw new Error(`${what} must be an absolute path (got "${raw}")`);
  return resolve(p);
}

/** An absolute path given by the model or the browser, checked against the folders it may touch; `allowed` names them in the refusal. */
export function checkedPath(raw: string, roots: readonly string[], what: string, allowed: string): string {
  const abs = absolutePath(raw, what);
  if (!isInside(abs, roots)) throw new Error(`${what} is outside ${allowed}: ${abs}`);
  return abs;
}
