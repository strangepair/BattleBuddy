// A repeated hour needs evidence from different local calendar days.
// Multiple entries increase the count but never inflate the day count.
export function routineHours(history: { id: string; occurred_at: string }[], now: Date) {
  const end = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const start = new Date(end);
  start.setDate(start.getDate() - 14);
  const seen = new Set<string>();
  const days = Array.from({ length: 24 }, () => new Set<string>());
  const counts = Array<number>(24).fill(0);
  for (const row of history) {
    const t = new Date(row.occurred_at);
    if (!Number.isFinite(t.getTime()) || t < start || t >= end || seen.has(row.id)) continue;
    seen.add(row.id);
    days[t.getHours()].add(t.toDateString());
    counts[t.getHours()]++;
  }
  const slots = days.map((dates, hour) => ({ hour, days: dates.size, entries: counts[hour] }));
  const recurring = slots.filter(s => s.days >= 3)
    .sort((a,b) => b.days - a.days || b.entries - a.entries || a.hour - b.hour);
  return { slots, recurring };
}
