// Regenerates docs/tools.md from the built tool registry:  npm run build && npm run docs
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const { allTools } = await import(join(root, 'dist/server/index.js'));
const { renderToolsDoc } = await import(join(root, 'dist/tools/doc.js'));
mkdirSync(join(root, 'docs'), { recursive: true });
writeFileSync(join(root, 'docs/tools.md'), renderToolsDoc(allTools()));
process.stdout.write('docs/tools.md written\n');
