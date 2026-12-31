import { useCallback, useEffect, useRef, useState } from 'react';

// Records one spoken counselor turn and turns it into text via /api/speech-to-text.
// The transcript is handed back to the caller rather than sent, so the counselor
// can read and correct it before it reaches the patient.

export type VoiceInputState = 'idle' | 'recording' | 'transcribing';

// How a recording ended: the counselor clicked stop, or (conversation mode)
// the silence detector decided the turn was over.
export type StopReason = 'manual' | 'auto';

// Conversation mode: once speech has been heard, this much silence starts the
// "sending in..." countdown, and CONFIRM_MS more ends the turn. Speaking again
// during the countdown cancels it.
export const SILENCE_MS = 1500;
export const CONFIRM_MS = 1000;
const VAD_POLL_MS = 100;
// RMS level that counts as speech, raised above the room's own noise floor.
const MIN_SPEECH_RMS = 0.015;

// Long enough for any realistic counseling turn; stops a forgotten mic from
// recording the rest of the session.
const MAX_RECORDING_MS = 3 * 60 * 1000;

// Safari records mp4/aac, Chrome and Firefox webm/opus. The upload needs a
// filename whose extension matches, or the transcription API rejects it.
const PREFERRED_MIME_TYPES = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];

const pickMimeType = (): string | undefined => {
  if (typeof MediaRecorder === 'undefined' || !MediaRecorder.isTypeSupported) return undefined;
  return PREFERRED_MIME_TYPES.find(type => MediaRecorder.isTypeSupported(type));
};

const extensionFor = (mimeType: string): string => {
  if (mimeType.includes('mp4')) return 'mp4';
  if (mimeType.includes('ogg')) return 'ogg';
  if (mimeType.includes('wav')) return 'wav';
  return 'webm';
};

export const isVoiceInputSupported = (): boolean =>
  typeof window !== 'undefined' &&
  typeof MediaRecorder !== 'undefined' &&
  !!navigator.mediaDevices?.getUserMedia;

