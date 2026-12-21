// Regenerates docs/tools.md from the built tool registry:  npm run build && npm run docs
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const { allTools } = await import(pathToFileURL(join(root, 'dist/server/index.js')).href);
const { renderToolsDoc } = await import(pathToFileURL(join(root, 'dist/tools/doc.js')).href);
mkdirSync(join(root, 'docs'), { recursive: true });
writeFileSync(join(root, 'docs/tools.md'), renderToolsDoc(allTools()));
process.stdout.write('docs/tools.md written\n');
