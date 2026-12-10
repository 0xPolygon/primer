import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));

// Dev (tsx/vitest) runs this file from src/companion/; prod runs the bundle
// from dist/, where scripts/build.mjs copies the script to dist/companion/.
const CANDIDATES = [join(HERE, 'v1.js'), join(HERE, 'companion', 'v1.js')];

let loaded: { body: string; hash: string; url: string } | null = null;

/** The companion script and the URL pages load it from. The URL carries a
 *  hash of the script, so a deploy that changes it is never served from a
 *  browser's cached copy of the old one. */
export function companionScript(): { body: string; hash: string; url: string } {
  if (loaded !== null) return loaded;
  for (const p of CANDIDATES) {
    let body: string;
    try {
      body = readFileSync(p, 'utf8');
    } catch {
      continue;
    }
    const hash = createHash('sha256').update(body).digest('hex').slice(0, 12);
    loaded = { body, hash, url: `/companion/v1.js?v=${hash}` };
    return loaded;
  }
  throw new Error(`companion script not found in any candidate: ${CANDIDATES.join(', ')}`);
}
