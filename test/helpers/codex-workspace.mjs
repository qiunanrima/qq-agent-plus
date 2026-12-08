import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function outsideConfigTrees(directory) {
  for (let current = directory; ; current = path.dirname(current)) {
    try { fs.accessSync(path.join(current, '.codex', 'config.toml')); return false; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (path.dirname(current) === current) return true;
  }
}

// A repository-local .codex directory does not shield a fixture from config in
// higher ancestors. Resolve symlinks too, and try writable parents when the OS
// temp directory itself is inside a configured profile/project.
export function makeCodexWorkspace(prefix, { bases = [os.tmpdir(), process.cwd(), os.homedir()] } = {}) {
  const visited = new Set();
  const errors = [];
  for (const base of bases) {
    for (let candidate = path.resolve(base); ; candidate = path.dirname(candidate)) {
      if (!visited.has(candidate)) {
        visited.add(candidate);
        let workspace;
        try {
          const real = fs.realpathSync(candidate);
          if (outsideConfigTrees(candidate) && outsideConfigTrees(real)) {
            workspace = fs.mkdtempSync(path.join(real, prefix));
            fs.mkdirSync(path.join(workspace, 'codex-home'));
            return workspace;
          }
        } catch (error) {
          if (workspace) fs.rmSync(workspace, { recursive: true, force: true });
          if (!['EACCES', 'EPERM', 'EROFS', 'ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
          errors.push(error);
        }
      }
      if (path.dirname(candidate) === candidate) break;
    }
  }
  throw new AggregateError(errors, 'No writable test directory outside Codex configuration trees');
}
