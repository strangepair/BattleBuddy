import { useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useIsFocused } from '@react-navigation/native';
import ScreenWithEntity from '../../src/components/common/ScreenWithEntity';
import { useSmokingLogs } from '../../src/hooks/useSmokingLogs';
import { activeModule } from '../../src/modules/active';
import { FEEDBACK, loadModule, observations, rankIdeas } from '../../src/services/companion';
import { fetchRecentEvents } from '../../src/services/eventService';
import { routineHours } from '../../src/services/routineHours';
import { useAuthStore } from '../../src/stores/authStore';
import { Colors } from '../../src/theme';

function hourLabel(hour: number) {
  return (hour % 12 || 12) + (hour < 12 ? ' am' : ' pm');
}

function PersonalInsights({ userId }: { userId: string }) {
  const { historyLogs, loading, unavailable } = useSmokingLogs();
  const [picked, setPicked] = useState<number | null>(null);
  const [ratings, setRatings] = useState<ReturnType<typeof observations> | null>(null);
  useEffect(() => {
    let live = true;
    Promise.all([loadModule(activeModule.id), fetchRecentEvents(userId, 100, FEEDBACK)])
      .then(([catalog, events]) => {
        if (live) setRatings(catalog ? observations(catalog, events, Date.now()) : []);
      }).catch(() => { if (live) setRatings([]); });
    return () => { live = false; };
  }, [userId]);

  const { slots, recurring } = routineHours(historyLogs, new Date());
  const focus = slots[picked ?? recurring[0]?.hour ?? 0];
  const favorites = [...new Set((ratings ?? []).map(row => row.moment))]
    .flatMap(moment => rankIdeas(moment, ratings ?? [])
      .filter(r => r.helpful > 0).slice(0, 1).map(r => ({ ...r, moment })))
    .sort((a, b) => b.helpful - a.helpful);

  return (
    <ScrollView contentContainerStyle={styles.page}>
      <Text style={styles.kicker}>PREVIOUS 14 DAYS  ·  LOCAL TIME</Text>
      {loading ? <ActivityIndicator /> : unavailable ?
        <Text style={styles.body}>I couldn’t load your logs. Try refreshing.</Text> :
        !historyLogs.length ?
        <Text style={styles.body}>Log a cigarette when it happens. Once the same hour shows up on three different days, I’ll flag it here so we can plan a break ahead of time.</Text> :
        <View style={styles.card}>
          <Text style={styles.title}>{recurring.length ? 'Times worth planning for' : 'Getting to know your day'}</Text>
          <Text style={styles.body}>Each bar counts days you logged a cigarette in that hour. Tap a bar to see the details.</Text>
          <View style={styles.chart}>
            {slots.map(slot => (
              <Pressable key={slot.hour} accessibilityRole="button"
                accessibilityLabel={hourLabel(slot.hour) + ', logged on ' + slot.days + ' days'}
                accessibilityState={{ selected: slot.hour === focus.hour && (picked !== null || !!recurring.length) }}
                style={styles.column} onPress={() => setPicked(slot.hour)}>
                <View style={[styles.bar, { height: 3 + slot.days * 6,
                  backgroundColor: slot.hour === focus.hour && (picked !== null || recurring.length)
                    ? Colors.coralSoft : slot.days ? Colors.stateIdle : Colors.surfaceLight }]} />
              </Pressable>
            ))}
          </View>
          <View style={styles.axis}>{['12 am', '6 am', 'Noon', '6 pm'].map(h =>
            <Text key={h} style={styles.tick}>{h}</Text>)}</View>
          {picked !== null || recurring.length > 0 ? <>
            <Text style={styles.title}>{hourLabel(focus.hour)} – {hourLabel((focus.hour + 1) % 24)}</Text>
            <Text style={styles.body}>{focus.entries} {focus.entries === 1 ? 'entry' : 'entries'} across {focus.days} {focus.days === 1 ? 'day' : 'days'}</Text>
            {focus.days >= 3 && <Text style={styles.prompt}>Just before {hourLabel(focus.hour)}, try “Take a break” on the home screen. What do you usually want from that break?</Text>}
          </> : <Text style={styles.prompt}>I’ll highlight an hour when it shows up on three separate days.</Text>}
          {recurring.length > 1 && <View style={styles.chips}>{recurring.slice(0,4).map(s =>
            <Pressable key={s.hour} accessibilityRole="button" onPress={() => setPicked(s.hour)} style={styles.chip}>
              <Text style={styles.link}>{hourLabel(s.hour)} · {s.days} days</Text>
            </Pressable>)}</View>}
        </View>}
      <Text style={styles.kicker}>BREAKS YOU RATED  ·  LAST 28 DAYS</Text>
      {ratings === null ? <ActivityIndicator /> : favorites.length ? favorites.map(item =>
        <View style={styles.card} key={item.moment.id}>
          <Text style={styles.link}>{item.moment.label}</Text>
          <Text style={styles.title}>{item.idea.title}</Text>
          <Text style={styles.body}>{item.idea.body}</Text>
          <Text style={styles.prompt}>You chose “Helped” {item.helpful} out of {item.total} {item.total === 1 ? 'time' : 'times'}.</Text>
        </View>) :
        <Text style={styles.body}>Try “Take a break” and tell me what helped. Your recent helpful ratings will show up here.</Text>}
    </ScrollView>
  );
}

export default function InsightsScreen() {
  const id = useAuthStore(s => s.user?.id);
  const focused = useIsFocused();
  const [refresh, setRefresh] = useState(0);
  return (
    <ScreenWithEntity title="Insights" headerRight={
      <Pressable accessibilityRole="button" hitSlop={10} onPress={() => setRefresh(n => n + 1)}>
        <Text style={styles.link}>Refresh</Text>
      </Pressable>}>
      {id && focused ? <PersonalInsights key={id + ':' + refresh} userId={id} /> : null}
    </ScreenWithEntity>
  );
}

const styles = StyleSheet.create({
  page: { padding: 20, paddingBottom: 70, gap: 16 },
  kicker: { fontSize: 12, letterSpacing: 1, fontWeight: '700', color: Colors.coralSoft, marginTop: 10 },
  card: { padding: 18, borderRadius: 20, gap: 10, borderWidth: 1, borderColor: Colors.surfaceBorder, backgroundColor: Colors.surface },
  title: { color: Colors.textPrimary, fontSize: 21, fontWeight: '700' },
  body: { color: '#C5C9D2', fontSize: 16, lineHeight: 23 },
  prompt: { color: Colors.textPrimary, fontSize: 16, lineHeight: 23 },
  chart: { flexDirection: 'row', height: 92 },
  column: { flex: 1, justifyContent: 'flex-end', paddingHorizontal: 1 },
  bar: { borderRadius: 4 },
  axis: { flexDirection: 'row', marginBottom: 6 },
  tick: { flex: 1, color: '#C5C9D2', fontSize: 12 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  chip: { paddingHorizontal: 12, paddingVertical: 12, backgroundColor: Colors.background, borderRadius: 14 },
  link: { color: Colors.coralSoft, fontSize: 15, fontWeight: '600' },
});
