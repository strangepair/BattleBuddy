import { ApiConfig } from '../config';
import { getAuthToken } from './supabase';

export async function recordEvent(
  userId: string,
  eventType: string,
  metadata: Record<string, unknown> = {},
  occurredAt?: string,
): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const token = await getAuthToken();
    if (!token) return null;
    const response = await fetch(`${ApiConfig.CHAT_URL}/events`, {
      method: 'POST',
      signal: controller.signal,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ userId, eventType, occurredAt: occurredAt || new Date().toISOString(), metadata }),
    });
    if (!response.ok) return null;
    const result = await response.json();
    return result.success === true && typeof result.entry?.id === 'string'
      ? result.entry.id : null;
  } catch (err) {
    console.warn('[eventService] Failed to log event:', err);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// Compatibility for legacy callers that do not display a receipt.
export async function logEvent(...args: Parameters<typeof recordEvent>): Promise<void> {
  await recordEvent(...args);
}

export interface BBEvent {
  id: string;
  event_type: string;
  occurred_at: string;
  metadata?: Record<string, unknown>;
}

/** Recent raw events — feeds the "Where you stand" tiles (today's count,
    urges ridden out this week), mirroring the web head's refreshStats. */
export async function fetchRecentEvents(
  userId: string | null,
  limit = 300,
  eventType?: string,
): Promise<BBEvent[]> {
  if (!userId) return [];
  try {
    const token = await getAuthToken();
    if (!token) return [];
    const tz = (() => {
      try { return Intl.DateTimeFormat().resolvedOptions().timeZone; } catch { return 'America/Chicago'; }
    })();
    const filter = eventType ? '&eventTypes=' + encodeURIComponent(eventType) : '';
    const res = await fetch(
      `${ApiConfig.CHAT_URL}/events?userId=${encodeURIComponent(userId)}&limit=${limit}&timezone=${encodeURIComponent(tz)}${filter}`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    if (!res.ok) return [];
    const json = await res.json();
    return Array.isArray(json.events) ? json.events : [];
  } catch {
    return [];
  }
}
