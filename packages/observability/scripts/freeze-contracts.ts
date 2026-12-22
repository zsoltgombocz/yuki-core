/**
 * Freeze the shape of the current contracts as the compatibility baseline of
 * this major version (docs/contracts/frozen.json). Run with
 * `pnpm contracts:freeze` once when a major version starts; a test then fails
 * when a later change would break a client written against it.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { contractShape } from '../src/contract-shape.js';
import { CONTRACT_VERSION } from '../src/contracts.js';
import { generateContractFiles } from '../src/openapi.js';

const file = join(import.meta.dirname, '..', '..', '..', 'docs', 'contracts', 'frozen.json');
const major = Number(CONTRACT_VERSION.split('.')[0]);
const shape = contractShape(generateContractFiles(), major);
writeFileSync(file, `${JSON.stringify({ frozenAt: CONTRACT_VERSION, ...shape }, null, 1)}\n`);
process.stdout.write(`froze contract ${CONTRACT_VERSION} in ${file}\n`);
