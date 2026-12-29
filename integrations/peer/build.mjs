// Build an isolated distribution with only the peer runtime and its two public dependencies.
// No runtime files, local contacts, Codex configuration or Site credentials are sourced from a home.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, copyFileSync, writeFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { join, resolve } from 'node:path';
import { peerTools } from './contract.mjs';
import { collabTools } from './collab-contract.mjs';

const root = resolve(import.meta.dirname, '../..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const output = join(root, 'output');
mkdirSync(output, { recursive: true });
const { values, positionals } = parseArgs({ allowPositionals: true, options: { offline: { type: 'boolean' } } });
if (positionals.length > 1) throw Error('Supply at most one fresh distribution directory');
const target = positionals[0] ? resolve(positionals[0]) : mkdtempSync(join(output, 'orchestra-peer-'));
if (positionals[0]) mkdirSync(target);
const files = [
  'cli',
  'common',
  'contract',
  'local',
  'mcp',
  'relay',
  'sync',
  'wire',
  'demo',
  'codex-demo',
  'mobile',
  'mobile-site',
  'collab',
  'collab-access',
  'collab-contract',
  'collab-demo',
  'collab-relay',
  'collab-rules',
  'collab-run',
  'collab-schema',
  'collab-store',
  'collab-sync',
  'collab-team',
  'collab-worker',
];
for (const name of files) {
  const file = join(import.meta.dirname, name + '.mjs');
  execFileSync(process.execPath, ['--check', file], { windowsHide: true });
  if (!values.offline) copyFileSync(file, join(target, name + '.mjs'));
}

// Reuse the bundler already pinned by the repository's Vitest/Vite installation.
// Each entry remains a normal Node module. Keep the demo import separate so its main guard works.
const entries = ['cli', 'demo', 'codex-demo', 'mobile-site', 'collab-demo', 'collab-worker'];
async function bundleOffline() {
  const runtime = pkg.devDependencies?.rolldown
    ? import.meta.url
    : createRequire(import.meta.resolve('vitest')).resolve('vite');
  const { rolldown } = await import(pathToFileURL(createRequire(runtime).resolve('rolldown')).href);
  const packages = new Set();
  for (const name of entries) {
    const bundle = await rolldown({
      input: join(import.meta.dirname, name + '.mjs'),
      platform: 'node',
      external: ['./demo.mjs', './collab-demo.mjs'],
    });
    try {
      const result = await bundle.write({
        dir: target,
        format: 'es',
        codeSplitting: false,
        entryFileNames: '[name].mjs',
      });
      for (const chunk of result.output) {
        if (chunk.type !== 'chunk') continue;
        for (const file of chunk.moduleIds) {
          const normalized = file.replaceAll('\\', '/'),
            mark = '/node_modules/';
          const at = normalized.lastIndexOf(mark);
          if (at < 0 || normalized.startsWith('\0')) continue;
          const parts = normalized.slice(at + mark.length).split('/');
          packages.add(
            join(normalized.slice(0, at), 'node_modules', ...parts.slice(0, parts[0].startsWith('@') ? 2 : 1))
          );
        }
      }
    } finally {
      await bundle.close();
    }
  }
  const notices = [];
  for (const dir of packages) {
    const info = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    const files = readdirSync(dir).filter((s) => /^(license|notice|copyright)(\..+)?$/i.test(s));
    if (!files.length) throw Error('No license found for ' + info.name);
    notices.push(
      info.name + ' ' + info.version + '\n' + files.map((file) => readFileSync(join(dir, file), 'utf8')).join('\n')
    );
  }
  writeFileSync(join(target, 'THIRD-PARTY-NOTICES.txt'), notices.sort().join('\n\n'));
}
if (values.offline) await bundleOffline();
for (const name of ['limits.example.json', 'codex.example.toml', 'README.md'])
  copyFileSync(join(import.meta.dirname, name), join(target, name));
const dependencies = Object.fromEntries(
  ['@modelcontextprotocol/sdk', 'zod'].map((name) => [name, pkg.dependencies[name]])
);
const manifest = {
  name: 'orchestra-peer',
  private: true,
  version: '1.1.0',
  type: 'module',
  engines: pkg.engines,
  dependencies: values.offline ? {} : dependencies,
  scripts: { demo: 'node demo.mjs', codex: 'node codex-demo.mjs', collab: 'node collab-demo.mjs' },
};
writeFileSync(join(target, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
writeFileSync(join(target, 'tools.json'), JSON.stringify(peerTools, null, 2) + '\n');
writeFileSync(join(target, 'collab-tools.json'), JSON.stringify(collabTools, null, 2) + '\n');
copyFileSync(join(import.meta.dirname, 'COLLABORATION.md'), join(target, 'COLLABORATION.md'));
console.log(
  JSON.stringify({
    output: target,
    modules: values.offline ? entries.length : files.length,
    offline: !!values.offline,
    tools: peerTools.length,
    optInTools: collabTools.length,
  })
);
