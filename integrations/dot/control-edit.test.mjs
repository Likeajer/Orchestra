import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createProjectEditor } from './control-edit.mjs';

function fixture(t) {
  const root = mkdtempSync(path.join(realpathSync.native(tmpdir()), 'dot-edit-'));
  const workspace = path.join(root, 'workspace');
  mkdirSync(workspace);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, workspace, editor: createProjectEditor(workspace) };
}

test('exclusive new files and atomic replacements preserve their actual target and reject aliases', t => {
  const { workspace, editor } = fixture(t);
  editor.write('src/Code.kt', 'val fixture=1');
  const original = path.join(workspace, 'src', 'Code.kt');
  editor.write('src/Code.kt', 'val fixture=2');
  assert.equal(readFileSync(original, 'utf8'), 'val fixture=2');
  assert.equal(lstatSync(original).nlink, 1);
  assert.deepEqual(readdirSync(path.dirname(original)), ['Code.kt']);
  for (const name of ['SRC/Code.kt', 'src/code.kt', '../outside.kt', 'NUL.txt', 'CON .txt', 'COM¹.txt', 'x.txt:stream', 'FOO~1.ts', 'a//b.js', '.gitignore', '.codex/config.toml', 'package.json', 'src/vite.config.ts', 'AGENTS.md', 'design.pdf', 'SHA256SUMS', 'credentials.txt']) {
    assert.throws(() => editor.write(name, 'val fixture=3'), undefined, name);
  }
  assert.throws(() => editor.write('ordinary.js', 'const api_key="synthetic-test-key"'));
  assert.throws(() => editor.write('ordinary.js', 'x\0y'));
  assert.equal(existsSync(path.join(workspace, 'ordinary.js')), false);
});

test('reject hard-linked files, linked directory traversal and root substitution', t => {
  const { root, workspace, editor } = fixture(t);
  const outside = path.join(root, 'private.txt');
  writeFileSync(outside, 'synthetic outside file');
  linkSync(outside, path.join(workspace, 'linked.txt'));
  assert.throws(() => editor.write('linked.txt', 'changed'));
  assert.equal(readFileSync(outside, 'utf8'), 'synthetic outside file');
  const outsideDir = path.join(root, 'outside');
  mkdirSync(outsideDir);
  try { symlinkSync(outsideDir, path.join(workspace, 'linked-dir'), process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (error) { if (error.code !== 'EPERM' && error.code !== 'EACCES') throw error; }
  if (existsSync(path.join(workspace, 'linked-dir'))) {
    assert.throws(() => editor.write('linked-dir/escape.js', 'bad'));
    assert.equal(existsSync(path.join(outsideDir, 'escape.js')), false);
  }
  renameSync(workspace, path.join(root, 'original-workspace'));
  mkdirSync(workspace);
  assert.throws(() => editor.write('replacement.js', 'bad'));
  assert.equal(existsSync(path.join(workspace, 'replacement.js')), false);
});

test('revocation at the atomic replacement boundary leaves the previous file intact', t => {
  const { workspace, editor } = fixture(t);
  editor.write('source.js', 'before');
  let checks = 0;
  assert.throws(() => editor.write('source.js', 'after', () => { if (++checks === 3) throw Error('revoked'); }));
  assert.equal(readFileSync(path.join(workspace, 'source.js'), 'utf8'), 'before');
  assert.deepEqual(readdirSync(workspace), ['source.js']);
});

test('per-file, aggregate byte and mutation limits cannot be bypassed by replacements', t => {
  const { workspace, editor } = fixture(t);
  const full = 'x'.repeat(32 * 1024);
  assert.throws(() => editor.write('too-large.md', `${full}x`));
  for (let i = 0; i < 64; i++) editor.write('large.md', full);
  assert.throws(() => editor.write('large.md', 'x'));
  assert.equal(readFileSync(path.join(workspace, 'large.md'), 'utf8'), full);
  const independent = createProjectEditor(workspace);
  for (let i = 0; i < 128; i++) independent.write('count.js', `${i}`);
  assert.throws(() => independent.write('count.js', '129'));
  assert.equal(readFileSync(path.join(workspace, 'count.js'), 'utf8'), '127');
});
