// API route for speech-to-text: turns a recorded counselor turn into text.
//
// The browser records with MediaRecorder and posts the clip here, rather than
// using the browser's own SpeechRecognition, because that only exists in
// Chrome/Edge and silently sends audio to Google. Doing it server-side works in
// every browser participants use (Safari and Firefox included) and handles
// English, Spanish and mid-sentence switching between them.
import { NextRequest, NextResponse } from 'next/server';
import { OpenAI } from 'openai';

const openai = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY
});

const TRANSCRIBE_MODEL = process.env.OPENAI_TRANSCRIBE_MODEL || 'gpt-4o-mini-transcribe';

// OpenAI rejects uploads over 25 MB. A two-minute Opus clip is well under 2 MB,
// so anything near the limit is a stuck recorder, not a real turn.
const MAX_BYTES = 25 * 1024 * 1024;

// Steers the model toward counseling vocabulary and tells it both languages
// are expected, so a Spanish turn is not "translated" into English.
const TRANSCRIBE_PROMPT =
  'A counselor speaking to a client in a mental health counseling session. ' +
  'The counselor may speak English, Spanish, or switch between them. ' +
  'Transcribe exactly what is said, in the language it is said in.';

export async function POST(request: NextRequest) {
  try {
    const form = await request.formData();
    const audio = form.get('audio');

    if (!(audio instanceof File) || audio.size === 0) {
      return NextResponse.json({ error: 'No audio was received.' }, { status: 400 });
    }
    if (audio.size > MAX_BYTES) {
      return NextResponse.json({ error: 'Recording is too long. Please keep each turn under a few minutes.' }, { status: 413 });
    }

    const result = await openai.audio.transcriptions.create({
      model: TRANSCRIBE_MODEL,
      file: audio,
      prompt: TRANSCRIBE_PROMPT
    });

    return NextResponse.json({ text: result.text.trim() });
  } catch (error: unknown) {
    console.error('Speech-to-text API error:', error);
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    return NextResponse.json(
      { error: 'Failed to transcribe audio: ' + errorMessage },
      { status: 500 }
    );
  }
}
