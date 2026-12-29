import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { validateProjectPath } from './control-archive.mjs';

const MAX_FILE = 32 * 1024;
const MAX_WRITES = 128;
const MAX_BYTES = 2 * 1024 * 1024;
const sources = new Set(`.js .mjs .cjs .ts .mts .cts .jsx .tsx .py .pyi .kt .java .rs .go .c .h .cc .cpp .hpp .cs .swift .dart .lua .rb .php .md .mdx .txt .html .htm .css .scss .sass .less .vue .svelte .astro .sql .proto .graphql .gql`.split(' '));
const protectedName = /(?:^|[._-])(?:config|configuration|settings|credentials?|secrets?|passwords?|passwd|tokens?|api[-_]?keys?|private[-_]?keys?)(?:[._-]|$)/i;
const instructionName = /^(?:agents?|claude|gemini|copilot-instructions|system-prompt)\.md$/i;
const credentialText = /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9_]{20,}|AKIA[A-Z0-9]{16})\b|(?:api[_-]?key|access[_-]?token|password|secret)\s*["']?\s*[:=]\s*["'][^"'\r\n]{8,}/i;

function require(condition) { if (!condition) throw new Error('project_write_denied'); }
function key(name) { return name.normalize('NFKC').toUpperCase().toLowerCase(); }
function samePath(a, b) { return path.relative(a, b) === ''; }
function sameFile(a, b) { return a.ino === b.ino && (!a.dev || !b.dev || a.dev === b.dev); }

function ordinary(entry, directory) {
  const info = lstatSync(entry, { bigint: true });
  require(!info.isSymbolicLink() && (directory ? info.isDirectory() : info.isFile() && info.nlink === 1n));
  require(samePath(realpathSync.native(entry), entry));
  return info;
}

function validateText(text) {
  require(typeof text === 'string' && text.isWellFormed() && !/[\x00-\x08\x0b\x0e-\x1f\x7f]/.test(text) && !credentialText.test(text));
  const data = Buffer.from(text, 'utf8');
  require(data.length <= MAX_FILE);
  return data;
}

function validateWritePath(relativePath) {
  validateProjectPath(relativePath);
  const parts = relativePath.split('/');
  require(parts.every(part => !part.normalize('NFKC').startsWith('.') && !protectedName.test(part.normalize('NFKC'))));
  const name = parts.at(-1).normalize('NFKC');
  require(sources.has(path.extname(name).toLowerCase()) && !instructionName.test(name));
  return parts;
}

// Refuse Windows/Unicode aliases, including aliases to a preexisting target.
function childEntry(parent, component) {
  const matches = readdirSync(parent).filter(name => key(name) === key(component));
  require(matches.length <= 1 && (!matches.length || matches[0] === component));
  return matches.length === 1;
}

function checkExisting(entry) {
  const expected = ordinary(entry, false);
  require(expected.size <= BigInt(MAX_FILE));
  const fd = openSync(entry, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = fstatSync(fd, { bigint: true });
    require(info.isFile() && info.nlink === 1n && sameFile(info, expected) && sameFile(info, ordinary(entry, false)));
    const buffer = Buffer.alloc(MAX_FILE + 1);
    let length = 0;
    while (length < buffer.length) {
      const count = readSync(fd, buffer, length, buffer.length - length, length);
      if (count === 0) break;
      length += count;
    }
    require(length <= MAX_FILE && BigInt(length) === info.size);
    validateText(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, length)));
    return expected;
  } finally { closeSync(fd); }
}

function removeTemporary(entry, expected) {
  try { if (sameFile(ordinary(entry, false), expected)) unlinkSync(entry); } catch { /* retain unrelated entries */ }
}

// Only the authorized run can construct this editor. The root identity and
// per-turn quotas apply to every new file and every atomic replacement.
export function createProjectEditor(root) {
  require(path.isAbsolute(root) && samePath(realpathSync.native(root), root) && !samePath(path.parse(root).root, root));
  const rootStat = ordinary(root, true);
  const rootIdentity = `${rootStat.dev}:${rootStat.ino}`;
  let writes = 0, bytes = 0;
  function assertRoot() { require(sameFile(ordinary(root, true), rootStat)); }
  function write(relativePath, text, beforeSubmit = () => {}) {
    const parts = validateWritePath(relativePath);
    const data = validateText(text);
    require(writes < MAX_WRITES && bytes + data.length <= MAX_BYTES);
    assertRoot();
    beforeSubmit();
    let parent = root;
    let parentStat = rootStat;
    for (const component of parts.slice(0, -1)) {
      const next = path.join(parent, component);
      if (!childEntry(parent, component)) mkdirSync(next);
      parentStat = ordinary(next, true);
      parent = next;
    }
    const leaf = parts.at(-1);
    const entry = path.join(parent, leaf);
    const existed = childEntry(parent, leaf);
    const expected = existed ? checkExisting(entry) : null;
    const temporary = path.join(parent, `.dot-write-${randomBytes(16).toString('hex')}`);
    let identity;
    try {
      // New files are opened exclusively. Existing files are replaced from a
      // same-directory temporary file, without ever truncating the original.
      const destination = existed ? temporary : entry;
      assertRoot();
      require(sameFile(ordinary(parent, true), parentStat));
      beforeSubmit();
      const fd = openSync(destination, 'wx', 0o600);
      try {
        identity = fstatSync(fd, { bigint: true });
        writeFileSync(fd, data);
        fsyncSync(fd);
      } finally { closeSync(fd); }
      assertRoot();
      require(sameFile(ordinary(parent, true), parentStat));
      require(sameFile(ordinary(destination, false), identity));
      if (existed) {
        require(childEntry(parent, leaf) && sameFile(ordinary(entry, false), expected));
        beforeSubmit();
        renameSync(temporary, entry);
      }
      writes++;
      bytes += data.length;
      return relativePath;
    } catch (error) {
      if (identity) removeTemporary(existed ? temporary : entry, identity);
      throw error;
    }
  }
  return { assertRoot, rootIdentity, write };
}
