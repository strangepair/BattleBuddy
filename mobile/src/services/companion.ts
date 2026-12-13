import { buddyFetch } from './buddyFetch';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { ApiConfig } from '../config';
import type { BBEvent } from './eventService';

export interface Idea { id: string; title: string; body: string }
export interface Moment { id: string; label: string; ideas: Idea[] }
export interface CompanionModule {
  id: string;
  version: number;
  title: string;
  goal: string;
  moments: Moment[];
}

export const FEEDBACK = 'routine_feedback';

const isText = (v: unknown) => typeof v === 'string' && v.length > 0;
function isModule(m: CompanionModule): boolean {
  return !!m && isText(m.id) && isText(m.title) && isText(m.goal) &&
    Number.isInteger(m.version) && m.version > 0 &&
    Array.isArray(m.moments) && m.moments.length > 0 &&
    m.moments.every(item => !!item && isText(item.id) && isText(item.label) &&
      Array.isArray(item.ideas) && item.ideas.length > 0 &&
      item.ideas.every(idea => !!idea && isText(idea.id) && isText(idea.title) && isText(idea.body)));
}

// Only the public catalog is cached. Personal feedback is never put in this key.
export async function loadModule(moduleId: string): Promise<CompanionModule | null> {
  const key = 'bb_public_module:' + moduleId;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 4000);
  try {
    const response = await buddyFetch(ApiConfig.CHAT_URL + '/companion/module', { signal: controller.signal });
    if (response.ok) {
      const catalog = await response.json();
      if (!isModule(catalog) || catalog.id !== moduleId) return null;
      AsyncStorage.setItem(key, JSON.stringify(catalog)).catch(() => {});
      return catalog;
    }
  } catch {
    // A previous public catalog can still offer a break with no connection.
  } finally {
    clearTimeout(timeout);
  }
  try {
    const cached = JSON.parse((await AsyncStorage.getItem(key)) || 'null');
    return isModule(cached) && cached.id === moduleId ? cached : null;
  } catch {
    return null;
  }
}

// This is a preference signal, never evidence of abstinence or treatment efficacy.
// Only explicit feedback for an existing idea in this module version qualifies.
export function observations(catalog: CompanionModule, rows: BBEvent[], now: number) {
  return rows.flatMap(row => {
    const m = row?.metadata;
    const at = Date.parse(row?.occurred_at);
    if (row?.event_type !== FEEDBACK || !m || m.module_id !== catalog.id ||
        m.module_version !== catalog.version || typeof m.helpful !== 'boolean' ||
        !Number.isFinite(at) || at > now || now - at > 28 * 86400000) return [];
    const moment = catalog.moments.find(item => item.id === m.moment_id);
    const idea = moment?.ideas.find(item => item.id === m.idea_id);
    if (!moment || !idea) return [];
    return [{ moment, idea, helpful: m.helpful, date: new Date(at) }];
  });
}

type History = ReturnType<typeof observations>;

export function rankIdeas(moment: Moment, history: History) {
  return moment.ideas.map(idea => {
    const ratings = history.filter(r => r.moment.id === moment.id && r.idea.id === idea.id);
    const helpful = ratings.filter(r => r.helpful).length;
    return { idea, helpful, total: ratings.length, score: (helpful + 1) / (ratings.length + 2) };
  }).sort((a, b) => b.score - a.score);
}

// A recurring hour earns a shortcut, never a push or an inferred craving.
// Multiple ratings on a single day count once.
export function recurringMoment(history: History, now: Date) {
  const days = new Map<Moment, Set<string>>();
  for (const { moment, date } of history) {
    if (date.getHours() !== now.getHours() || date.toDateString() === now.toDateString()) continue;
    const seen = days.get(moment) ?? new Set<string>();
    seen.add(date.toDateString());
    days.set(moment, seen);
  }
  const candidates = [...days].filter(([, seen]) => seen.size >= 3)
    .sort((a, b) => b[1].size - a[1].size);
  return candidates[0]?.[0];
}
