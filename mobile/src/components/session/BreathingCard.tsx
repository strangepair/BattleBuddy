import { useCallback, useEffect, useRef, useState } from 'react';
import { View, Text, TouchableOpacity, StyleSheet, type LayoutChangeEvent } from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import * as Haptics from 'expo-haptics';
import Animated, {
  Easing,
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';
import { Colors, Radii } from '../../theme';

// Both ratings are optional. Only the person taking the break can say
// whether the urge passed, even when the second rating is lower.
export interface BreathingReport {
  before: number | null;
  after: number | null;
  outcome: 'resisted' | 'ongoing' | 'skip';
}

const BREATH_MS = 3000;
const BREATHS = 3;

type Stage = 'idle' | 'breathing' | 'done' | 'closed';

interface BreathingCardProps {
  onDone: (report: BreathingReport) => void;
}

export default function BreathingCard({ onDone }: BreathingCardProps) {
  const [stage, setStage] = useState<Stage>('idle');
  const [label, setLabel] = useState('How loud is it right now?');
  const [intensity, setIntensity] = useState<number | null>(null);
  const fromRef = useRef<number | null>(null);
  const submitted = useRef(false);
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);

  const scale = useSharedValue(1);
  const circleStyle = useAnimatedStyle(() => ({ transform: [{ scale: scale.value }] }));

  useEffect(() => {
    return () => timers.current.forEach(clearTimeout);
  }, []);

  const schedule = (fn: () => void, ms: number) => {
    timers.current.push(setTimeout(fn, ms));
  };

  const finish = (outcome: BreathingReport['outcome']) => {
    if (submitted.current) return;
    submitted.current = true;
    setStage('closed');
    onDone({ before: fromRef.current, after: intensity, outcome });
  };

  const start = useCallback(() => {
    if (stage !== 'idle') return;
    fromRef.current = intensity;
    setStage('breathing');
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});

    let breath = 0;
    const cycle = () => {
      breath++;
      setLabel(`Breath ${breath} of ${BREATHS} — in…`);
      // A light pulse marks each inhale — pacing you can feel with eyes shut.
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
      scale.value = withTiming(1.35, { duration: BREATH_MS, easing: Easing.inOut(Easing.ease) });
      schedule(() => {
        setLabel(`Breath ${breath} of ${BREATHS} — out…`);
        scale.value = withTiming(1, { duration: BREATH_MS, easing: Easing.inOut(Easing.ease) });
        schedule(() => {
          if (breath < BREATHS) {
            cycle();
          } else {
            setLabel('Where is it now?');
            setIntensity(null);
            setStage('done');
            Haptics.selectionAsync().catch(() => {});
          }
        }, BREATH_MS);
      }, BREATH_MS);
    };
    cycle();
  }, [stage, intensity, scale]);

  return (
    <View style={styles.card}>
      <Text style={styles.title}>Rule of Three</Text>
      <Text style={styles.sub}>Three seconds in, three seconds out. Ratings are optional.</Text>

      <View style={styles.stage}>
        <Animated.View style={[styles.circle, circleStyle]} />
        <Text style={styles.label}>{label}</Text>
      </View>

      <IntensitySlider
        value={intensity}
        onChange={setIntensity}
        disabled={stage === 'breathing' || stage === 'closed'}
      />

      {stage === 'done' ? (
        <View style={styles.choices}>
          <TouchableOpacity accessibilityRole="button" style={styles.cta} onPress={() => finish('resisted')}>
            <Text style={styles.ctaLabel}>I rode it out</Text>
          </TouchableOpacity>
          <TouchableOpacity accessibilityRole="button" style={[styles.cta, styles.secondary]} onPress={() => finish('ongoing')}>
            <Text style={styles.ctaLabel}>Still feeling it</Text>
          </TouchableOpacity>
        </View>
      ) : (
        <TouchableOpacity
          accessibilityRole="button"
          style={[styles.cta, stage !== 'idle' && styles.ctaQuiet]}
          onPress={start}
          disabled={stage !== 'idle'}
        >
          <Text style={styles.ctaLabel}>{stage === 'idle' ? 'Start the three' : 'Breathing…'}</Text>
        </TouchableOpacity>
      )}
      <TouchableOpacity accessibilityRole="button" style={styles.skip} onPress={() => finish('skip')}>
        <Text style={styles.skipText}>Close without logging</Text>
      </TouchableOpacity>
    </View>
  );
}

