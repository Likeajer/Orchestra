// Installer-owned paths only. No project, phone or model parameter can supply a runtime.
import { isAbsolute } from 'node:path';
import { readFileSync } from 'node:fs';

const file = process.env.ORCHESTRA_TOOLCHAIN;
if (file && !isAbsolute(file)) throw Error('Expected absolute toolchain configuration');
const trusted = file ? JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) : {};
if (trusted.python && !isAbsolute(trusted.python)) throw Error('Expected absolute Python executable');
export const python = trusted.python ?? (process.platform === 'win32' ? undefined : '/usr/bin/python3');
export const codeHostDigest = trusted.codeModeHostSha256;
export const sandboxEnv = file ? { ORCHESTRA_TOOLCHAIN: file } : {};
