import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

test('recordings and settings from when it was called tracewright still work', () => {
  const dir = mkdtempSync(join(tmpdir(), 'shorn-'));
  try {
    mkdirSync(join(dir, '.tracewright', 'runs'), { recursive: true });
    writeFileSync(join(dir, '.tracewright', 'runs', 'r-1.jsonl'), '{"t":"run","id":"r-1","name":"old","start":1}\n{"t":"run_end","end":2,"status":"ok"}\n');
    writeFileSync(join(dir, '.tracewright', 'config.json'), '{"plans":{"anthropic":{"type":"api","budget":20}}}');
    const { SHORN_DIR, SHORN_CONFIG, ...env } = process.env;
    const run = (...args) => execFileSync(process.execPath, [`${root}/src/cli.js`, ...args], { cwd: dir, encoding: 'utf8', env: { ...env, HOME: dir, USERPROFILE: dir } });
    assert.match(run('ls'), /r-1/);
    assert.match(run('plan'), /budget \$20/);
  } finally {
    rmSync(dir, { recursive: true });
  }
});
