import { execFileSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

export async function credentials(dir, prepared = process.env.GROCERY_TEST_PEER_TLS_DIR) {
  const names = ['pi', 'sentinel', 'other'];
  if (!prepared) {
    const openssl = args => execFileSync('openssl', args, { cwd: dir, stdio: 'ignore' });
    openssl(['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-days', '2', '-nodes',
      '-subj', '/CN=Grocery test CA', '-keyout', 'ca.key', '-out', 'ca.pem']);
    await fs.writeFile(path.join(dir, 'extensions'), 'subjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth,clientAuth\n');
    for (const name of names) {
      openssl(['req', '-new', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-subj', '/CN=' + name,
        '-keyout', name + '.key', '-out', name + '.csr']);
      openssl(['x509', '-req', '-in', name + '.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-out', name + '.pem',
        '-days', '2', '-extfile', 'extensions']);
    }
  }
  const source = prepared ?? dir;
  const ca = await fs.readFile(path.join(source, 'ca.pem'));
  const pair = {};
  for (const name of names) {
    const cert = await fs.readFile(path.join(source, name + '.pem'));
    pair[name] = { ca, cert, key: await fs.readFile(path.join(source, name + '.key')),
      fingerprint: new X509Certificate(cert).fingerprint256.replaceAll(':', '').toLowerCase() };
  }
  return pair;
}
