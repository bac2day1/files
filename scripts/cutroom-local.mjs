// Disposable HTTPS interop host. Only the test digest goes in; never use deployment settings.
import { execFileSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { buildApp } from '../dist/server/app.js';
import { loadConfig } from '../dist/server/config.js';

const digest = process.argv[2];
if (!/^[a-f0-9]{64}$/i.test(digest ?? '')) throw new Error('Supply only the SHA-256 hex digest of a disposable token');
const gitOpenSSL = 'C:\\Program Files\\Git\\usr\\bin\\openssl.exe';
const pem = execFileSync(fs.existsSync(gitOpenSSL) ? gitOpenSSL : 'openssl', [
  'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
  '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1', '-keyout', '-', '-out', '-',
], { stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8' });
const cert = new X509Certificate(pem).toString();
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'files-cutroom-'));
const ca = path.join(dir, 'local-cert.pem');
const config = loadConfig({
  ADMIN_ORIGIN: 'https://localhost:47866', CONTENT_ORIGIN: 'https://127.0.0.1:47866',
  DATA_DIR: dir, GEO_LOOKUP: 'off', CUTROOM_UPLOAD_SHA256: digest,
});
const app = await buildApp(config, { log: () => {} });
try {
  await app.ready();
  fs.writeFileSync(ca, cert);
  const server = https.createServer({ key: pem, cert }, app.routing);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(47866, '127.0.0.1', () => {
      console.log(`Admin: ${config.adminOrigin}\nContent: ${config.contentOrigin}\nTest CA: ${ca}`);
    });
    const stop = () => {
      server.close(resolve);
      server.closeAllConnections();
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    process.once('message', (message) => { if (message === 'stop') stop(); });
  });
} finally {
  await app.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