// A 0–10 slider built on the pan gesture — nothing heavier is installed,
// and a receipt-grade rating doesn't need more precision than a thumb drag.
function IntensitySlider({
  value,
  onChange,
  disabled,
}: {
  value: number | null;
  onChange: (v: number) => void;
  disabled: boolean;
}) {
  const [trackWidth, setTrackWidth] = useState(0);

  const onLayout = (e: LayoutChangeEvent) => setTrackWidth(e.nativeEvent.layout.width);

  const setFromX = useCallback(
    (x: number) => {
      if (!trackWidth) return;
      const v = Math.round(Math.min(1, Math.max(0, x / trackWidth)) * 10);
      onChange(v);
    },
    [trackWidth, onChange],
  );

  const pan = Gesture.Pan()
    .enabled(!disabled)
    .onBegin((e) => {
      'worklet';
      runOnJS(setFromX)(e.x);
    })
    .onUpdate((e) => {
      'worklet';
      runOnJS(setFromX)(e.x);
    });

  return (
    <View style={styles.sliderRow}>
      <Text style={styles.sliderLabel}>Urge · 0–10</Text>
      <GestureDetector gesture={pan}>
        <View
          style={styles.track} onLayout={onLayout} collapsable={false}
          accessible accessibilityRole="adjustable" accessibilityLabel="Urge intensity"
          accessibilityState={{ disabled }}
          accessibilityValue={value === null ? { text: 'Unrated' } : { min: 0, max: 10, now: value }}
          accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }]}
          onAccessibilityAction={({ nativeEvent }) => {
            if (disabled) return;
            const step = nativeEvent.actionName === 'increment' ? 1 : -1;
            onChange(Math.max(0, Math.min(10, (value ?? 0) + step)));
          }}
        >
          <View style={styles.trackLine} />
          {value !== null && <View style={[styles.fill, { width: `${value * 10}%` }]} />}
          {value !== null && <View style={[styles.thumb, { left: `${value * 10}%` }]} />}
        </View>
      </GestureDetector>
      <Text style={styles.sliderValue}>{value ?? '–'}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: 'rgba(35,35,38,0.96)',
    borderRadius: Radii.md,
    borderWidth: 1,
    borderColor: Colors.surfaceBorder,
    padding: 16,
    marginBottom: 8,
    gap: 8,
    alignSelf: 'stretch',
  },
  title: {
    fontSize: 15,
    fontWeight: '700',
    color: Colors.textPrimary,
  },
  sub: {
    fontSize: 12,
    color: Colors.textSecondary,
    lineHeight: 17,
  },
  stage: {
    alignItems: 'center',
    gap: 12,
    paddingVertical: 14,
  },
  circle: {
    width: 72,
    height: 72,
    borderRadius: 36,
    backgroundColor: 'rgba(91,159,255,0.25)',
    borderWidth: 2,
    borderColor: Colors.stateIdle,
  },
  label: {
    fontSize: 14,
    fontWeight: '600',
    color: Colors.textPrimary,
  },
  sliderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  sliderLabel: {
    fontSize: 12,
    color: Colors.textSecondary,
  },
  track: {
    flex: 1,
    height: 44,
    justifyContent: 'center',
  },
  trackLine: {
    position: 'absolute',
    left: 0,
    right: 0,
    height: 4,
    borderRadius: 2,
    backgroundColor: Colors.surfaceLight,
  },
  fill: {
    position: 'absolute',
    left: 0,
    height: 4,
    borderRadius: 2,
    backgroundColor: Colors.coral,
  },
  thumb: {
    position: 'absolute',
    width: 18,
    height: 18,
    borderRadius: 9,
    marginLeft: -9,
    backgroundColor: Colors.textPrimary,
  },
  sliderValue: {
    width: 20,
    textAlign: 'right',
    fontSize: 14,
    fontWeight: '700',
    color: Colors.coral,
  },
  choices: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  secondary: { backgroundColor: Colors.surfaceLight },
  skip: { minHeight: 44, justifyContent: 'center', alignSelf: 'flex-start' },
  skipText: { color: Colors.coralSoft, fontSize: 14 },
  cta: {
    minHeight: 44,
    justifyContent: 'center',
    alignSelf: 'flex-start',
    backgroundColor: Colors.coral,
    borderRadius: 999,
    paddingVertical: 10,
    paddingHorizontal: 18,
  },
  ctaQuiet: {
    opacity: 0.55,
  },
  ctaLabel: {
    fontSize: 14,
    fontWeight: '700',
    color: Colors.textPrimary,
  },
});
