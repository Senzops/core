// Installs the workspace rules and agents in the folder that holds all Senzor
// repos, so they apply everywhere and not only in backend/.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workspace = path.dirname(repo);
if (!fs.existsSync(path.join(workspace, 'frontend'))) {
  console.error(`${workspace} does not look like the Senzor workspace (no frontend folder).`);
  process.exit(1);
}

const target = path.join(workspace, 'CLAUDE.md');
if (fs.existsSync(target) && !fs.readFileSync(target, 'utf8').startsWith('<!-- Installed by')) {
  console.error(`${target} was not created by this script. Move it first.`);
  process.exit(1);
}
fs.copyFileSync(path.join(repo, 'harness/workspace/CLAUDE.md'), target);

const agents = path.join(workspace, '.claude/agents');
fs.mkdirSync(agents, { recursive: true });
for (const file of fs.readdirSync(path.join(repo, '.claude/agents'))) {
  // Paths in the agents are relative to backend/; the workspace copy says so.
  const text = fs.readFileSync(path.join(repo, '.claude/agents', file), 'utf8')
    .replace(/`(harness\/)/g, '`backend/$1')
    .replace(/`npm run verify`/g, '`npm run verify` (in the repo you changed, if it has one)');
  fs.writeFileSync(path.join(agents, file), text);
}
console.log(`Installed CLAUDE.md and agents in ${workspace}`);
