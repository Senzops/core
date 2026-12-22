// Validates harness/feature_list.json. Run by `npm run verify`.
import fs from 'node:fs';

const { features } = JSON.parse(fs.readFileSync(new URL('./feature_list.json', import.meta.url), 'utf8'));
const STATUSES = ['todo', 'in_progress', 'review', 'passing'];
const problems = [];
const ids = new Set();

for (const f of features) {
  if (!f.id || !f.behavior || !f.verify) problems.push(`${f.id ?? '(no id)'}: id, behavior and verify are required`);
  if (ids.has(f.id)) problems.push(`${f.id}: duplicate id`);
  ids.add(f.id);
  if (!STATUSES.includes(f.status)) problems.push(`${f.id}: unknown status "${f.status}"`);
  if (f.status === 'passing' && !f.evidence) problems.push(`${f.id}: "passing" needs evidence`);
}
const active = features.filter((f) => f.status === 'in_progress').map((f) => f.id);
if (active.length > 1) problems.push(`only one feature may be in progress: ${active.join(', ')}`);

if (problems.length > 0) {
  console.error(problems.join('\n'));
  process.exit(1);
}
console.log(`harness: ${features.length} features, ${features.filter((f) => f.status === 'passing').length} passing`);
