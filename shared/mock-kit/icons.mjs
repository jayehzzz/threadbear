// Rewrites icons.json: every Lucide icon the desktop app draws, so a mockup
// builds on a machine that has never built the app. Run it when the test says
// one is missing: node shared/mock-kit/icons.mjs
import fs from 'node:fs';
import path from 'node:path';
import { lucide } from './icon-files.mjs';
import { usedIcons } from './tokens.mjs';

const icons = usedIcons().map((name) => {
  const found = lucide(name);
  if (!found) throw new Error(`No picture for IconName::${name}. Run cargo fetch in desktop/, then try again.`);
  return found;
});
icons.sort(([a], [b]) => (a < b ? -1 : 1));
fs.writeFileSync(path.join(import.meta.dirname, 'icons.json'), JSON.stringify(Object.fromEntries(icons), null, 1) + '\n');
console.log(`${icons.length} icons`);
