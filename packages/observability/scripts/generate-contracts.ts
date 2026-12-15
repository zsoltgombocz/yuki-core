/**
 * Write docs/contracts/*.schema.json and openapi.json from the zod schemas.
 * Run with `pnpm contracts`; a test fails when the committed files are stale.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { generateContractFiles } from '../src/openapi.js';

const dir = join(import.meta.dirname, '..', '..', '..', 'docs', 'contracts');
mkdirSync(dir, { recursive: true });
for (const [name, text] of generateContractFiles()) writeFileSync(join(dir, name), text);
process.stdout.write(`wrote ${dir}\n`);
