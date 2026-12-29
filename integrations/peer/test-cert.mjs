// Test-only trust root, scoped to one loopback server and deleted with its temporary home.
import { execFileSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const openssl =
  process.env.PEER_TEST_OPENSSL ??
  (process.platform === 'win32' ? 'C:/Program Files/Git/usr/bin/openssl.exe' : '/usr/bin/openssl');
export const requireOpenSSL = { skip: !existsSync(openssl) && 'set PEER_TEST_OPENSSL' };
export function certificate(root) {
  const cert = join(root, 'cert.pem'),
    key = join(root, 'key.pem'),
    config = join(root, 'req.cnf');
  writeFileSync(
    config,
    '[req]\ndistinguished_name=dn\n[dn]\n[ext]\nsubjectAltName=IP:127.0.0.1\nbasicConstraints=critical,CA:TRUE\n'
  );
  execFileSync(
    openssl,
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-config',
      config,
      '-subj',
      '/CN=local-fixture',
      '-extensions',
      'ext',
      '-keyout',
      key,
      '-out',
      cert,
    ],
    { windowsHide: true, stdio: 'ignore' }
  );
  return { cert, key };
}
