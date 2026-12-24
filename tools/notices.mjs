import { readFileSync, readdirSync, writeFileSync } from 'node:fs';

const vgm = 'node_modules/vgmstream-lite/';
const files = [
  'licenses/LAU-AGPL-3.0.txt',
  'node_modules/fflate/LICENSE',
  'node_modules/league-tools-web/dist/LICENSE',
  'node_modules/league-tools-web/dist/THIRD_PARTY_NOTICES.txt',
  'node_modules/lol-audio-event-semantics-web/LICENSE',
  'node_modules/lol-audio-event-semantics-web/NOTICE',
  'node_modules/riotmanifest/dist/LICENSE',
  'node_modules/riotmanifest/dist/THIRD_PARTY_NOTICES.txt',
  'node_modules/zstddec/LICENSE',
  vgm + 'LICENSE',
  vgm + 'THIRD_PARTY_NOTICES.md',
  ...readdirSync(vgm + 'LICENSES')
    .sort()
    .map((file) => vgm + 'LICENSES/' + file),
];
writeFileSync('dist/NOTICE.txt', files.map((file) => file + '\n\n' + readFileSync(file, 'utf8')).join('\n\n'));
