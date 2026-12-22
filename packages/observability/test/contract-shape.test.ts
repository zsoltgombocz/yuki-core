import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  contractBreaks,
  contractShape,
  schemaFields,
  type ContractShape,
} from '../src/contract-shape.js';
import { CONTRACT_VERSION } from '../src/contracts.js';
import { generateContractFiles } from '../src/openapi.js';
import { REPO } from './helpers.js';

const major = Number(CONTRACT_VERSION.split('.')[0]);

describe('contract compatibility within a major version', () => {
  it('the published contracts keep every field, type and operation of the frozen shape', () => {
    const frozen = JSON.parse(
      readFileSync(join(REPO, 'docs', 'contracts', 'frozen.json'), 'utf8'),
    ) as ContractShape;
    // A new major version starts a new baseline: run `pnpm contracts:freeze`.
    expect(frozen.major, 'frozen.json is of another major version').toBe(major);
    expect(contractBreaks(frozen, contractShape(generateContractFiles(), major))).toEqual([]);
  });
});

const response = (schema: object): ContractShape => ({
  major: 2,
  schemas: { 'thing.schema.json': schemaFields(JSON.parse(JSON.stringify(schema)) as never) },
  operations: {},
});
const request = (schema: object): ContractShape => ({
  major: 2,
  schemas: {
    'thing-params.schema.json': schemaFields(JSON.parse(JSON.stringify(schema)) as never),
  },
  operations: {},
});
const obj = (properties: Record<string, object>, required: string[] = Object.keys(properties)) => ({
  type: 'object',
  properties,
  required,
});

describe('what breaks a client', () => {
  const base = obj({
    id: { type: 'string' },
    kind: { type: 'string', enum: ['a', 'b'] },
    items: { type: 'array', items: obj({ n: { type: 'integer' } }) },
  });

  it('a response may gain fields and enum values, nothing else', () => {
    const grown = obj({
      id: { type: 'string' },
      kind: { type: 'string', enum: ['a', 'b', 'c'] },
      items: { type: 'array', items: obj({ n: { type: 'integer' }, m: { type: 'string' } }) },
      extra: { type: 'number' },
    });
    expect(contractBreaks(response(base), response(grown))).toEqual([]);
    const broken = obj(
      {
        id: { anyOf: [{ type: 'string' }, { type: 'null' }] },
        kind: { type: 'string', enum: ['a', 'b'] },
        items: { type: 'array', items: obj({}) },
      },
      ['id', 'kind'],
    );
    expect(contractBreaks(response(base), response(broken))).toEqual([
      'thing.schema.json id: may now be null|string',
      'thing.schema.json items: no longer always present',
      'thing.schema.json items[].n: removed',
    ]);
  });

  it('a request may gain optional fields and accept more, never demand more', () => {
    const params = obj({ id: { type: 'string' }, mode: { type: 'string', enum: ['x', 'y'] } }, [
      'id',
    ]);
    const looser = obj(
      {
        id: { type: 'string' },
        mode: { type: 'string', enum: ['x', 'y', 'z'] },
        note: { type: 'string' },
      },
      ['id'],
    );
    expect(contractBreaks(request(params), request(looser))).toEqual([]);
    const stricter = obj(
      { id: { type: 'string' }, mode: { type: 'string', enum: ['x'] }, note: { type: 'string' } },
      ['id', 'mode', 'note'],
    );
    expect(contractBreaks(request(params), request(stricter))).toEqual([
      'thing-params.schema.json mode: now required',
      'thing-params.schema.json mode: no longer accepts a value it did',
      'thing-params.schema.json note: new required field',
    ]);
  });

  it('an operation or a parameter may not go away or become required', () => {
    const frozen: ContractShape = {
      major: 2,
      schemas: {},
      operations: { 'GET /turns': { 'query:limit': false }, 'GET /status': {} },
    };
    const now: ContractShape = {
      major: 2,
      schemas: {},
      operations: { 'GET /turns': { 'query:limit': true, 'query:from': false } },
    };
    expect(contractBreaks(frozen, now)).toEqual([
      'GET /turns query:limit: now required',
      'GET /status: removed',
    ]);
  });
});
