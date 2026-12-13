import { useEffect, useRef, useState } from 'react';
import { Modal, ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { activeModule, selectedMomentsKey } from '../../modules/active';
import { FEEDBACK, loadModule, observations, rankIdeas, recurringMoment,
  type CompanionModule, type Moment } from '../../services/companion';
import { fetchRecentEvents, recordEvent, type BBEvent } from '../../services/eventService';
import { useSessionStore } from '../../stores/sessionStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { useAuthStore } from '../../stores/authStore';
import { Colors, Radii } from '../../theme';
import type { TalkAboutTopic } from './HomeDashboard';

interface Props {
  userId: string;
  onTalk: (topic: TalkAboutTopic) => void;
  onBreathe: () => void;
}

function Action({ label, press, primary, disabled }: {
  label: string; press: () => void; primary?: boolean; disabled?: boolean;
}) {
  return (
    <TouchableOpacity accessibilityRole="button" onPress={press} disabled={disabled}
      style={[styles.action, primary && styles.primary, disabled && styles.disabled]}>
      <Text style={styles.actionText}>{label}</Text>
    </TouchableOpacity>
  );
}

// Mounted with the account id as its React key. An old account's in-flight
// history or feedback cannot update the next account's view.
export default function RoutineBreak({ userId, onTalk, onBreathe }: Props) {
  const { bottom, top } = useSafeAreaInsets();
  const busy = useSessionStore(s => s.isStreaming);
  const developer = useSettingsStore(s => s.developerMode);
  const [catalog, setCatalog] = useState<CompanionModule | null>(null);
  const [loading, setLoading] = useState(true);
  const [rows, setRows] = useState<BBEvent[]>([]);
  const [preferred, setPreferred] = useState<string[]>([]);
  const [visible, setVisible] = useState(false);
  const [moment, setMoment] = useState<Moment | null>(null);
  const [ideaId, setIdeaId] = useState('');
  const [status, setStatus] = useState('');
  const [now, setNow] = useState(Date.now);
  const locked = useRef(false);
  const generation = useRef(0);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let live = true;
    setLoading(true);
    loadModule(activeModule.id).then(data => {
      if (live) { setCatalog(data); setLoading(false); }
    });
    return () => { live = false; };
  }, [attempt]);

  useEffect(() => {
    let live = true;
    AsyncStorage.getItem(selectedMomentsKey(userId, activeModule.id)).then(raw => {
      const ids = JSON.parse(raw || '[]');
      if (live && Array.isArray(ids)) setPreferred(ids);
    }).catch(() => {});
    fetchRecentEvents(userId, 100, FEEDBACK).then(history => {
      if (live) setRows(local => [...local, ...history.filter(r => !local.some(l => l.id === r.id))]);
    });
    const clock = setInterval(() => setNow(Date.now()), 60000);
    return () => { live = false; clearInterval(clock); };
  }, [userId]);

  const history = catalog ? observations(catalog, rows, now) : [];
  const familiar = recurringMoment(history, new Date(now));
  const priority = (m: Moment) => m === familiar ? 2 : Number(preferred.includes(m.id));
  const moments = [...(catalog?.moments ?? [])].sort((a, b) => priority(b) - priority(a));
  const ideas = moment ? rankIdeas(moment, history) : [];
  const current = ideas.find(entry => entry.idea.id === ideaId);
  const select = (next: Moment | null) => {
    generation.current++;
    locked.current = false;
    setStatus('');
    setMoment(next);
    setIdeaId(next ? rankIdeas(next, history)[0].idea.id : '');
  };
  const open = (next: Moment | null) => {
    setNow(Date.now());
    select(next);
    setVisible(true);
  };
  const close = () => { setVisible(false); select(null); };

  const rate = async (helpful: boolean) => {
    if (locked.current || !catalog || !moment || !current) return;
    locked.current = true;
    const turn = generation.current;
    setStatus('Saving…');
    const metadata = { module_id: catalog.id, module_version: catalog.version,
      moment_id: moment.id, idea_id: current.idea.id, helpful };
    const occurred_at = new Date().toISOString();
    const id = await recordEvent(userId, FEEDBACK, metadata, occurred_at);
    if (useAuthStore.getState().user?.id !== userId) return;
    if (id) {
      setRows(previous => [{ id, event_type: FEEDBACK, occurred_at, metadata },
        ...previous.filter(row => row.id !== id)].slice(0, 100));
      setNow(Date.now());
    }
    if (turn === generation.current) {
      setStatus(!id ? 'I couldn’t confirm the save.' : helpful
        ? 'Saved. I’ll remember this for similar moments.' : 'Saved. I’ll give that idea less weight.');
    }
  };

  const talk = () => {
    if (busy || developer) return;
    const topic = {
      title: moment?.label ?? 'Taking a break',
      detail: current ? 'Idea on screen — ' + current.idea.body : 'A quiet minute together',
      userText: 'Can we talk for a bit?',
    };
    close();
    onTalk(topic);
  };

  if (developer) return null;
  return (
    <View style={styles.strip}>
      <Action label="Take a break" press={() => open(null)} primary />
      {familiar ? <Action label={familiar.label + '?'} press={() => open(familiar)} /> : null}
      <Modal visible={visible} transparent animationType="slide" onRequestClose={close}>
        <View style={[styles.scrim, { paddingTop: top + 20 }]}>
          <View style={[styles.sheet, { paddingBottom: bottom + 12 }]}>
            <View style={styles.header}>
              <Text style={styles.title}>{moment?.label ?? 'What’s happening?'}</Text>
              <Action label="Close" press={close} />
            </View>
            <ScrollView contentContainerStyle={styles.content}>
              {moment && current ? (
                <>
                  <Text style={styles.title}>{current.idea.title}</Text>
                  <Text style={styles.body}>{current.idea.body}</Text>
                  {current.total > 0 && !status ? (
                    <Text style={styles.note}>You found this helpful {current.helpful} of {current.total} times in similar moments recently.</Text>
                  ) : null}
                  {status ? <Text accessibilityLiveRegion="polite" style={styles.note}>{status}</Text> : (
                    <>
                      <Text style={styles.note}>If you tried it, how did it go?</Text>
                      <View style={styles.row}>
                        <Action label="Helped" press={() => rate(true)} primary />
                        <Action label="Didn’t help" press={() => rate(false)} />
                      </View>
                    </>
                  )}
                  <View style={styles.row}>
                    {ideas.length > 1 && !status ? <Action label="Different idea" press={() => {
                      const index = ideas.findIndex(item => item.idea.id === ideaId);
                      setIdeaId(ideas[(index + 1) % ideas.length].idea.id);
                    }} /> : null}
                    <Action label="Other moments" press={() => select(null)} />
                  </View>
                </>
              ) : (
                <>
                  {familiar && <Text style={styles.note}>You’ve rated ideas for “{familiar.label}” around this hour on at least three other days.</Text>}
                  <View style={styles.row}>
                    {moments.map(item => <Action key={item.id} label={item.label} press={() => select(item)} />)}
                  </View>
                  {!catalog && (loading ? <Text style={styles.note}>Getting ideas…</Text>
                    : <Action label="Reload ideas" press={() => setAttempt(v => v + 1)} />)}
                </>
              )}
              <View style={styles.row}>
                <Action label={busy ? 'Buddy is replying…' : 'Talk with Buddy'} press={talk} disabled={busy} />
                <Action label="Three breaths" press={() => { close(); onBreathe(); }} />
              </View>
            </ScrollView>
          </View>
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  strip: { flexDirection: 'row', flexWrap: 'wrap', paddingHorizontal: 16, paddingVertical: 4, gap: 8 },
  scrim: { flex: 1, justifyContent: 'flex-end', backgroundColor: 'rgba(0,0,0,0.55)' },
  sheet: { backgroundColor: Colors.background, borderTopLeftRadius: 24, borderTopRightRadius: 24,
    maxHeight: '100%', paddingHorizontal: 20, paddingTop: 16 },
  header: { flexDirection: 'row', alignItems: 'center', gap: 12, marginBottom: 16 },
  content: { gap: 16, paddingBottom: 8 },
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  title: { fontSize: 21, color: Colors.textPrimary, flexShrink: 1, fontWeight: '700' },
  body: { fontSize: 17, color: Colors.textPrimary, lineHeight: 25 },
  note: { fontSize: 15, color: Colors.coralSoft, lineHeight: 21 },
  action: { minHeight: 44, justifyContent: 'center', backgroundColor: Colors.surfaceBorder,
    borderRadius: Radii.full, paddingHorizontal: 16, paddingVertical: 10, maxWidth: '100%' },
  actionText: { fontWeight: '600', color: Colors.textPrimary, fontSize: 15 },
  primary: { backgroundColor: Colors.coral },
  disabled: { opacity: 0.65 },
});
