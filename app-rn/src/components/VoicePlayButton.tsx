import React from 'react';
import { Pressable, ActivityIndicator } from 'react-native';
import { Volume2, Pause } from 'lucide-react-native';
import { createAudioPlayer, type AudioPlayer } from 'expo-audio';
import { useTheme } from '../theme/ThemeProvider';
import { takeVoice, ensureAudioMode, prefetchVoice } from '../utils/voiceCache';

// Module-level single-voice guard: only ONE voice may play app-wide at a time.
// Without this, opening a profile repeatedly (or multiple buttons auto-playing —
// grid card + AboutUserSheet + CardStack) stacked overlapping audio. Starting a
// new playback stops whatever instance was playing.
let activeVoiceStop: (() => void) | null = null;

/**
 * Tap-to-play a voice-intro URL. Toggles play/stop, auto-unloads on finish and
 * on unmount. `autoPlay` plays once on mount (used by Nearby auto-play).
 * `preload` warms the voiceCache (shouldPlay:false) on mount so the first tap is
 * instant instead of a 3–4s download+decode — used by chat voice messages, where
 * nothing else prefetches (the Nearby grid/deck call prefetchMany themselves).
 */
export function VoicePlayButton({
  url,
  size = 18,
  color,
  autoPlay = false,
  preload = false,
  onPlayingChange,
}: {
  url: string;
  size?: number;
  color?: string;
  autoPlay?: boolean;
  preload?: boolean;
  onPlayingChange?: (playing: boolean) => void;
}) {
  const theme = useTheme();
  const soundRef = React.useRef<AudioPlayer | null>(null);
  // addListener returns a subscription; detaching needs the handle, where
  // expo-av let us pass null to setOnPlaybackStatusUpdate.
  const statusSubRef = React.useRef<{ remove: () => void } | null>(null);
  // Guards a second play() from racing in while the first is still loading
  // (rapid double-tap / re-entry) — that's what produced stacked playback.
  const loadingRef = React.useRef(false);
  const [playing, setPlaying] = React.useState(false);
  // Visible loading state so a cold (un-preloaded) tap shows a spinner instead
  // of looking unresponsive/broken while the file downloads.
  const [loading, setLoading] = React.useState(false);
  const c = color ?? theme.colors.primary;

  const set = (v: boolean) => {
    setPlaying(v);
    onPlayingChange?.(v);
  };

  // Fires if playback never actually starts — see `armWatchdog`.
  const watchdogRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearWatchdog = React.useCallback(() => {
    if (watchdogRef.current) clearTimeout(watchdogRef.current);
    watchdogRef.current = null;
  }, []);

  /**
   * Reset the UI *synchronously*, then release in the background.
   *
   * The unload used to be awaited before flipping `playing` back to
   * false. When the native call hung (a player wedged mid-prepare on Android)
   * the button was stuck showing ⏸ forever and every further tap re-entered
   * the same hanging await — the "pause doesn't respond" half of the bug.
   * Nothing here needs the unload to have completed, so don't wait for it.
   */
  const stop = React.useCallback(() => {
    if (activeVoiceStop === stop) activeVoiceStop = null;
    clearWatchdog();
    const s = soundRef.current;
    soundRef.current = null;
    loadingRef.current = false;
    setLoading(false);
    set(false);
    statusSubRef.current?.remove();
    statusSubRef.current = null;
    if (s) {
      try { s.remove(); } catch { /* already released */ }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clearWatchdog]);

  /**
   * Tear everything down if the sound hasn't reported `isPlaying` within
   * `ms`. Covers the case where a play/replay call neither resolves nor
   * rejects (Android ExoPlayer stalls on a re-used, never-played Sound):
   * previously that left the button pinned at ⏸ with no audio, forever.
   */
  const armWatchdog = React.useCallback((ms: number) => {
    clearWatchdog();
    watchdogRef.current = setTimeout(() => { stop(); }, ms);
  }, [clearWatchdog, stop]);

  /**
   * Drive `playing` from the *actual* playback status rather than optimistically
   * from the fact that we called play(). A status carrying an error, or a loaded
   * sound that has stopped without finishing, now resets the button instead of
   * leaving it stuck in the playing state.
   */
  const attachStatus = React.useCallback((sound: AudioPlayer) => {
    statusSubRef.current?.remove();
    statusSubRef.current = sound.addListener('playbackStatusUpdate', (s) => {
      if (!s.isLoaded) return;
      if (s.didJustFinish) { stop(); return; }
      // expo-audio calls it `playing`; expo-av called it `isPlaying`.
      if (s.playing) { clearWatchdog(); set(true); }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stop, clearWatchdog]);

  const play = React.useCallback(async () => {
    if (!url) return;
    if (soundRef.current) { stop(); return; }     // already playing → toggle off
    if (loadingRef.current) return;               // a load is already in flight
    // Single-voice guard: stop whatever other instance is currently playing.
    if (activeVoiceStop && activeVoiceStop !== stop) activeVoiceStop();
    activeVoiceStop = stop;
    loadingRef.current = true;
    try {
      // The session must be (re)asserted on BOTH paths. The fast path used to
      // skip it, so a voice intro played straight after a recording session
      // inherited the recorder's earpiece routing and was silent.
      await ensureAudioMode();
      // Fast path: a preloaded sound (prefetched while the card was visible)
      // is already decoded — just replay it. Saves the 3–4s download+decode.
      // Only trust it if it's *still* loaded; a player released out
      // from under us replays into silence.
      const pre = takeVoice(url);
      let sound: AudioPlayer | null = null;
      if (pre) {
        // `isLoaded` is a plain property now, not a promise, so the old 800ms
        // race against a getStatusAsync() that might never settle is gone —
        // there is nothing left to hang on. Reading it can still throw if the
        // player was released out from under us, which counts as unusable.
        let ready = false;
        try { ready = pre.isLoaded; } catch { ready = false; }
        if (ready) {
          sound = pre;
          soundRef.current = sound;
          attachStatus(sound);
          armWatchdog(6000);
          // Preloaded players already tick at 50ms (set in voiceCache, where
          // they are constructed — updateInterval has no setter).
          sound.seekTo(0).catch(() => {});
          sound.play();
          if (sound.playing) { clearWatchdog(); set(true); }
          return;
        }
        try { pre.remove(); } catch { /* ignore */ } // stale — refetch below
      }
      // Slow path: not preloaded (e.g. opened from the grid). shouldPlay:true
      // starts on load — one bridge round-trip instead of load-then-play. Show
      // a spinner while it downloads so the tap doesn't look dead.
      setLoading(true);
      // createAudioPlayer does not auto-play, so unlike expo-av's
      // shouldPlay:true this is create-then-play.
      sound = createAudioPlayer({ uri: url }, { updateInterval: 50 });
      soundRef.current = sound;
      attachStatus(sound);
      armWatchdog(6000);
      sound.play();
      if (sound.playing) { clearWatchdog(); set(true); }
    } catch {
      stop();
    } finally {
      loadingRef.current = false;
      setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, stop, attachStatus, armWatchdog, clearWatchdog]);

  // Auto-play once on mount when requested; otherwise warm the cache when
  // `preload` is set so the first tap replays an already-decoded player. The
  // FlatList only mounts bubbles near the viewport, so this preloads just the
  // visible voice messages rather than the whole chat history.
  React.useEffect(() => {
    if (autoPlay && url) play();
    else if (preload && url) prefetchVoice(url);
    return () => { stop(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <Pressable onPress={play} hitSlop={8}>
      {loading ? (
        <ActivityIndicator size="small" color={c} />
      ) : playing ? (
        <Pause size={size} color={c} strokeWidth={2} fill={c} />
      ) : (
        <Volume2 size={size} color={c} strokeWidth={2} />
      )}
    </Pressable>
  );
}
