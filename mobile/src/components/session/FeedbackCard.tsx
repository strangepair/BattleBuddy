import { StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { useAuthStore } from '../../stores/authStore';
import { useSessionStore, type StreamCardData } from '../../stores/sessionStore';
import { shareFeedback } from '../../services/feedback';
import { Colors, Radii } from '../../theme';

type Draft = Extract<StreamCardData, { type: 'feedback' }>;

export default function FeedbackCard({ id, draft }: { id: string; draft: Draft }) {
  const owner = useAuthStore(s => s.user?.id);
  if (!owner || owner !== draft.owner) return null;
  const update = (fields: Partial<Draft>) => useSessionStore.setState(state => ({
    messages: state.messages.map(m => m.id === id && m.card?.type === 'feedback'
      ? { ...m, card: { ...m.card, ...fields } } : m),
  }));
  const dismiss = () => useSessionStore.setState(state => ({
    messages: state.messages.filter(m => m.id !== id),
  }));
  const send = async () => {
    const current = useSessionStore.getState().messages.find(m => m.id === id)?.card;
    if (current?.type !== 'feedback' || current.owner !== owner ||
        current.state === 'sending' || current.state === 'sent' || current.state === 'previous' ||
        !current.note.trim()) return;
    update({ state: 'sending' });
    try {
      const result = await shareFeedback(current.owner, id, current.note.trim());
      update({ state: result, note: '' });
    } catch {
      update({ state: 'error' });
    }
  };
  const sending = draft.state === 'sending';
  const done = draft.state === 'sent' || draft.state === 'previous';
  return (
    <View style={styles.box}>
      {done ? (
        <Text accessibilityLiveRegion="polite" style={styles.title}>
          {draft.state === 'sent' ? 'Sent to the development inbox.' : 'The earlier version was already sent.'}
        </Text>
      ) : (
        <>
          <Text style={styles.title}>Share an idea with development?</Text>
          <Text style={styles.detail}>Review the note before sharing. Your chat history won’t be attached.</Text>
          <TextInput accessibilityLabel="Feedback note" multiline editable={!sending}
            style={styles.input} value={draft.note} maxLength={1600}
            onChangeText={note => update({ note, state: 'editing' })} />
          {draft.state === 'error' && (
            <Text accessibilityLiveRegion="polite" style={styles.detail}>Couldn’t confirm delivery. You can retry this note.</Text>
          )}
          <View style={styles.row}>
            <TouchableOpacity accessibilityRole="button" style={styles.button}
              disabled={sending || !draft.note.trim()} onPress={send}>
              <Text style={styles.title}>{sending ? 'Sending…' : 'Share note'}</Text>
            </TouchableOpacity>
            <TouchableOpacity accessibilityRole="button" style={styles.skip} disabled={sending} onPress={dismiss}>
              <Text style={styles.detail}>Keep in chat</Text>
            </TouchableOpacity>
          </View>
        </>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  box: { padding: 14, backgroundColor: Colors.surface, borderRadius: Radii.md, gap: 10, marginBottom: 10 },
  title: { fontSize: 15, fontWeight: '600', color: Colors.textPrimary },
  detail: { fontSize: 14, lineHeight: 20, color: Colors.coralSoft },
  input: { fontSize: 16, color: Colors.textPrimary, backgroundColor: Colors.background,
    padding: 12, borderRadius: Radii.sm, minHeight: 70, maxHeight: 150, textAlignVertical: 'top' },
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: 12 },
  button: { borderRadius: Radii.full, backgroundColor: Colors.coral, minHeight: 44, justifyContent: 'center', paddingHorizontal: 16 },
  skip: { minHeight: 44, justifyContent: 'center', paddingHorizontal: 8 },
});
