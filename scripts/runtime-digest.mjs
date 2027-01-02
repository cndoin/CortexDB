import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

// Compare CLI code installed from two platform-specific tarballs. Include the
// file list in the digest, allowing only checkout newline conversion in JS.
export function runtimeDigest(pkg) {
  const root = join(pkg, 'dist');
  const names = readdirSync(root, { recursive: true }).filter(file => file.endsWith('.js'))
    .map(file => file.replaceAll('\\', '/')).sort();
  const sha = createHash('sha256');
  for (const name of names) {
    const source = readFileSync(join(root, name), 'utf8').replaceAll('\r\n', '\n');
    sha.update(JSON.stringify([name, source])).update('\n');
  }
  return { jsFiles: names.length, sha256LF: sha.digest('hex') };
}
