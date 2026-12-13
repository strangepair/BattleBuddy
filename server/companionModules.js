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
