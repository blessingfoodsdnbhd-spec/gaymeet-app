import React from 'react';
import { View, Text, Pressable, StyleSheet, Alert, ActivityIndicator } from 'react-native';
import { Mic, Play, Square, RotateCcw } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import {
  useAudioRecorder,
  createAudioPlayer,
  RecordingPresets,
  setAudioModeAsync,
  requestRecordingPermissionsAsync,
  type AudioPlayer,
} from 'expo-audio';

import { Sheet } from '../../components/Sheet';
import { Button } from '../../components/Button';
import { useTheme } from '../../theme/ThemeProvider';
import { uploadVoiceIntro } from '../../api/me';
import { releasePlaybackAudio } from '../../utils/voiceCache';

const MAX_MS = 30000; // 30s cap (was 5s) — auto-stops at MAX_MS via the meter poll
const MIN_MS = 1000;
const BARS = 28;

function meterToLevel(db: number | undefined): number {
  if (typeof db !== 'number') return 0.15;
  // dB roughly -60 (quiet) … 0 (loud) → 0..1.
  return Math.max(0.05, Math.min(1, (db + 60) / 60));
}

type Phase = 'idle' | 'recording' | 'recorded';

/**
 * Bottom-sheet recorder for a 1–5s voice intro. Tap mic to start, auto-stops at
 * 5s (or tap to stop any time after 1s), waveform reflects live mic level, then
 * preview → save. Save is disabled until at least MIN_MS is recorded.
 */
