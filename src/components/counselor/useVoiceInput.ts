import { useCallback, useEffect, useRef, useState } from 'react';

// Records one spoken counselor turn and turns it into text via /api/speech-to-text.
// The transcript is handed back to the caller rather than sent, so the counselor
// can read and correct it before it reaches the patient.

export type VoiceInputState = 'idle' | 'recording' | 'transcribing';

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

export function useVoiceInput(onTranscript: (text: string) => void) {
  const [state, setState] = useState<VoiceInputState>('idle');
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
    streamRef.current?.getTracks().forEach(track => track.stop());
    streamRef.current = null;
  };

  const transcribe = async (blob: Blob) => {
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
        onTranscriptRef.current(text);
      } else {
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

  const stop = useCallback(() => {
    const recorder = recorderRef.current;
    if (recorder && recorder.state !== 'inactive') recorder.stop();
  }, []);

  const start = useCallback(async () => {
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

    recorder.ondataavailable = (e) => {
      if (e.data.size > 0) chunksRef.current.push(e.data);
    };
    recorder.onstop = () => {
      releaseMic();
      recorderRef.current = null;
      if (cancelledRef.current) return;
      const blob = new Blob(chunksRef.current, { type: recorder.mimeType || mimeType || 'audio/webm' });
      chunksRef.current = [];
      if (blob.size === 0) {
        setState('idle');
        setError("Couldn't hear anything in that recording.");
        return;
      }
      void transcribe(blob);
    };

    recorder.start();
    const startedAt = Date.now();
    setElapsedMs(0);
    setState('recording');
    timersRef.current.tick = setInterval(() => setElapsedMs(Date.now() - startedAt), 250);
    timersRef.current.limit = setTimeout(() => recorder.state !== 'inactive' && recorder.stop(), MAX_RECORDING_MS);
  }, [state]);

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
    start,
    stop,
    clearError: () => setError(null)
  };
}
