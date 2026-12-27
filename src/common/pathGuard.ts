import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';

/** The root of the git work tree containing `target` (which need not exist yet), or undefined when it is not inside one. */
function gitRootOf(target: string): string | undefined {
  let existing = path.resolve(target);
  while (!existsSync(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) {
      return undefined;
    }
    existing = parent;
  }
  const real = realpathSync(existing);
  const directory = statSync(real).isDirectory() ? real : path.dirname(real);
  try {
    const output = execFileSync('git', ['-C', directory, 'rev-parse', '--show-toplevel'], { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] });
    return output.trim() || undefined;
  } catch {
    // not a git work tree (or git is not installed): nothing to guard against
    return undefined;
  }
}

/**
 * The Seed set holds real developer questions and the results hold real answers: neither may live in a git work tree, because the
 * engine and the portal are public repositories. Throws when `target` is inside any git work tree.
 * @param what what the path is, for the error message (e.g. "the Seed set")
 */
function assertOutsideGitRepos(target: string, what: string): void {
  const root = gitRootOf(target);
  if (root !== undefined) {
    throw new Error(`${what} (${target}) is inside the git work tree ${root}. Keep it outside every repository, it is private data.`);
  }
}

export { assertOutsideGitRepos, gitRootOf };