export function VoiceRecorderSheet({
  open,
  onClose,
  onSaved,
}: {
  open: boolean;
  onClose: () => void;
  onSaved: (voiceIntroUrl: string) => void;
}) {
  const theme = useTheme();
  const { t } = useTranslation();
  // expo-audio builds the recorder from a hook (one instance reused across
  // takes) rather than `new Audio.Recording()` per take. `recordingRef` is the
  // double-stop guard the old `recRef = null` assignment used to provide.
  const recorder = useAudioRecorder({
    ...RecordingPresets.HIGH_QUALITY,
    isMeteringEnabled: true,
  });
  const recordingRef = React.useRef(false);
  const tickRef = React.useRef<ReturnType<typeof setInterval> | null>(null);
  const soundRef = React.useRef<AudioPlayer | null>(null);
  const statusSubRef = React.useRef<{ remove: () => void } | null>(null);
  const [phase, setPhase] = React.useState<Phase>('idle');
  const [elapsed, setElapsed] = React.useState(0);
  const [levels, setLevels] = React.useState<number[]>(Array(BARS).fill(0.1));
  const [uri, setUri] = React.useState<string | null>(null);
  const [playing, setPlaying] = React.useState(false);
  const [saving, setSaving] = React.useState(false);

  const reset = React.useCallback(() => {
    setPhase('idle');
    setElapsed(0);
    setLevels(Array(BARS).fill(0.1));
    setUri(null);
    setPlaying(false);
  }, []);

  const stopTicking = React.useCallback(() => {
    if (tickRef.current) { clearInterval(tickRef.current); tickRef.current = null; }
  }, []);

  const cleanup = React.useCallback(async () => {
    stopTicking();
    try {
      if (recordingRef.current) { recordingRef.current = false; await recorder.stop(); }
    } catch {}
    try {
      statusSubRef.current?.remove();
      statusSubRef.current = null;
      soundRef.current?.remove();
      soundRef.current = null;
    } catch {}
    await releasePlaybackAudio();
  }, [recorder, stopTicking]);

  // Reset + tear down whenever the sheet closes.
  React.useEffect(() => {
    if (!open) { cleanup(); reset(); }
    return () => { cleanup(); };
  }, [open, cleanup, reset]);

  const stopRecording = React.useCallback(async () => {
    if (!recordingRef.current) return; // guard against double stop (auto + manual)
    recordingRef.current = false;
    stopTicking();
    try { await recorder.stop(); } catch {}
    await releasePlaybackAudio();
    setUri(recorder.uri ?? null);
    setPhase('recorded');
  }, [recorder, stopTicking]);

  const startRecording = async () => {
    try {
      const perm = await requestRecordingPermissionsAsync();
      if (!perm.granted) {
        Alert.alert(t('profile.voiceIntro.micPermTitle'), t('profile.voiceIntro.micPermBody'));
        return;
      }
      await setAudioModeAsync({ allowsRecording: true, playsInSilentMode: true });
      await recorder.prepareToRecordAsync();
      recorder.record();
      recordingRef.current = true;
      // useAudioRecorder's status listener reports only finish/error — duration
      // and metering live on getStatus(), so the waveform polls at the same
      // 90ms cadence setProgressUpdateInterval(90) used to drive.
      stopTicking();
      tickRef.current = setInterval(() => {
        let st;
        try { st = recorder.getStatus(); } catch { return; }
        if (!st?.isRecording) return;
        const ms = st.durationMillis || 0;
        setElapsed(ms);
        setLevels((prev) => [...prev.slice(1), meterToLevel(st.metering)]);
        if (ms >= MAX_MS) stopRecording();
      }, 90);
      setPhase('recording');
      setElapsed(0);
    } catch (e: any) {
      Alert.alert(t('profile.voiceIntro.recordFailed'), e?.message ?? '');
      reset();
    }
  };

  const playPreview = async () => {
    if (!uri || playing) return;
    try {
      // createAudioPlayer does not auto-play; expo-av's shouldPlay:true became
      // an explicit .play().
      const sound = createAudioPlayer({ uri });
      soundRef.current = sound;
      setPlaying(true);
      statusSubRef.current?.remove();
      statusSubRef.current = sound.addListener('playbackStatusUpdate', (st) => {
        if (st.isLoaded && st.didJustFinish) {
          statusSubRef.current?.remove();
          statusSubRef.current = null;
          try { sound.remove(); } catch { /* ignore */ }
          soundRef.current = null;
          setPlaying(false);
        }
      });
      sound.play();
    } catch {
      setPlaying(false);
    }
  };

  const onSave = async () => {
    if (!uri || saving || elapsed < MIN_MS) return;
    setSaving(true);
    try {
      const { voiceIntroUrl } = await uploadVoiceIntro(uri);
      onSaved(voiceIntroUrl);
      onClose();
    } catch (e: any) {
      Alert.alert(t('profile.voiceIntro.saveFailedTitle'), e?.response?.data?.error ?? e?.message ?? '');
    } finally {
      setSaving(false);
    }
  };

  const secs = (elapsed / 1000).toFixed(1);
  const tooShort = elapsed < MIN_MS;

  return (
    <Sheet open={open} onClose={onClose} maxHeight="62%">
      <View style={{ alignItems: 'center', paddingTop: 6, paddingBottom: 8 }}>
        <Text style={{ fontSize: 17, fontWeight: '800', color: theme.colors.text }}>
          {t('profile.voiceIntro.label')}
        </Text>
        <Text style={{ fontSize: 13, color: theme.colors.muted, marginTop: 4 }}>
          {phase === 'recording'
            ? t('profile.voiceIntro.recording')
            : phase === 'recorded'
              ? `${secs}s`
              : t('profile.voiceIntro.tapToStart')}
        </Text>

        {/* Waveform */}
        <View style={styles.wave}>
          {levels.map((lv, i) => (
            <View
              key={i}
              style={{
                width: 4,
                height: 6 + lv * 46,
                borderRadius: 2,
                backgroundColor: phase === 'idle' ? theme.colors.line : theme.colors.primary,
                opacity: phase === 'idle' ? 0.5 : 1,
              }}
            />
          ))}
        </View>

        {/* Big control button */}
        {phase === 'idle' && (
          <Pressable onPress={startRecording} style={[styles.bigBtn, { backgroundColor: theme.colors.primary }]}>
            <Mic size={34} color="#FFFFFF" strokeWidth={2} />
          </Pressable>
        )}
        {phase === 'recording' && (
          <Pressable onPress={stopRecording} style={[styles.bigBtn, { backgroundColor: theme.colors.accentRose }]}>
            <Square size={28} color="#FFFFFF" strokeWidth={2} fill="#FFFFFF" />
          </Pressable>
        )}
        {phase === 'recorded' && (
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 18, marginTop: 18 }}>
            <Pressable onPress={playPreview} style={[styles.smBtn, { backgroundColor: theme.colors.primarySoft }]}>
              {playing ? <ActivityIndicator color={theme.colors.primaryDeep} /> : <Play size={24} color={theme.colors.primaryDeep} strokeWidth={2} fill={theme.colors.primaryDeep} />}
            </Pressable>
            <Pressable onPress={() => { cleanup(); reset(); }} style={[styles.smBtn, { backgroundColor: theme.colors.surface2 }]}>
              <RotateCcw size={22} color={theme.colors.text2} strokeWidth={2} />
            </Pressable>
          </View>
        )}

        {phase === 'recorded' && (
          <View style={{ width: '100%', marginTop: 22 }}>
            {tooShort && (
              <Text style={{ fontSize: 12.5, color: theme.colors.accentRose, textAlign: 'center', marginBottom: 10 }}>
                {t('profile.voiceIntro.tooShort')}
              </Text>
            )}
            <Button label={t('profile.voiceIntro.save')} onPress={onSave} loading={saving} disabled={tooShort} fullWidth />
          </View>
        )}
      </View>
    </Sheet>
  );
}

const styles = StyleSheet.create({
  wave: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 3,
    height: 56,
    marginTop: 20,
    marginBottom: 8,
  },
  bigBtn: {
    width: 84,
    height: 84,
    borderRadius: 42,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 18,
  },
  smBtn: { width: 56, height: 56, borderRadius: 28, alignItems: 'center', justifyContent: 'center' },
});
