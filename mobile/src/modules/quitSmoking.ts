// Native adapter for the first module. Keep legacy event names stable so
// existing histories and dashboards retain their meaning.
export const quitSmoking = {
  id: 'quit-smoking',
  title: 'Quit smoking',
  introduction: 'Keep the parts of your breaks you enjoy. We’ll find ways to take them without a cigarette.',
  liveUrge: /\b(urges?|cravings?|about to (smoke|light up)|need help|it['’]?s loud|want one)\b/i,
  notLive: /\b(not (trying|resisting)|no (urges?|cravings?)|without (an? )?(urge|craving)|no longer craving)\b/i,
  exerciseEvents: { resisted: 'urge_resisted', ongoing: 'breathing_checkin' },
  triggers: [
    { key: 'stress', label: 'Stress', icon: '😤' },
    { key: 'gap', label: 'Time to fill', icon: '⏳' },
    { key: 'connection', label: 'Wanting company', icon: '💬' },
    { key: 'coffee', label: 'Morning coffee', icon: '☕' },
    { key: 'after_meal', label: 'After meals', icon: '🍽' },
    { key: 'transition', label: 'Between tasks', icon: '⏸' },
  ],
};
