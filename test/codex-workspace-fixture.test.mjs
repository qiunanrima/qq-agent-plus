import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { verifyCodexWorkspace } from '../src/codex-cli/environment.js';
import { makeCodexWorkspace } from './helpers/codex-workspace.mjs';
import { removeTestDir } from './helpers/remove-test-dir.mjs';

test('Codex fixture selection fails explicitly when no base is available', () => {
  assert.throws(() => makeCodexWorkspace('unavailable-', { bases: [] }),
    { name: 'AggregateError', message: 'No writable test directory outside Codex configuration trees' });
});

for (const linked of [false, true]) {
  test(`Codex fixture escapes configured ancestors (symlink=${linked})`, async t => {
    const root = makeCodexWorkspace('codex-fixture-check-');
    t.after(() => removeTestDir(root));
    const configured = path.join(root, 'configured');
    fs.mkdirSync(path.join(configured, '.codex'), { recursive: true });
    const config = path.join(configured, '.codex', 'config.toml');
    fs.writeFileSync(config, '# synthetic configuration');
    const nested = path.join(configured, 'nested');
    fs.mkdirSync(path.join(nested, 'codex-home'), { recursive: true });
    await assert.rejects(verifyCodexWorkspace(nested), /outside project configuration trees/);
    let base = nested;
    if (linked) {
      base = path.join(root, 'alias');
      fs.symlinkSync(nested, base, process.platform === 'win32' ? 'junction' : 'dir');
    }
    const workspace = makeCodexWorkspace('isolated-', { bases: [base] });
    t.after(() => removeTestDir(workspace));
    assert.equal(path.dirname(workspace), root);
    assert.equal(await verifyCodexWorkspace(workspace), path.join(workspace, 'codex-home'));
    assert.equal(fs.readFileSync(config, 'utf8'), '# synthetic configuration');
  });
}
