import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));

test('the package holds the command and the viewer, and nothing private', () => {
  const [{ files }] = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
  const paths = files.map((f) => f.path);
  for (const needed of ['src/cli.js', 'src/index.js', 'viewer/index.html']) assert.ok(paths.includes(needed), needed);
  assert.deepEqual(paths.filter((p) => !/^(src\/[\w-]+\.js|viewer\/index\.html|LICENSE|README\.md|package\.json)$/.test(p)), []);
});

test('--version prints the version of the package', () => {
  const { version } = JSON.parse(readFileSync(`${root}/package.json`, 'utf8'));
  assert.equal(execFileSync(process.execPath, [`${root}/src/cli.js`, '--version'], { encoding: 'utf8' }).trim(), version);
});
