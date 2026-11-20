import React from 'react';
import { Alert } from 'react-native';
import {
  useAudioRecorder,
  RecordingPresets,
  setAudioModeAsync,
  requestRecordingPermissionsAsync,
} from 'expo-audio';
import { useTranslation } from 'react-i18next';
import { releasePlaybackAudio } from '../utils/voiceCache';

export const VOICE_MAX_MS = 60000; // 60s cap for a chat voice message
export const VOICE_MIN_MS = 1000;
const BARS = 28;
const TICK_MS = 90;

function meterToLevel(db: number | undefined): number {
  if (typeof db !== 'number') return 0.15;
  return Math.max(0.05, Math.min(1, (db + 60) / 60));
}

export type VoiceRecorderPhase = 'idle' | 'recording' | 'paused';

/**
 * Recording engine shared by the WhatsApp-style hold-to-record composer and
 * (via ChatVoiceRecorderSheet) the tap fallback. HIGH_QUALITY + metering, with
 * a 90ms tick feeding a rolling level window for the live waveform.
 *
 * Ported from expo-av, which was removed in SDK 58 — its Objective-C bridge
 * imports ExpoModulesCore headers that no longer exist. Two shape changes came
 * with expo-audio:
 *
 *  - The recorder is created by a hook, not `new Audio.Recording()` per take,
 *    so one instance is reused across recordings and `prepareToRecordAsync()`
 *    is what re-arms it.
 *  - `useAudioRecorder`'s status listener only reports finish/error, NOT
 *    duration or metering — those live on `getStatus()`. So the waveform polls
 *    on the same 90ms cadence the old `setProgressUpdateInterval(90)` drove.
 *
 * The imperative methods are safe to call from gesture `runOnJS` callbacks.
 */
export function useVoiceRecorder(onMaxReached?: () => void) {
  const { t } = useTranslation();
  const recorder = useAudioRecorder({
    ...RecordingPresets.HIGH_QUALITY,
    isMeteringEnabled: true,
  });
  const tickRef = React.useRef<ReturnType<typeof setInterval> | null>(null);
  const elapsedRef = React.useRef(0);
  const phaseRef = React.useRef<VoiceRecorderPhase>('idle');
  const activeRef = React.useRef(false);
  const maxCbRef = React.useRef(onMaxReached);
  maxCbRef.current = onMaxReached;

  const [elapsed, setElapsed] = React.useState(0);
  const [levels, setLevels] = React.useState<number[]>(Array(BARS).fill(0.1));
  const [phase, setPhaseState] = React.useState<VoiceRecorderPhase>('idle');

  const setPhase = React.useCallback((p: VoiceRecorderPhase) => {
    phaseRef.current = p;
    setPhaseState(p);
  }, []);

  const resetMeters = React.useCallback(() => {
    elapsedRef.current = 0;
    setElapsed(0);
    setLevels(Array(BARS).fill(0.1));
  }, []);

  const stopTicking = React.useCallback(() => {
    if (tickRef.current) {
      clearInterval(tickRef.current);
      tickRef.current = null;
    }
  }, []);

  const startTicking = React.useCallback(() => {
    stopTicking();
    tickRef.current = setInterval(() => {
      let st;
      try {
        st = recorder.getStatus();
      } catch {
        return; // recorder torn down between ticks
      }
      if (!st?.isRecording) return;
      const ms = st.durationMillis || 0;
      elapsedRef.current = ms;
      setElapsed(ms);
      setLevels((prev) => [...prev.slice(1), meterToLevel(st.metering)]);
      if (ms >= VOICE_MAX_MS) maxCbRef.current?.();
    }, TICK_MS);
  }, [recorder, stopTicking]);

  // Hand the session back to playback. Dropping the recording flag alone
  // isn't enough: recording also leaves Android routed for capture, so we
  // re-arm the shared playback mode (which pins loudspeaker output) instead
  // of letting the once-per-launch latch keep the recorder's session.
  const releaseAudio = React.useCallback(async () => {
    await releasePlaybackAudio();
  }, []);

  /** Begin recording. Returns false if permission denied / setup failed. */
  const start = React.useCallback(async (): Promise<boolean> => {
    if (activeRef.current) return false;
    try {
      const perm = await requestRecordingPermissionsAsync();
      if (!perm.granted) {
        Alert.alert(t('profile.voiceIntro.micPermTitle'), t('profile.voiceIntro.micPermBody'));
        return false;
      }
      await setAudioModeAsync({ allowsRecording: true, playsInSilentMode: true });
      await recorder.prepareToRecordAsync();
      recorder.record();
      activeRef.current = true;
      resetMeters();
      startTicking();
      setPhase('recording');
      return true;
    } catch (e: any) {
      Alert.alert(t('profile.voiceIntro.recordFailed'), e?.message ?? '');
      activeRef.current = false;
      stopTicking();
      setPhase('idle');
      return false;
    }
  }, [t, recorder, resetMeters, setPhase, startTicking, stopTicking]);

  /** Stop + release, returning the file uri + clip length. */
  const stop = React.useCallback(async (): Promise<{ uri: string; durationMs: number } | null> => {
    if (!activeRef.current) return null;
    activeRef.current = false;
    stopTicking();
    setPhase('idle');
    let uri: string | null = null;
    try {
      await recorder.stop();
      uri = recorder.uri;
    } catch {}
    await releaseAudio();
    const durationMs = Math.round(elapsedRef.current);
    return uri ? { uri, durationMs } : null;
  }, [recorder, releaseAudio, setPhase, stopTicking]);

  /** Discard the in-progress recording (no callback to the caller). */
  const cancel = React.useCallback(async () => {
    activeRef.current = false;
    stopTicking();
    setPhase('idle');
    try {
      await recorder.stop();
    } catch {}
    await releaseAudio();
    resetMeters();
  }, [recorder, releaseAudio, resetMeters, setPhase, stopTicking]);

  const pause = React.useCallback(async () => {
    try {
      recorder.pause();
      stopTicking();
      setPhase('paused');
    } catch {}
  }, [recorder, setPhase, stopTicking]);

  const resume = React.useCallback(async () => {
    try {
      recorder.record();
      startTicking();
      setPhase('recording');
    } catch {}
  }, [recorder, setPhase, startTicking]);

  // Best-effort cleanup if the owner unmounts mid-recording.
  React.useEffect(() => {
    return () => {
      stopTicking();
      if (activeRef.current) {
        activeRef.current = false;
        recorder.stop().catch(() => {});
      }
      releaseAudio();
    };
  }, [recorder, releaseAudio, stopTicking]);

  return { phase, phaseRef, elapsed, levels, start, stop, cancel, pause, resume };
}
