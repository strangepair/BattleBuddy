import { readFileSync } from 'node:fs';

// Only reviewed, packaged modules are loadable. Never resolve a request
// parameter, a profile note or model text as a filename.
const smoking = JSON.parse(readFileSync(
  new URL('./prompts/modules/quit-smoking.json', import.meta.url), 'utf8'
));

const catalog = new Map([[smoking.id, smoking]]);
export const activeModule = catalog.get('quit-smoking');

export function publicModule({ id, version, goal, title, moments }) {
  return { id, version, goal, title, moments };
}

export function moduleGuidance(module) {
  return [module.title, ...module.guidance].join('\n');
}

// Render only allowlisted labels. No free text from event metadata can
// become system instructions. A rating describes fit, never an outcome.
export function feedbackContext(module, rows, now = Date.now()) {
  const seen = new Set();
  const examples = [];
  for (const row of rows) {
    const m = row.metadata;
    const age = now - Date.parse(row.occurred_at);
    if (row.event_type !== 'routine_feedback' || !Number.isFinite(age) ||
        age < 0 || age > 28 * 86400000 || m?.module_id !== module.id ||
        m.module_version !== module.version || typeof m.helpful !== 'boolean') continue;
    const moment = module.moments.find(item => item.id === m.moment_id);
    const idea = moment?.ideas.find(item => item.id === m.idea_id);
    if (!idea || seen.has(moment.id)) continue;
    seen.add(moment.id);
    examples.push(moment.label + ' — ' + idea.title + (m.helpful ? ' (helped)' : ' (did not help)'));
    if (examples.length === 3) break;
  }
  if (!examples.length) return '';
  return 'Recent personal feedback on break ideas: ' + examples.join('. ') +
    '. Use only when relevant. These are past ratings, never proof of a current urge, an avoided cigarette or a successful treatment.';
}
