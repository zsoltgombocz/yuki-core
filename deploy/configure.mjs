#!/usr/bin/env node
// Writes a first /etc/yuki/config.yaml from config/example.yaml and the answers
// install.sh collected (README.md). Comments of the example are kept.
// Only non-secret values come in (environment variables below); secrets go to
// /etc/yuki/env, written by install.sh, never here.
//
//   YUKI_OWNER_ID      Discord user id of the owner (digits)
//   YUKI_OWNER_NAME    the owner's display name
//   YUKI_TIMEZONE      IANA time zone
//   YUKI_LOG_CHANNEL Discord channel id for the activity log
//   YUKI_WEB_SEARCH    "1" when a web search key was given
//   YUKI_RESTIC_REPO   restic repository URL (optional)
//   YUKI_RESTIC_REST   "1" when rest-server credentials were given
//
//   node deploy/configure.mjs <example.yaml> <output>
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const { parseDocument } = createRequire(join(root, 'packages/kernel/package.json'))('yaml');

const [example, output] = process.argv.slice(2);
if (!example || !output) {
  console.error('usage: configure.mjs <example.yaml> <output>');
  process.exit(2);
}
const env = process.env;
const ownerId = (env.YUKI_OWNER_ID ?? '').trim();
// YUKI_NAPLO_CHANNEL: the name older installers pass (an installer may set up an older release).
const logChannel = (env.YUKI_LOG_CHANNEL ?? env.YUKI_NAPLO_CHANNEL ?? '').trim();
if (!/^\d{5,25}$/.test(ownerId)) {
  console.error('configure: YUKI_OWNER_ID must be a Discord user id (digits)');
  process.exit(2);
}
if (!/^\d{5,25}$/.test(logChannel)) {
  console.error('configure: YUKI_LOG_CHANNEL must be a Discord channel id (digits)');
  process.exit(2);
}

const doc = parseDocument(readFileSync(example, 'utf8'));
doc.set('timezone', (env.YUKI_TIMEZONE ?? '').trim() || 'UTC');
doc.setIn(['owner', 'person_id'], `discord:${ownerId}`);
doc.setIn(['owner', 'display_name'], (env.YUKI_OWNER_NAME ?? '').trim() || 'Owner');
// Only the owner may DM her at first; others get the redirect line.
doc.setIn(['discord', 'dm', 'allowed'], 'owner_only');
doc.setIn(['discord', 'dm', 'allowlist'], doc.createNode([], { flow: true }));
doc.deleteIn(['discord', 'dm', 'redirect_channel_id']);
// DMs only at first; add channels later (sudoedit /etc/yuki/config.yaml).
doc.setIn(['discord', 'channels'], doc.createNode([], { flow: true }));
doc.setIn(['discord', 'log_channel_id'], logChannel);
doc.setIn(['discord', 'alerts_channel_id'], logChannel);
if (env.YUKI_WEB_SEARCH !== '1') doc.setIn(['tools', 'web_search', 'provider'], 'none');
const repo = (env.YUKI_RESTIC_REPO ?? '').trim();
doc.setIn(
  ['slowloop', 'backup', 'targets'],
  repo === ''
    ? doc.createNode([], { flow: true })
    : doc.createNode([
        {
          name: 'main',
          repository: repo,
          password_env: 'RESTIC_PASSWORD',
          ...(env.YUKI_RESTIC_REST === '1' ? { credentials_env: 'RESTIC_REST_CREDENTIALS' } : {}),
        },
      ]),
);

// Validate with the release's own loader before writing.
const { parseConfigYaml } = await import(join(root, 'packages/kernel/dist/index.js'));
const text = doc.toString();
const parsed = parseConfigYaml(text, { env: {}, baseDir: dirname(output) });
if (!parsed.ok) {
  console.error(
    `configure: the generated config is invalid:\n${JSON.stringify(parsed.error, null, 2)}`,
  );
  process.exit(1);
}
writeFileSync(output, text, { mode: 0o640 });
