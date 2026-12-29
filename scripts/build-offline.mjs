// Build in the public source checkout. The manifest contains code and examples, never a runtime directory.
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, readdirSync, lstatSync, realpathSync } from 'node:fs';
import { resolve, join, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rolldown } from 'rolldown';
import assert from 'node:assert/strict';

const root = realpathSync.native(resolve(import.meta.dirname, '..'));
const read = (path) => readFileSync(path, 'utf8').replace(/^\uFEFF/, '');
const pkg = JSON.parse(read(join(root, 'package.json')));
assert.equal(pkg.name, 'orchestra-mcp', 'Build the portable package in the independent Orchestra checkout');
const files = JSON.parse(read(join(root, 'scripts/offline-files.json')));
const output = join(root, 'output');
mkdirSync(output, { recursive: true });
const stage = process.argv[2] ? resolve(process.argv[2]) : mkdtempSync(join(output, 'Orchestra-' + pkg.version + '-'));
if (process.argv[2]) mkdirSync(stage);
const vendor = join(stage, 'vendor');
const entries = {
  zod: 'zod',
  'mcp-client': '@modelcontextprotocol/sdk/client/index.js',
  'mcp-client-stdio': '@modelcontextprotocol/sdk/client/stdio.js',
  'mcp-server': '@modelcontextprotocol/sdk/server/index.js',
  'mcp-server-stdio': '@modelcontextprotocol/sdk/server/stdio.js',
  'mcp-types': '@modelcontextprotocol/sdk/types.js',
};
const imports = new Map(Object.entries(entries).map(([name, key]) => [key, join(vendor, name + '.mjs')]));
function copySource(file) {
  const src = resolve(root, file),
    dst = resolve(stage, file);
  assert.match(
    file,
    /^(?:LICENSE|README\.md|integrations\/(?:peer|dot|orchestra)\/[a-zA-Z0-9._-]+\.(?:mjs|md|py|toml|ps1|example\.json)|scripts\/orchestra-win32-container\.py)$/
  );
  assert.equal(realpathSync.native(src), src);
  assert.ok(lstatSync(src).isFile());
  let body = read(src);
  // Keep the original modules and their relative worker/helper paths. Bundle only the six library entrypoints.
  if (file.endsWith('.mjs')) {
    body = body.replace(/\bfrom\s+(['"])([^'"]+)\1/g, (match, _quote, key) => {
      if (key.startsWith('.') || key.startsWith('node:')) return match;
      assert.ok(imports.has(key), 'Unlisted runtime dependency in ' + file);
      return 'from ' + JSON.stringify(relative(dirname(dst), imports.get(key)).replaceAll('\\', '/'));
    });
  }
  mkdirSync(dirname(dst), { recursive: true });
  writeFileSync(dst, body, { flag: 'wx' });
}
for (const file of files) copySource(file);
const bundle = await rolldown({
  platform: 'node',
  preserveEntrySignatures: 'strict',
  input: Object.fromEntries(
    Object.entries(entries).map(([name, key]) => [name, fileURLToPath(import.meta.resolve(key))])
  ),
});
const dependencies = new Set();
try {
  const { output: chunks } = await bundle.write({
    dir: vendor,
    format: 'es',
    entryFileNames: '[name].mjs',
    chunkFileNames: 'lib-[hash].mjs',
    minify: true,
  });
  for (const chunk of chunks) {
    if (chunk.type !== 'chunk') continue;
    assert.ok(!chunk.code.includes(root) && !chunk.code.includes(root.replaceAll('\\', '/')), 'Local path in library');
    for (const module of chunk.moduleIds) {
      const path = module.replaceAll('\\', '/'),
        marker = '/node_modules/',
        at = path.lastIndexOf(marker);
      if (module.startsWith('\0') || at < 0) continue;
      const names = path.slice(at + marker.length).split('/');
      dependencies.add(join(path.slice(0, at), 'node_modules', ...names.slice(0, names[0].startsWith('@') ? 2 : 1)));
    }
  }
} finally {
  await bundle.close();
}
const notices = [];
for (const dir of dependencies) {
  const meta = JSON.parse(read(join(dir, 'package.json')));
  const names = readdirSync(dir).filter((f) => /^(license|licence|notice|copyright)(\..*)?$/i.test(f));
  assert.ok(names.length, 'Missing notice for ' + meta.name);
  notices.push(meta.name + ' ' + meta.version + '\n' + names.map((n) => read(join(dir, n))).join('\n'));
}
assert.ok(notices.length >= 2);
writeFileSync(join(stage, 'THIRD-PARTY-NOTICES.txt'), notices.sort().join('\n\n'));
const { dependencies: _, devDependencies: __, ...portable } = pkg;
portable.scripts = Object.fromEntries(Object.entries(pkg.scripts).filter(([key]) => !key.startsWith('build')));
writeFileSync(join(stage, 'package.json'), JSON.stringify(portable, null, 2) + '\n');
writeFileSync(
  join(stage, 'START-HERE.md'),
  [
    '# Orchestra ' + pkg.version,
    '',
    '运行环境为 Node.js 24.21 或更高版本。依赖已随包提供，无需联网安装。请把个人配置和凭据放在包外的受保护目录。',
    '',
    '- 本机双向通信运行 `node integrations/peer/demo.mjs`',
    '- 四端协作运行 `node integrations/peer/collab-demo.mjs`',
    '- 主人设备 MCP 演示运行 `node --test integrations/orchestra/owner.test.mjs`',
    '',
    'See [Mobile and Dot](README.md), [Peer](integrations/peer/README.md), [Collaboration](integrations/peer/COLLABORATION.md) and THIRD-PARTY-NOTICES.txt. Skip the npm installation step in this offline package.',
  ].join('\n') + '\n'
);
console.log(JSON.stringify({ output: stage, version: pkg.version, files: files.length, libraries: notices.length }));
