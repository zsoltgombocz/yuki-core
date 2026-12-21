import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  CONFIG_READ_ONLY,
  configDescriptions,
  configJsonSchema,
  envReferences,
  parseConfigYaml,
} from '@yuki/kernel';
import type { ConfigView } from './contracts.js';

/**
 * The live config file for the web's Settings page: the text and its hash,
 * the file parsed with defaults (or why it does not load), the JSON Schema and
 * each key's meaning (from the example config's comments), the keys the web
 * may not change, and which environment variables the daemon has set. A
 * variable's value never leaves this function: only whether it is set.
 */
export function readConfigView(input: {
  file: string;
  /** `config/example.yaml` of the installed release, for the key descriptions. */
  exampleFile: string;
  env: Readonly<Record<string, string | undefined>>;
}): ConfigView {
  const text = readFileSync(input.file, 'utf8');
  const loaded = parseConfigYaml(text, { env: {}, requireSecrets: false });
  let descriptions: Record<string, string> = {};
  try {
    descriptions = configDescriptions(readFileSync(input.exampleFile, 'utf8'));
  } catch {
    // Without the example file the form still works, without the explanations.
  }
  const config = loaded.ok ? (loaded.value.config as unknown as Record<string, unknown>) : null;
  return {
    file: input.file,
    text,
    base: createHash('sha256').update(text, 'utf8').digest('hex'),
    config,
    problems: loaded.ok
      ? []
      : loaded.error.issues.length > 0
        ? loaded.error.issues.map((i) => (i.path === '' ? i.message : `${i.path}: ${i.message}`))
        : [loaded.error.message],
    deprecations: loaded.ok ? loaded.value.deprecations : [],
    schema: configJsonSchema(),
    descriptions,
    readOnly: [...CONFIG_READ_ONLY],
    env: envReferences(config ?? {}).map((r) => ({
      ...r,
      set: (input.env[r.name] ?? '') !== '',
    })),
  };
}
