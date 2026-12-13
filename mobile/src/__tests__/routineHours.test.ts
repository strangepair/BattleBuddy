import { routineHours } from '../services/routineHours';

it('counts each local day once, ignores today and uses only the prior 14 days', () => {
  const now = new Date(2026, 11, 16, 14);
  const rows = [1, 2, 4, 4, 15, 16, 17].map((d, i) => ({
    id: String(i), occurred_at: new Date(2026, 11, d, 8, i).toISOString(),
  }));
  expect(routineHours([...rows, rows[3]], now).recurring)
    .toEqual([{ hour: 8, days: 3, entries: 4 }]);
  expect(routineHours(rows.slice(0, 4), now).recurring).toEqual([]);
});