export function useVoiceInput(onTranscript: (text: string, reason: StopReason) => void) {
  const [state, setState] = useState<VoiceInputState>('idle');
  // Conversation mode only: true while speech is coming in, and the ms left
  // before an automatic send once the counselor has gone quiet.
  const [hearingSpeech, setHearingSpeech] = useState(false);
  const [autoSendInMs, setAutoSendInMs] = useState<number | null>(null);
  // Whether the current conversation-mode recording has picked up any speech.
  const heardSpeechRef = useRef(false);
  const stopReasonRef = useRef<StopReason>('manual');
  // Drop the recording instead of transcribing it (silence-only recordings).
  const discardRef = useRef(false);
  const vadRef = useRef<{ ctx?: AudioContext; poll?: ReturnType<typeof setInterval> }>({});
  const [error, setError] = useState<string | null>(null);
  const [elapsedMs, setElapsedMs] = useState(0);

  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const timersRef = useRef<{ tick?: ReturnType<typeof setInterval>; limit?: ReturnType<typeof setTimeout> }>({});
  // Set when the component goes away mid-recording so the late transcript is dropped.
  const cancelledRef = useRef(false);
  const onTranscriptRef = useRef(onTranscript);
  onTranscriptRef.current = onTranscript;

  const releaseMic = () => {
    clearInterval(timersRef.current.tick);
    clearTimeout(timersRef.current.limit);
    timersRef.current = {};
    clearInterval(vadRef.current.poll);
    void vadRef.current.ctx?.close().catch(() => {});
    vadRef.current = {};
    setHearingSpeech(false);
    setAutoSendInMs(null);
    streamRef.current?.getTracks().forEach(track => track.stop());
    streamRef.current = null;
  };

  const transcribe = async (blob: Blob, reason: StopReason) => {
    setState('transcribing');
    try {
      const form = new FormData();
      form.append('audio', new File([blob], `turn.${extensionFor(blob.type)}`, { type: blob.type }));
      const response = await fetch('/api/speech-to-text', { method: 'POST', body: form });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || `Transcription failed (${response.status})`);
      if (cancelledRef.current) return;
      const text = (data.text as string | undefined)?.trim();
      if (text) {
        onTranscriptRef.current(text, reason);
      } else if (reason === 'manual') {
        setError("Couldn't hear anything in that recording. Try again, a little closer to the mic.");
      }
    } catch (err) {
      if (!cancelledRef.current) {
        setError(err instanceof Error ? err.message : 'Transcription failed.');
      }
    } finally {
      if (!cancelledRef.current) setState('idle');
    }
  };

  const stop = useCallback((reason: StopReason = 'manual') => {
    const recorder = recorderRef.current;
    stopReasonRef.current = reason;
    if (recorder && recorder.state !== 'inactive') recorder.stop();
  }, []);

  // Stop without transcribing: nothing was said, or the session moved on.
  const discard = useCallback(() => {
    const recorder = recorderRef.current;
    discardRef.current = true;
    if (recorder && recorder.state !== 'inactive') recorder.stop();
  }, []);

  // Watch the mic level and end the turn after a pause (conversation mode).
  const watchForPause = (stream: MediaStream, recorder: MediaRecorder) => {
    const AudioCtx = window.AudioContext
      || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    // Opened without a click of its own, so it may start suspended.
    void ctx.resume().catch(() => {});
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 2048;
    ctx.createMediaStreamSource(stream).connect(analyser);
    const samples = new Float32Array(analyser.fftSize);
    const startedAt = Date.now();
    let noiseFloor = 0;
    let heardSpeech = false;
    let lastVoiceAt = 0;

    const poll = setInterval(() => {
      if (recorder.state === 'inactive') return;
      analyser.getFloatTimeDomainData(samples);
      let sum = 0;
      for (const v of samples) sum += v * v;
      const rms = Math.sqrt(sum / samples.length);
      const now = Date.now();
      // Learn the room's background level for the first half second.
      if (now - startedAt < 500) {
        noiseFloor = Math.max(noiseFloor, rms);
        return;
      }
      const speaking = rms > Math.max(MIN_SPEECH_RMS, noiseFloor * 2.5);
      if (speaking) {
        heardSpeech = true;
        heardSpeechRef.current = true;
        lastVoiceAt = now;
        setHearingSpeech(true);
        setAutoSendInMs(null);
        return;
      }
      setHearingSpeech(false);
      if (!heardSpeech) return;
      const quietFor = now - lastVoiceAt;
      if (quietFor >= SILENCE_MS + CONFIRM_MS) {
        clearInterval(poll);
        stop('auto');
      } else if (quietFor >= SILENCE_MS) {
        setAutoSendInMs(SILENCE_MS + CONFIRM_MS - quietFor);
      }
    }, VAD_POLL_MS);

    vadRef.current = { ctx, poll };
    // A recording that never heard speech is dropped, not transcribed: speech
    // models tend to invent words ("Thank you.") from silence.
    clearTimeout(timersRef.current.limit);
    timersRef.current.limit = setTimeout(() => {
      if (heardSpeech) stop('auto');
      else discard();
    }, MAX_RECORDING_MS);
  };

  const start = useCallback(async (options: { autoStop?: boolean } = {}) => {
    if (state !== 'idle') return;
    setError(null);

    if (!isVoiceInputSupported()) {
      setError('Voice input is not supported in this browser. Please type your response.');
      return;
    }

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (err) {
      const denied = err instanceof DOMException && (err.name === 'NotAllowedError' || err.name === 'SecurityError');
      setError(
        denied
          ? 'Microphone access was blocked. Allow it in your browser settings (the icon in the address bar) and try again.'
          : 'No microphone was found.'
      );
      return;
    }

    const mimeType = pickMimeType();
    const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
    streamRef.current = stream;
    recorderRef.current = recorder;
    chunksRef.current = [];
    stopReasonRef.current = 'manual';
    discardRef.current = false;
    heardSpeechRef.current = false;

    recorder.ondataavailable = (e) => {
      if (e.data.size > 0) chunksRef.current.push(e.data);
    };
    recorder.onstop = () => {
      releaseMic();
      recorderRef.current = null;
      if (cancelledRef.current) return;
      if (discardRef.current) {
        discardRef.current = false;
        chunksRef.current = [];
        setState('idle');
        return;
      }
      const reason = stopReasonRef.current;
      const blob = new Blob(chunksRef.current, { type: recorder.mimeType || mimeType || 'audio/webm' });
      chunksRef.current = [];
      if (blob.size === 0) {
        setState('idle');
        if (reason === 'manual') setError("Couldn't hear anything in that recording.");
        return;
      }
      void transcribe(blob, reason);
    };

    recorder.start();
    const startedAt = Date.now();
    setElapsedMs(0);
    setState('recording');
    timersRef.current.tick = setInterval(() => setElapsedMs(Date.now() - startedAt), 250);
    timersRef.current.limit = setTimeout(() => recorder.state !== 'inactive' && recorder.stop(), MAX_RECORDING_MS);
    if (options.autoStop) watchForPause(stream, recorder);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state, stop, discard]);

  // Never leave the mic open after the session view unmounts.
  useEffect(() => {
    cancelledRef.current = false;
    return () => {
      cancelledRef.current = true;
      const recorder = recorderRef.current;
      if (recorder && recorder.state !== 'inactive') recorder.stop();
      releaseMic();
    };
  }, []);

  return {
    state,
    error,
    elapsedMs,
    hearingSpeech,
    autoSendInMs,
    heardSpeech: () => heardSpeechRef.current,
    start,
    stop,
    discard,
    clearError: () => setError(null)
  };
}
