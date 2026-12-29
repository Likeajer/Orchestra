import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { promisify } from 'node:util';

const invoke = promisify(execFile);
const script = fileURLToPath(new URL('./control-archive.py', import.meta.url));
// Use the installed interpreter directly, with isolated imports and no shell.
import {python} from './control-local.mjs';
const sourceExtensions = new Set(`
.py .pyi .js .mjs .cjs .jsx .ts .tsx .mts .cts .json .jsonc .md .mdx .rst .txt
.html .htm .css .scss .sass .less .vue .svelte .astro .toml .yaml .yml .xml .csv
.sql .rs .go .c .h .cc .cpp .cxx .hh .hpp .hxx .cs .java .kt .kts .rb .php
.swift .lua .r .sh .bash .zsh .fish .ps1 .psm1 .bat .cmd .ini .cfg .conf .config
.lock .gradle .groovy .proto .graphql .gql .cmake .mk .dart .scala .sbt .ipynb
.asm .s .tex .map .properties .csproj .sln .fs .fsx .vb .nim .zig .ex .exs .erl
.hrl .clj .cljs .cljc .edn .hs .ml .mli .m .mm .pl .pm .psd1 .xaml .svg
`.trim().split(/\s+/));
const sourceNames = new Set(`makefile gnumakefile dockerfile containerfile gemfile rakefile procfile
license licence copying notice readme changelog authors contributors justfile cmakelists.txt`.split(/\s+/));
const hiddenFiles = new Set(`.gitignore .gitattributes .gitmodules .editorconfig .npmignore .prettierrc
.prettierrc.json .prettierrc.yaml .prettierrc.yml .prettierignore
.eslintrc .eslintrc.json .eslintrc.yml .eslintrc.yaml .eslintignore
.stylelintrc .stylelintrc.json .stylelintrc.yml .stylelintrc.yaml
.dockerignore .babelrc .babelrc.json .browserslistrc .gitkeep`.split(/\s+/));
const reserved = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|CLOCK\$|COM[1-9]|LPT[1-9])$/i;
const credentialName = /(?:^auth\.(?:json|toml|txt|ya?ml|ini|db)$|(?:^|[._-])(?:credentials?|secrets?|passwords?|passwd|api[-_]?keys?|private[-_]?keys?|access[-_]?tokens?|refresh[-_]?tokens?)(?:[._-]|$)|^id_(?:rsa|ed25519)|^node_modules$)/i;

// The writer's path boundary mirrors the independent ZIP-side validator. It
// checks names only; the caller must still verify opened handles and ancestors.
// Static materials are opt-in for enumeration/archive paths. Never set this
// option on a model-controlled write: PDF/PNG and the manifest are preserved.
export function validateProjectPath(relativePath, { directory = false, staticMaterial = false } = {}) {
  function require(condition) { if (!condition) throw new Error('invalid_project_path'); }
  require(typeof relativePath === 'string' && relativePath.length > 0 && relativePath.length <= 240 && relativePath.isWellFormed());
  const parts = relativePath.split('/');
  require(parts.length <= 32);
  for (const [index, part] of parts.entries()) {
    const normalized = part.normalize('NFKC');
    require(part.length > 0 && part.length <= 120);
    for (const spelling of [part, normalized]) {
      require(spelling !== '.' && spelling !== '..' && !spelling.startsWith(' ') && !/[ .]$/.test(spelling));
      require(!/[<>:"\\|?*/\p{Cc}\p{Cf}]/u.test(spelling));
      require(!reserved.test(spelling.split('.')[0].replace(/[ .]+$/, '')) && !/~[0-9]+/.test(spelling) && !credentialName.test(spelling));
    }
    if (part.startsWith('.') || normalized.startsWith('.')) require(index === parts.length - 1 && !directory && hiddenFiles.has(normalized.toLowerCase()));
  }
  if (!directory) {
    const name = parts.at(-1).normalize('NFKC').toLowerCase();
    require(sourceNames.has(name) || hiddenFiles.has(name) || sourceExtensions.has(path.extname(name)) ||
      staticMaterial === true && (name === 'sha256sums' || ['.pdf', '.png'].includes(path.extname(name))));
  }
  return relativePath;
}

async function transfer(operation, first, second) {
  if (typeof first !== 'string' || typeof second !== 'string' || !path.isAbsolute(first) || !path.isAbsolute(second)) throw new Error('absolute_path_required');
  const env = {};
  for (const name of ['SystemRoot', 'WINDIR', 'TEMP', 'TMP']) if (process.env[name] !== undefined) env[name] = process.env[name];
  let stdout;
  try {
    ({ stdout } = await invoke(python, ['-I', '-S', '-B', script, operation, first, second], {
      cwd: path.dirname(script), env, windowsHide: true, timeout: 60_000, maxBuffer: 16_384,
    }));
  } catch (error) {
    // The Python helper emits fixed error codes only. Do not forward paths,
    // command details, ZIP entry names or process stderr to the caller.
    let code;
    try { code = JSON.parse(error.stdout).error; } catch { /* unknown process failure */ }
    throw new Error(typeof code === 'string' && /^[a-z_]{1,60}$/.test(code) ? code : 'archive_rejected');
  }
  const result = JSON.parse(stdout);
  if (!Number.isSafeInteger(result.files) || result.files < 1 || !Number.isSafeInteger(result.bytes) || result.bytes < 0) throw new Error('archive_rejected');
  return { files: result.files, bytes: result.bytes };
}

export function extractArchive(zipFile, workspace) { return transfer('extract', zipFile, workspace); }
export function packArchive(workspace, destination) { return transfer('pack', workspace, destination); }
