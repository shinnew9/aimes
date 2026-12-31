import React, { useState, useEffect, useRef, useCallback } from 'react';
import {
  User,
  Clock,
  Send,
  AlertTriangle,
  CheckCircle,
  RotateCcw,
  Settings,
  Info,
  MessageCircle,
  BarChart3,
  X,
  Volume2,
  Languages,
  Users,
  Sparkles,
  Mic,
  MicOff,
  Square,
  Loader2
} from 'lucide-react';
import { useVoiceInput } from './useVoiceInput';
import { 
  SimulatedPatient, 
  SimulationSession, 
  SimulationMessage, 
  PatientGenerationOptions,
  Gender,
  MentalHealthConcern,
  SessionMemory,
  StoredSimulatedPatient,
  AgeGroup,
  AGE_GROUPS,
  concernsOf,
  lifeStageOf
} from '../../types/SimulatedPatient';
import { PatientSimulationService, PatientResponseError } from '../../services/patientSimulationService';
import { SessionEndDetectionService } from '../../services/sessionEndDetectionService';
import { ConversationAnalysisService } from '../../services/conversationAnalysisService';
import { TrainingSessionService } from '../../services/trainingSessionService';
import { PatientRosterService } from '../../services/patientRosterService';
import { SessionMemoryService } from '../../services/sessionMemoryService';
import { ReturningPatientList } from './ReturningPatientList';
import { SessionSummaryPanel } from './SessionSummaryPanel';
import { PreSessionBriefing } from './PreSessionBriefing';
import { SpanishProficiencyService, SpanishProficiencyResult } from '../../services/spanishProficiencyService';
import { useAuth } from '../../contexts/AuthContext';
import { ConversationFeedback } from '../../types/Feedback';
import { CulturalBackground } from '../../types/User';

// Language the transcript is mirrored into. 'es' renders every English turn in
// Spanish; 'en' renders every Spanish turn in English; null hides translations.
type TranslationTarget = 'es' | 'en';

// Detect the language of a message (simple heuristic).
// Compares how many markers of each language appear rather than tripping on a
// single hit, so a mostly-English turn with a Spanish phrase in it still reads
// as English and still gets translated. Pure, so it lives outside the component
// and stays usable by anything in it regardless of declaration order.
const detectLanguage = (text: string): 'en' | 'es' => {
  const spanishMarkers = /[¿¡ñáéíóú]|\b(que|de|la|el|los|las|un|una|por|para|con|pero|porque|cuando|como|muy|más|mi|tu|su|yo|soy|eres|es|está|estoy|estás|sí|hola|gracias|siento|puedo|quiero|tengo|hacer|todo|nada|bien|familia|hermana|hermano)\b/gi;
  const englishMarkers = /\b(the|and|is|are|was|were|to|of|in|it|that|this|you|i|my|me|for|with|but|not|have|has|feel|feeling|about|just|really|like|know|think|don't|i'm|it's|can't)\b/gi;

  const spanishHits = (text.match(spanishMarkers) || []).length;
  const englishHits = (text.match(englishMarkers) || []).length;

  return spanishHits > englishHits ? 'es' : 'en';
};

// Which language the patient should answer in. Pilot feedback 2.1c: the
// language changed mid-session. A short counselor turn with no clear markers
// ("Claro, sigue", "Ok", "Entiendo") used to count as English, so one brief
// reply flipped a Spanish session to English. The session language now only
// changes when a turn is clearly written in the other language.
const nextSessionLanguage = (text: string, current: 'en' | 'es'): 'en' | 'es' => {
  const spanishHits = (text.match(/[¿¡ñáéíóú]|\b(que|de|la|el|los|las|un|una|por|para|con|pero|porque|cuando|como|muy|más|mi|tu|su|yo|soy|eres|es|está|estoy|estás|sí|hola|gracias|siento|puedo|quiero|tengo|hacer|todo|nada|bien|familia|hermana|hermano)\b/gi) || []).length;
  const englishHits = (text.match(/\b(the|and|is|are|was|were|to|of|in|it|that|this|you|i|my|me|for|with|but|not|have|has|feel|feeling|about|just|really|like|know|think|don't|i'm|it's|can't)\b/gi) || []).length;
  if (spanishHits >= 2 && spanishHits > englishHits * 2) return 'es';
  if (englishHits >= 2 && englishHits > spanishHits * 2) return 'en';
  return current;
};

interface CBTSimulatorContext {
  suggestedConcern: string;
  objective: string;
  tips: string[];
}

interface SimulatedSessionInterfaceProps {
  cbtContext?: CBTSimulatorContext | null;
  onSessionComplete?: (session: SimulationSession) => void;
  onSessionAnalysisReady?: (analysis: ConversationFeedback) => void;
}

/** Causes a retry can plausibly clear. A retired model or an empty account cannot. */
const RETRYABLE_FAILURES = ['rate_limited', 'network', 'empty_reply', 'unknown'];

// Seconds the patient's opening line waits so the counselor can read the intake.
const OPENING_DELAY_SECONDS = 10;

// Plain-language reasons a saved session got no feedback. Mirrors the checks in
// SessionEndDetectionService.validateSessionForAnalysis plus the 6-message floor.
function feedbackGapReasons(messages: SimulationMessage[]): string[] {
  const counselor = messages.filter(m => m.senderType === 'counselor');
  const patient = messages.filter(m => m.senderType === 'patient');
  const reasons: string[] = [];
  if (messages.length < 6) {
    reasons.push(`Feedback needs at least 6 messages in total. This session has ${messages.length}.`);
  }
  if (counselor.length < 3) {
    reasons.push(`Feedback needs at least 3 of your replies. You wrote ${counselor.length}.`);
  }
  if (counselor.length / Math.max(patient.length, 1) > 2) {
    reasons.push('You wrote more than twice as many messages as the client. Leave room for the client to talk.');
  }
  const avg = counselor.reduce((sum, m) => sum + m.content.length, 0) / Math.max(counselor.length, 1);
  if (counselor.length > 0 && avg < 50) {
    reasons.push(`Your replies averaged ${Math.round(avg)} characters. Feedback needs replies of about 50 characters or more on average.`);
  }
  return reasons.length ? reasons : ['The session did not meet the minimum for feedback.'];
}

export const SimulatedSessionInterface: React.FC<SimulatedSessionInterfaceProps> = ({
  cbtContext,
  onSessionComplete,
  onSessionAnalysisReady
}) => {
  const { user } = useAuth();
  
  // Session state
  const [currentSession, setCurrentSession] = useState<SimulationSession | null>(null);
  const [currentPatient, setCurrentPatient] = useState<SimulatedPatient | null>(null);
  const [messages, setMessages] = useState<SimulationMessage[]>([]);
  const [sessionActive, setSessionActive] = useState(false);
  
  // UI state
  const [counselorInput, setCounselorInput] = useState('');
  const [isPatientTyping, setIsPatientTyping] = useState(false);
  // The patient's opening line is held back for a few seconds so the counselor
  // can read the intake card first (pilot meeting, Dec 16). While it is pending
  // the counselor can draft a reply but not send it.
  const [pendingOpening, setPendingOpening] = useState<SimulationMessage | null>(null);
  const [openingCountdown, setOpeningCountdown] = useState(0);
  // True once any part of the pending draft came from the microphone.
  const draftWasDictatedRef = useRef(false);
  // The language the session is being held in; see nextSessionLanguage.
  const sessionLanguageRef = useRef<'en' | 'es'>('en');
  // Conversation mode (meeting, Dec 16): the mic listens on its own, a pause
  // sends the turn, and the patient's reply is read aloud -- no clicking.
  const [conversationMode, setConversationMode] = useState(false);
  // Set when the counselor stops a conversation-mode turn to edit it; listening
  // resumes once that draft is sent or cleared.
  const [holdAutoListen, setHoldAutoListen] = useState(false);
  // Conversation mode only: the counselor muted the mic, like on a call. The
  // patient's replies still play, but the mic stays off until unmuted.
  const [micMuted, setMicMuted] = useState(false);
  // Last patient message that conversation mode has read aloud (or chose not
  // to). The mic only reopens once that message's audio has stopped, so it
  // never records the patient's own voice.
  const autoPlayStartedRef = useRef<string | null>(null);
  const autoSendRef = useRef<(text: string) => void>(() => {});
  const voice = useVoiceInput((text, reason) => {
    draftWasDictatedRef.current = true;
    if (reason === 'auto') {
      autoSendRef.current(text);
      return;
    }
    setCounselorInput(prev => (prev.trim() ? `${prev.trimEnd()} ${text}` : text));
    inputRef.current?.focus();
  });
  const { stop: stopVoice } = voice;
  // Close the mic as soon as the session ends, not only when the view unmounts.
  useEffect(() => {
    if (!sessionActive) stopVoice();
  }, [sessionActive, stopVoice]);
  // A failed patient reply is held here and rendered as an error, never as dialogue.
  const [patientError, setPatientError] = useState<PatientResponseError | null>(null);
  const [failedReply, setFailedReply] = useState<{
    history: SimulationMessage[];
    counselorText: string;
    language: 'en' | 'es';
  } | null>(null);
  const [sessionEndDetected, setSessionEndDetected] = useState(false);
  const [sessionEndConfidence, setSessionEndConfidence] = useState<'high' | 'medium' | 'low' | null>(null);
  const [showPatientInfo, setShowPatientInfo] = useState(false);
  const [showSessionOptions, setShowSessionOptions] = useState(false);
  const [sessionStartTime, setSessionStartTime] = useState<Date | null>(null);
  const [sessionDuration, setSessionDuration] = useState(0);
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [analysisResults, setAnalysisResults] = useState<ConversationFeedback | null>(null);
  const [spanishScore, setSpanishScore] = useState<SpanishProficiencyResult | null>(null);
  const [showAnalysis, setShowAnalysis] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  // Why a saved session got no feedback (too short, etc.), shown in plain words
  // instead of only in the console -- otherwise it looks like nothing was saved.
  const [feedbackSkipped, setFeedbackSkipped] = useState<string[] | null>(null);
  // A failed save keeps the conversation on screen so it can be saved again.
  const [saveError, setSaveError] = useState<string | null>(null);
  
  // Generation options and selection state
  const [generationOptions, setGenerationOptions] = useState<PatientGenerationOptions>({});
  const [showPatientSelection, setShowPatientSelection] = useState(true);

  // Returning-patient state. `activeMemories` is the continuity record for the
  // patient currently in the chair: it is injected into every patient prompt for
  // the rest of the session, and the new memory is appended to it when the
  // session ends.
  const [selectionTab, setSelectionTab] = useState<'new' | 'returning'>('new');
  const [roster, setRoster] = useState<StoredSimulatedPatient[]>([]);
  const [rosterLoading, setRosterLoading] = useState(false);
  const [storedPatientId, setStoredPatientId] = useState<string | null>(null);
  const [activeMemories, setActiveMemories] = useState<SessionMemory[]>([]);
  const [isSummarising, setIsSummarising] = useState(false);
  // The record produced when the session ended, so it can be shown under the
  // transcript instead of only surfacing at the next session.
  const [sessionSummary, setSessionSummary] = useState<SessionMemory | null>(null);
  const [selectedOptions, setSelectedOptions] = useState<PatientGenerationOptions>({});
  
  // Audio state for text-to-speech
  const [playingAudio, setPlayingAudio] = useState<string | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);

  // Translation state for bilingual mediation
  const [translationTarget, setTranslationTarget] = useState<TranslationTarget | null>(null);
  // Keyed by `${messageId}:${target}` so both directions can be cached at once.
  const [translations, setTranslations] = useState<Record<string, string>>({});
  const [pendingTranslations, setPendingTranslations] = useState(0);
  const inFlightTranslations = useRef<Set<string>>(new Set());
  const isTranslatingAll = pendingTranslations > 0;

  // Refs
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  // Pre-select concern when CBT context is provided
  useEffect(() => {
    if (cbtContext?.suggestedConcern) {
      setSelectedOptions(prev => ({
        ...prev,
        concerns: [cbtContext.suggestedConcern as MentalHealthConcern],
      }));
    }
  }, [cbtContext]);

  // Timer for session duration
  useEffect(() => {
    let interval: NodeJS.Timeout | null = null;
    
    if (sessionActive && sessionStartTime) {
      interval = setInterval(() => {
        const now = new Date();
        const duration = Math.floor((now.getTime() - sessionStartTime.getTime()) / 1000);
        setSessionDuration(duration);
      }, 1000);
    }

    return () => {
      if (interval) clearInterval(interval);
    };
  }, [sessionActive, sessionStartTime]);

  // Auto-scroll to bottom
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages]);

  // Cleanup audio on unmount
  useEffect(() => {
    return () => {
      if (audioRef.current) {
        audioRef.current.pause();
        audioRef.current = null;
      }
    };
  }, []);

  // Load the counselor's existing patients. Called when the returning tab is
  // opened and again whenever a session ends, so a patient who has just been
  // seen moves to the top of the list.
  const loadRoster = useCallback(async () => {
    if (!user?.uid) return;
    setRosterLoading(true);
    try {
      setRoster(await PatientRosterService.getRoster(user.uid));
    } finally {
      setRosterLoading(false);
    }
  }, [user?.uid]);

  useEffect(() => {
    if (showPatientSelection && selectionTab === 'returning') {
      loadRoster();
    }
  }, [showPatientSelection, selectionTab, loadRoster]);

  // Reset the per-session continuity state. Shared by both entry points so a new
  // patient can never inherit the previous patient's memories.
  const deliverOpening = useCallback(() => {
    setPendingOpening(prev => {
      if (prev) setMessages([{ ...prev, timestamp: new Date() }]);
      return null;
    });
  }, []);

  useEffect(() => {
    if (!pendingOpening) return;
    if (openingCountdown <= 0) {
      deliverOpening();
      return;
    }
    const tick = setTimeout(() => setOpeningCountdown(c => c - 1), 1000);
    return () => clearTimeout(tick);
  }, [pendingOpening, openingCountdown, deliverOpening]);

  const holdOpening = (opening: SimulationMessage) => {
    setMessages([]);
    setPendingOpening(opening);
    setOpeningCountdown(OPENING_DELAY_SECONDS);
  };

  const resetSessionState = (sessionStartedAt: Date) => {
    setSessionActive(true);
    sessionLanguageRef.current = 'en';
    setSessionStartTime(sessionStartedAt);
    setSessionEndDetected(false);
    setSessionEndConfidence(null);
    setCounselorInput('');
    setShowPatientSelection(false);
    setTranslationTarget(null);
    setSpanishScore(null);
    setTranslations({});
    inFlightTranslations.current.clear();
    setPendingTranslations(0);
    setAnalysisResults(null);
    setFeedbackSkipped(null);
    setSaveError(null);
    setShowAnalysis(false);
    setSessionSummary(null);
    setPatientError(null);
    setFailedReply(null);
  };

  // Start a session with someone the counselor has already met. The persona is
  // reused verbatim from the roster rather than regenerated -- a returning
  // patient with a new backstory is not a returning patient.
  const startSessionWithStoredPatient = async (stored: StoredSimulatedPatient) => {
    try {
      const patient = stored.patient;
      const sessionId = `session_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;

      const session: SimulationSession = {
        id: sessionId,
        counselorId: user?.uid || 'demo',
        simulatedPatient: patient,
        sessionStarted: new Date(),
        messages: [],
        sessionOutcome: 'ongoing',
        storedPatientId: stored.id,
        sessionNumber: stored.memories.length + 1
      };

      const openingMessage: SimulationMessage = {
        id: `msg_${Date.now()}`,
        sessionId,
        content: generateReturningOpeningMessage(patient, stored.memories),
        senderType: 'patient',
        timestamp: new Date(),
        messageNumber: 1
      };

      setCurrentSession(session);
      setCurrentPatient(patient);
      setStoredPatientId(stored.id);
      setActiveMemories(stored.memories);
      holdOpening(openingMessage);
      resetSessionState(new Date());

      console.log('Resumed training with patient:', patient.name,
        `(session ${stored.memories.length + 1})`);
    } catch (error) {
      console.error('Failed to resume training session:', error);
    }
  };

  const deleteStoredPatient = async (stored: StoredSimulatedPatient) => {
    const confirmed = window.confirm(
      `Remove ${stored.patient.name} and their ${stored.memories.length} session ` +
      'summaries from your patient list? This cannot be undone.'
    );
    if (!confirmed) return;
    try {
      await PatientRosterService.deletePatient(stored.id);
      await loadRoster();
    } catch (error) {
      console.error('Failed to delete patient:', error);
    }
  };

  // Start new training session with selected patient characteristics
  const startNewSession = async () => {
    try {
      // Use selected options to generate patient
      const patient = PatientSimulationService.generateRandomPatient(selectedOptions);
      const sessionId = `session_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;

      // Add the persona to the roster now, not at the end of the session, so a
      // session that is abandoned halfway still leaves a patient the counselor
      // can come back to.
      let newStoredPatientId: string | null = null;
      if (user?.uid) {
        try {
          newStoredPatientId = await PatientRosterService.savePatient(user.uid, patient);
        } catch (error) {
          // Continuity is a bonus, not a precondition: if the write fails the
          // session still runs, it just will not be resumable.
          console.error('Could not add this patient to your roster:', error);
        }
      }

      const session: SimulationSession = {
        id: sessionId,
        counselorId: user?.uid || 'demo',
        simulatedPatient: patient,
        sessionStarted: new Date(),
        messages: [],
        sessionOutcome: 'ongoing',
        storedPatientId: newStoredPatientId ?? undefined,
        sessionNumber: 1
      };

      // Generate opening patient message
      const openingMessage: SimulationMessage = {
        id: `msg_${Date.now()}`,
        sessionId,
        content: generateOpeningMessage(patient),
        senderType: 'patient',
        timestamp: new Date(),
        messageNumber: 1
      };

      setCurrentSession(session);
      setCurrentPatient(patient);
      setStoredPatientId(newStoredPatientId);
      setActiveMemories([]);
      holdOpening(openingMessage);
      resetSessionState(new Date());

      console.log('Started new training session with patient:', patient.name);
    } catch (error) {
      console.error('Failed to start training session:', error);
    }
  };

  // Show patient selection screen
  const showSelectionScreen = () => {
    setShowPatientSelection(true);
    setSessionActive(false);
    setCurrentSession(null);
    setCurrentPatient(null);
    setPendingOpening(null);
    setMessages([]);
    setStoredPatientId(null);
    setActiveMemories([]);
    setSessionSummary(null);
    setPatientError(null);
    setFailedReply(null);
  };

  // Ask the simulated patient for a reply.
  //
  // A failure here is shown to the counselor and pauses the session. It used to
  // be swallowed and replaced with one of four hardcoded sentences, which meant
  // a dead API looked like a patient who had gone vague -- participants kept
  // talking to nothing and the turns were saved as if they were real data.
  const requestPatientReply = async (
    history: SimulationMessage[],
    counselorText: string,
    language: 'en' | 'es'
  ) => {
    if (!currentSession || !currentPatient) return;

    setPatientError(null);

    try {
      setIsPatientTyping(true);
      // Instant replies felt robotic in the pre-pilot (feedback 2.1d), so the
      // "typing..." indicator stays up for at least 2-4 s, measured from when
      // the counselor sent. Time the AI already spent counts toward it.
      const replyStartedAt = Date.now();

      const cbtContextString = cbtContext
        ? `The counselor is practicing CBT skills. Objective: ${cbtContext.objective}. Respond in a way that gives the counselor opportunities to practice these CBT techniques.`
        : undefined;

      // Everything the patient remembers about this counselor, rebuilt on every
      // turn so it survives a mid-session re-render and is never silently
      // dropped once the conversation gets long.
      const continuityContext = SessionMemoryService.buildContinuityContext(activeMemories);
      const additionalContext = [continuityContext, cbtContextString]
        .filter(Boolean)
        .join('\n\n') || undefined;

      const patientResponse = await PatientSimulationService.generatePatientResponse(
        currentPatient,
        history,
        counselorText,
        additionalContext,
        language
      );

      // Longer replies take a person longer to type: 2 s floor, up to 4 s.
      const typingMs = 2000 + Math.min(2000, patientResponse.length * 10);
      const remainingMs = typingMs - (Date.now() - replyStartedAt);
      if (remainingMs > 0) {
        await new Promise(resolve => setTimeout(resolve, remainingMs));
      }

      const patientMessage: SimulationMessage = {
        id: `msg_${Date.now()}`,
        sessionId: currentSession.id,
        content: patientResponse,
        senderType: 'patient',
        timestamp: new Date(),
        messageNumber: history.length + 1
      };

      setMessages(prev => [...prev, patientMessage]);
      setFailedReply(null);
    } catch (error) {
      const failure = error instanceof PatientResponseError
        ? error
        : new PatientResponseError({
            failure: 'unknown',
            message: 'The simulated patient could not respond.',
            advice: 'Try again. If it keeps happening, please report it to the research team.',
            model: 'unknown'
          });
      console.error(`Patient reply failed [${failure.failure}] ${failure.detail}`, error);
      setPatientError(failure);
      setFailedReply({ history, counselorText, language });
    } finally {
      setIsPatientTyping(false);
    }
  };

  // Send counselor message
  const sendCounselorMessage = async (spokenText?: string) => {
    const text = (spokenText ?? counselorInput).trim();
    if (!text || !sessionActive || !currentSession || !currentPatient || pendingOpening) return;

    const messageId = `msg_${Date.now()}`;
    const counselorMessage: SimulationMessage = {
      id: messageId,
      sessionId: currentSession.id,
      content: text,
      senderType: 'counselor',
      timestamp: new Date(),
      messageNumber: messages.length + 1,
      inputMode: draftWasDictatedRef.current ? 'voice' : 'typed'
    };

    // Update messages
    const updatedMessages = [...messages, counselorMessage];
    setMessages(updatedMessages);
    if (spokenText === undefined) setCounselorInput('');
    draftWasDictatedRef.current = false;
    setHoldAutoListen(false);

    // Check for session end
    const endDetection = SessionEndDetectionService.detectSessionEnd(text);
    if (endDetection.isSessionEnd) {
      setSessionEndDetected(true);
      setSessionEndConfidence(endDetection.confidence);
      
      if (endDetection.confidence === 'high') {
        // Auto-end session after a delay
        console.log('Auto-ending session in 3 seconds due to high confidence end detection');
        setTimeout(() => {
          console.log('Auto-ending session now');
          endTrainingSession();
        }, 3000);
        return;
      }
    }

    // Answer in the language the counselor is using, without flipping on a
    // short or mixed turn.
    // The first turn sets the language outright ("Hola, José" is enough).
    const isFirstCounselorTurn = !messages.some(m => m.senderType === 'counselor');
    const language = isFirstCounselorTurn
      ? detectLanguage(counselorMessage.content)
      : nextSessionLanguage(counselorMessage.content, sessionLanguageRef.current);
    sessionLanguageRef.current = language;
    await requestPatientReply(updatedMessages, counselorMessage.content, language);
  };

  // Retry the reply that failed, without re-sending the counselor's message.
  const retryPatientReply = async () => {
    if (!failedReply) return;
    await requestPatientReply(
      failedReply.history,
      failedReply.counselorText,
      failedReply.language
    );
  };

  // End training session
  const endTrainingSession = async () => {
    console.log('endTrainingSession called');
    console.log('currentSession:', currentSession);
    console.log('currentPatient:', currentPatient);
    console.log('user:', user);
    console.log('messages length:', messages.length);
    
    if (!currentSession || !currentPatient) {
      console.log('Exiting: Missing session or patient');
      return;
    }

    // Set once the session record is in Firestore. Anything that fails after
    // that point must not offer "save again", or the session is stored twice.
    let saved = false;

    try {
      setSessionActive(false);
      setSaveError(null);
      setFeedbackSkipped(null);
      setPendingOpening(null);
      setIsSaving(true);
      
      const sessionSummary = SessionEndDetectionService.generateSessionSummary(messages);
      const sessionValidation = SessionEndDetectionService.validateSessionForAnalysis(messages);

      // Update session
      const completedSession: SimulationSession = {
        ...currentSession,
        sessionEnded: new Date(),
        messages,
        sessionOutcome: 'completed',
        sessionDuration: sessionSummary.duration
      };

      // Save session to Firestore
      console.log('Saving training session...');
      const savedSessionId = await TrainingSessionService.saveTrainingSession(completedSession);
      completedSession.id = savedSessionId;
      saved = true;

      // Distil the session into the record the NEXT session will be built on.
      // Only worth doing if the counselor actually said something -- a session
      // the counselor never spoke in has nothing to carry forward.
      const counselorSpoke = messages.some(m => m.senderType === 'counselor');
      if (storedPatientId && counselorSpoke) {
        setIsSummarising(true);
        try {
          const sessionMemory = await SessionMemoryService.extractSessionMemory(
            currentPatient,
            messages,
            savedSessionId,
            activeMemories
          );

          await PatientRosterService.appendSessionMemory(storedPatientId, sessionMemory);
          completedSession.sessionMemory = sessionMemory;
          setActiveMemories(prev => [...prev, sessionMemory]);
          setSessionSummary(sessionMemory);

          await TrainingSessionService.updateTrainingSession(savedSessionId, {
            sessionMemory,
            storedPatientId,
            sessionNumber: activeMemories.length + 1
          });
        } catch (memoryError) {
          // A failed summary must not cost the counselor their session record.
          console.error('Failed to store session memory:', memoryError);
        } finally {
          setIsSummarising(false);
          loadRoster();
        }
      }

      // Generate analysis if session is valid
      if (sessionValidation.isValid && messages.length >= 6) {
        console.log('Analyzing training session...');
        setIsAnalyzing(true);
        
        try {
          // Convert to format expected by analysis service
          const analysisMessages = messages.map(msg => ({
            content: msg.content,
            senderType: msg.senderType === 'patient' ? 'student' as const : 'counselor' as const
          }));

          const conversationAnalysis = await ConversationAnalysisService.quickConversationAnalysis(
            savedSessionId,
            currentSession.counselorId,
            'simulated_patient',
            currentPatient.culturalBackground,
            analysisMessages,
            {
              // Who the client actually is, so feedback is anchored to them
              // rather than to a generic cultural profile (1.1A).
              studentProfile: {
                age: currentPatient.age,
                gender: currentPatient.gender,
                lifeStage: lifeStageOf(currentPatient),
                presentingConcerns: concernsOf(currentPatient),
                previousSessions: activeMemories.length || undefined
              },
              durationMinutes: Math.max(1, Math.round(sessionDuration / 60))
            }
          );

          // Save analysis to Firestore
          // await TrainingSessionService.saveTrainingAnalysis(savedSessionId, conversationAnalysis);
          
          setAnalysisResults({
            ...conversationAnalysis,
            id: savedSessionId,
            analyzedAt: new Date()
          });

          // The Spanish proficiency score was only wired into the real-patient
          // chat, which needs a second person online to produce a conversation —
          // unusable for a counselor practising alone. Score it here too, where
          // the counselor writes Spanish against a simulated patient.
          if (currentPatient.culturalBackground === 'latino-hispanic') {
            try {
              setSpanishScore(
                await SpanishProficiencyService.analyzeSession(
                  currentSession.counselorId,
                  savedSessionId,
                  analysisMessages
                )
              );
            } catch (error) {
              console.error('Spanish proficiency analysis failed:', error);
            }
          }

          setShowAnalysis(true);
          
          // onSessionAnalysisReady?.(conversationAnalysis);
        } catch (error) {
          console.error('Failed to analyze training session:', error);
        } finally {
          setIsAnalyzing(false);
        }
      } else {
        console.log('Session too short for analysis:', sessionValidation.issues);
        setFeedbackSkipped(feedbackGapReasons(messages));
      }

      onSessionComplete?.(completedSession);
      setCurrentSession(completedSession);
      
      console.log('Training session completed successfully!');
      
    } catch (error) {
      console.error('Failed to end training session:', error);
      if (!saved) {
        setSaveError(error instanceof Error ? error.message : 'Unknown error');
      }
    } finally {
      setIsSaving(false);
      console.log('endTrainingSession finished');
    }
  };

  // Reset session
  const resetSession = () => {
    setCurrentSession(null);
    setCurrentPatient(null);
    setMessages([]);
    setSessionActive(false);
    setSessionStartTime(null);
    setSessionDuration(0);
    setSessionEndDetected(false);
    setSessionEndConfidence(null);
    setCounselorInput('');
    setShowPatientSelection(true);
    setSelectedOptions({});
    // Clear the continuity state too, or the next patient inherits the previous
    // patient's memories and greets the counselor about a session they never had.
    setStoredPatientId(null);
    setActiveMemories([]);
    setSessionSummary(null);
    setFeedbackSkipped(null);
    setSaveError(null);
    setPendingOpening(null);
  };

  // Handle key press
  const handleKeyPress = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      // Wait for a dictated turn to land in the box before it can be sent.
      if (voice.state !== 'idle') return;
      sendCounselorMessage();
    }
  };

  // Fetch one message's translation into the target language.
  // In-flight keys are tracked in a ref so the auto-translate effect below can
  // re-run freely without firing duplicate requests for the same message.
  const fetchTranslation = useCallback(async (message: SimulationMessage, target: TranslationTarget) => {
    const key = `${message.id}:${target}`;
    if (inFlightTranslations.current.has(key)) return;

    inFlightTranslations.current.add(key);
    setPendingTranslations(count => count + 1);

    // Spanish marks gender on words referring to people, so the translator needs to
    // know who is talking and who is being talked to. Only the patient's gender is
    // known — counselor profiles do not record one — so the other side is omitted
    // rather than guessed.
    const patientGender = currentPatient?.gender;
    const speakerGender = message.senderType === 'patient' ? patientGender : undefined;
    const addresseeGender = message.senderType === 'counselor' ? patientGender : undefined;

    try {
      const response = await fetch('/api/translate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: message.content,
          sourceLanguage: target === 'es' ? 'en' : 'es',
          targetLanguage: target,
          speakerGender,
          addresseeGender
        })
      });

      const data = await response.json();
      if (data.success) {
        setTranslations(prev => ({ ...prev, [key]: data.translation }));
      }
    } catch {
      // Leave the key untranslated; the effect retries on the next turn.
    } finally {
      inFlightTranslations.current.delete(key);
      setPendingTranslations(count => count - 1);
    }
  }, [currentPatient]);

  // Keep translations in sync with the transcript. Runs on every new message so
  // a turn that arrives while translation is on gets rendered immediately —
  // no more toggling off and back on for each speaking turn.
  useEffect(() => {
    if (!translationTarget) return;

    messages.forEach(message => {
      const key = `${message.id}:${translationTarget}`;
      if (translations[key]) return;
      if (inFlightTranslations.current.has(key)) return;
      // Nothing to show if the turn is already in the target language.
      if (detectLanguage(message.content) === translationTarget) return;

      void fetchTranslation(message, translationTarget);
    });
  }, [messages, translationTarget, translations, fetchTranslation]);

  // Switch the transcript's translation language, or turn it off by re-clicking
  // the language that is already active.
  const handleTranslationTargetToggle = (target: TranslationTarget) => {
    setTranslationTarget(prev => (prev === target ? null : target));
  };

  // Handle text-to-speech playback for accessibility
  // `gender` is the simulated patient's, for their own turns; omitted for the
  // counselor's turns so those keep the default voice.
  const handlePlayAudio = async (
    messageId: string,
    text: string,
    language: 'en' | 'es',
    gender?: Gender,
    // Conversation mode: no pop-ups on failure, and a callback when playback is over.
    options: { quiet?: boolean; onDone?: () => void } = {}
  ) => {
    const { quiet = false, onDone } = options;
    try {
      // Stop any currently playing audio
      if (audioRef.current) {
        audioRef.current.pause();
        audioRef.current = null;
      }

      setPlayingAudio(messageId);

      const response = await fetch('/api/text-to-speech', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ text, language, gender })
      });

      if (!response.ok) {
        throw new Error('Audio generation failed');
      }

      // Create audio from the response blob
      const audioBlob = await response.blob();
      const audioUrl = URL.createObjectURL(audioBlob);
      const audio = new Audio(audioUrl);

      audioRef.current = audio;

      audio.onended = () => {
        setPlayingAudio(null);
        URL.revokeObjectURL(audioUrl);
        audioRef.current = null;
        onDone?.();
      };

      audio.onerror = () => {
        setPlayingAudio(null);
        URL.revokeObjectURL(audioUrl);
        audioRef.current = null;
        if (!quiet) alert('Failed to play audio. Please try again.');
        onDone?.();
      };

      await audio.play();
    } catch (error) {
      console.error('Audio playback error:', error);
      setPlayingAudio(null);
      if (!quiet) alert('Failed to generate audio. Please try again.');
      onDone?.();
    }
  };

  // ---- Conversation mode -------------------------------------------------
  autoSendRef.current = (text: string) => { void sendCounselorMessage(text); };

  const lastMessage = messages[messages.length - 1];
  const lastPatientMessage = lastMessage?.senderType === 'patient' ? lastMessage : undefined;
  // When a translation is on, give it a few seconds to arrive before falling
  // back to reading the original aloud.
  const [translationWaitOver, setTranslationWaitOver] = useState<string | null>(null);

  // Read each new patient message aloud, the same way the Listen button does.
  useEffect(() => {
    if (!conversationMode || !sessionActive || !lastPatientMessage) return;
    const msg = lastPatientMessage;
    if (autoPlayStartedRef.current === msg.id) return;
    const originalLang = detectLanguage(msg.content);
    let text = msg.content;
    let lang = originalLang;
    let audioId = msg.id;
    if (translationTarget && translationTarget !== originalLang) {
      const translated = translations[`${msg.id}:${translationTarget}`];
      if (translated) {
        text = translated;
        lang = translationTarget;
        audioId = `${msg.id}-${translationTarget}`;
      } else if (translationWaitOver !== msg.id) {
        const timer = setTimeout(() => setTranslationWaitOver(msg.id), 4000);
        return () => clearTimeout(timer);
      }
    }
    autoPlayStartedRef.current = msg.id;
    void handlePlayAudio(audioId, text, lang, currentPatient?.gender, { quiet: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversationMode, sessionActive, lastPatientMessage?.id, translations, translationTarget, translationWaitOver]);

  // Open the mic whenever it is the counselor's turn and the patient has
  // finished speaking.
  const canAutoListen =
    conversationMode && sessionActive && !micMuted && !holdAutoListen && !pendingOpening &&
    !isPatientTyping && !patientError && playingAudio === null &&
    voice.state === 'idle' && !voice.error && !counselorInput.trim() &&
    !!lastPatientMessage && autoPlayStartedRef.current === lastPatientMessage.id;
  useEffect(() => {
    if (canAutoListen) void voice.start({ autoStop: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canAutoListen]);

  // An edited draft that has been sent or cleared lets listening resume.
  useEffect(() => {
    if (holdAutoListen && voice.state === 'idle' && !counselorInput.trim()) {
      setHoldAutoListen(false);
    }
  }, [holdAutoListen, voice.state, counselorInput]);

  // Stop listening and keep what was said as an editable draft.
  const stopAndEdit = () => {
    setHoldAutoListen(true);
    voice.stop('manual');
  };

  // Mute keeps anything already said as a draft; unmute resumes listening.
  const toggleMute = () => {
    if (!micMuted && voice.state === 'recording') {
      if (voice.heardSpeech()) voice.stop('manual');
      else voice.discard();
    }
    setMicMuted(!micMuted);
  };

  const toggleConversationMode = () => {
    const next = !conversationMode;
    if (next) {
      // Don't replay a message that is already on screen.
      if (lastPatientMessage) autoPlayStartedRef.current = lastPatientMessage.id;
      setHoldAutoListen(false);
    } else if (voice.state === 'recording') {
      // Keep anything said as a draft; a recording with no speech is just dropped.
      if (voice.heardSpeech()) voice.stop('manual');
      else voice.discard();
    }
    setMicMuted(false);
    setConversationMode(next);
  };

  // Format duration
  const formatDuration = (seconds: number): string => {
    const mins = Math.floor(seconds / 60);
    const secs = seconds % 60;
    return `${mins}:${secs.toString().padStart(2, '0')}`;
  };

  return (
    <div className="bg-white rounded-lg border border-gray-200 h-full flex flex-col">
      {/* Header. Sticky because this panel grows with the transcript instead of
          scrolling internally — h-full resolves to auto since the dashboard gives
          it no height — so an unpinned header scrolls out of reach in a long
          session, taking the translation buttons with it. */}
      <div className="sticky top-0 z-20 flex items-center justify-between p-4 bg-white border-b border-gray-200 rounded-t-lg">
        <div className="flex items-center space-x-3">
          <div className="flex items-center space-x-2">
            <div className="w-8 h-8 bg-blue-100 rounded-full flex items-center justify-center">
              <User className="w-4 h-4 text-blue-600" />
            </div>
            <div>
              <h2 className="font-semibold text-gray-900">
                {currentPatient ? `Training Session: ${currentPatient.name}` : 'Training Session'}
              </h2>
              {sessionActive && (
                <div className="flex items-center space-x-2 text-sm text-gray-600">
                  <Clock className="w-3 h-3" />
                  <span>{formatDuration(sessionDuration)}</span>
                  <div className="w-2 h-2 bg-green-500 rounded-full animate-pulse"></div>
                  <span>Active</span>
                </div>
              )}
            </div>
          </div>
        </div>

        <div className="flex items-center space-x-2">
          {currentPatient && (
            <button
              onClick={() => setShowPatientInfo(!showPatientInfo)}
              className="p-2 text-gray-500 hover:text-gray-700 transition-colors"
              title="Patient Information"
            >
              <Info className="w-4 h-4" />
            </button>
          )}
          
          <button
            onClick={() => setShowSessionOptions(!showSessionOptions)}
            className="p-2 text-gray-500 hover:text-gray-700 transition-colors"
            title="Session Options"
          >
            <Settings className="w-4 h-4" />
          </button>

          {sessionActive && currentPatient?.culturalBackground === 'latino-hispanic' && (
            <div className="flex items-center space-x-2">
              {(['es', 'en'] as TranslationTarget[]).map(target => {
                const isActive = translationTarget === target;
                const languageName = target === 'es' ? 'Spanish' : 'English';

                return (
                  <button
                    key={target}
                    onClick={() => handleTranslationTargetToggle(target)}
                    disabled={isTranslatingAll}
                    className={`flex items-center space-x-1 px-4 py-2 text-sm rounded-lg transition-colors font-medium disabled:opacity-50 ${
                      isActive
                        ? 'bg-indigo-600 text-white hover:bg-indigo-700'
                        : 'bg-white text-indigo-700 border border-indigo-300 hover:bg-indigo-50'
                    }`}
                  >
                    <Languages className="w-4 h-4" />
                    <span>
                      {isActive && isTranslatingAll
                        ? 'Translating...'
                        : isActive
                        ? `Hide ${languageName}`
                        : `Show ${languageName}`}
                    </span>
                  </button>
                );
              })}
            </div>
          )}

          {sessionActive && (
            <button
              onClick={endTrainingSession}
              className="px-4 py-2 text-sm bg-red-600 text-white rounded-lg hover:bg-red-700 transition-colors font-medium"
            >
              End Training Session
            </button>
          )}
        </div>
      </div>

      {/* Patient Information Panel */}
      {showPatientInfo && currentPatient && (
        <div className="p-4 bg-blue-50 border-b border-blue-200">
          <h3 className="font-medium text-blue-900 mb-2">Patient Context</h3>
          <div className="grid grid-cols-2 gap-4 text-sm">
            <div>
              <span className="text-blue-700 font-medium">Cultural Background:</span>
              <span className="ml-2 text-blue-800">{currentPatient.culturalBackground}</span>
            </div>
            <div>
              <span className="text-blue-700 font-medium">Primary Concern:</span>
              <span className="ml-2 text-blue-800">{concernsOf(currentPatient).join(', ')}</span>
            </div>
            <div>
              <span className="text-blue-700 font-medium">Communication Style:</span>
              <span className="ml-2 text-blue-800">{currentPatient.communicationStyle}</span>
            </div>
            <div>
              <span className="text-blue-700 font-medium">Trust Level:</span>
              <span className="ml-2 text-blue-800">{currentPatient.trustLevel}</span>
            </div>
          </div>
          <div className="mt-2">
            <span className="text-blue-700 font-medium">Background:</span>
            <p className="text-blue-800 mt-1">{currentPatient.backstory}</p>
          </div>
        </div>
      )}

      {/* Session End Detection Alert */}
      {sessionEndDetected && (
        <div className={`p-3 border-b ${
          sessionEndConfidence === 'high' ? 'bg-green-50 border-green-200' :
          sessionEndConfidence === 'medium' ? 'bg-yellow-50 border-yellow-200' :
          'bg-orange-50 border-orange-200'
        }`}>
          <div className="flex items-center space-x-2">
            {sessionEndConfidence === 'high' ? (
              <CheckCircle className="w-4 h-4 text-green-600" />
            ) : sessionEndConfidence === 'medium' ? (
              <AlertTriangle className="w-4 h-4 text-yellow-600" />
            ) : (
              <AlertTriangle className="w-4 h-4 text-orange-600" />
            )}
            <span className={`text-sm font-medium ${
              sessionEndConfidence === 'high' ? 'text-green-800' :
              sessionEndConfidence === 'medium' ? 'text-yellow-800' :
              'text-orange-800'
            }`}>
              Session ending detected ({sessionEndConfidence} confidence)
            </span>
          </div>
        </div>
      )}

      {/* Messages Area */}
      <div className="flex-1 overflow-y-auto p-4 space-y-4">
        {showPatientSelection ? (
          // Patient Selection Screen
          <div className="max-w-4xl mx-auto">
            {/* New vs. returning patient. The assignment's two paths: build a
                fresh persona, or sit back down with someone already seen. */}
            <div className="flex gap-2 mb-6 border-b border-gray-200">
              <button
                onClick={() => setSelectionTab('new')}
                className={`px-4 py-2 -mb-px border-b-2 text-sm font-medium transition-colors flex items-center gap-2
                  ${selectionTab === 'new'
                    ? 'border-blue-600 text-blue-700'
                    : 'border-transparent text-gray-500 hover:text-gray-700'}`}
              >
                <Sparkles className="w-4 h-4" />
                New patient
              </button>
              <button
                onClick={() => setSelectionTab('returning')}
                className={`px-4 py-2 -mb-px border-b-2 text-sm font-medium transition-colors flex items-center gap-2
                  ${selectionTab === 'returning'
                    ? 'border-blue-600 text-blue-700'
                    : 'border-transparent text-gray-500 hover:text-gray-700'}`}
              >
                <Users className="w-4 h-4" />
                Returning patient
                {roster.length > 0 && (
                  <span className="text-xs bg-gray-100 text-gray-700 rounded-full px-2 py-0.5">
                    {roster.length}
                  </span>
                )}
              </button>
            </div>

            {selectionTab === 'returning' ? (
              <div>
                <div className="mb-6">
                  <h3 className="text-2xl font-bold text-gray-900 mb-2">
                    Patients you have spoken to
                  </h3>
                  <p className="text-gray-600">
                    Pick up where you left off. Each summary below is what the previous
                    session actually produced &mdash; the patient remembers it too.
                  </p>
                </div>
                <ReturningPatientList
                  patients={roster}
                  loading={rosterLoading}
                  onStartSession={startSessionWithStoredPatient}
                  onDeletePatient={deleteStoredPatient}
                  onRefresh={loadRoster}
                />
              </div>
            ) : (
            <>
            {/* CBT Context Banner */}
            {cbtContext && (
              <div className="mb-6 bg-purple-50 border border-purple-200 rounded-lg p-4">
                <h4 className="font-semibold text-purple-900 mb-2">CBT Practice Objective</h4>
                <p className="text-sm text-purple-800 mb-3">{cbtContext.objective}</p>
                <div>
                  <p className="text-xs font-medium text-purple-700 mb-1">Tips for this exercise:</p>
                  <ul className="text-xs text-purple-700 space-y-1">
                    {cbtContext.tips.map((tip, i) => (
                      <li key={i}>&#8226; {tip}</li>
                    ))}
                  </ul>
                </div>
              </div>
            )}

            <div className="text-center mb-8">
              <div className="w-16 h-16 bg-blue-100 rounded-full flex items-center justify-center mx-auto mb-4">
                <User className="w-8 h-8 text-blue-600" />
              </div>
              <h3 className="text-2xl font-bold text-gray-900 mb-2">Select Your Simulated Patient</h3>
              <p className="text-gray-600">
                Choose the characteristics of the AI patient you&apos;d like to practice with. This helps create targeted training scenarios.
              </p>
            </div>

            {/* Cultural Background Selection */}
            <div className="mb-8">
              <h4 className="text-lg font-semibold text-gray-900 mb-4">Cultural Background</h4>
              <div className="grid grid-cols-2 md:grid-cols-3 gap-3">
                {[
                  { value: 'african-american', label: 'African American' },
                  { value: 'african', label: 'African (International)' },
                  { value: 'asian-american', label: 'Asian American' },
                  { value: 'east-asian', label: 'East Asian' },
                  { value: 'south-asian', label: 'South Asian' },
                  { value: 'latino-hispanic', label: 'Latino/Hispanic' },
                  { value: 'white-american', label: 'White American' },
                  { value: 'middle-eastern', label: 'Middle Eastern' },
                  { value: 'native-american', label: 'Native American' },
                  { value: 'multiracial', label: 'Multiracial' },
                  { value: 'other', label: 'Other' },
                  { value: 'random', label: '🎲 Random' }
                ].map((option) => (
                  <button
                    key={option.value}
                    onClick={() => setSelectedOptions(prev => ({ 
                      ...prev, 
                      culturalBackground: option.value === 'random' ? undefined : option.value as CulturalBackground
                    }))}
                    className={`p-3 border-2 rounded-lg text-sm font-medium transition-all ${
                      selectedOptions.culturalBackground === option.value || 
                      (option.value === 'random' && !selectedOptions.culturalBackground)
                        ? 'border-blue-500 bg-blue-50 text-blue-700'
                        : 'border-gray-200 hover:border-gray-300 text-gray-700'
                    }`}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
            </div>

            {/* Gender Selection */}
            <div className="mb-8">
              <h4 className="text-lg font-semibold text-gray-900 mb-4">Gender</h4>
              <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                {[
                  { value: 'female', label: 'Female' },
                  { value: 'male', label: 'Male' },
                  { value: 'non-binary', label: 'Non-binary' },
                  { value: 'random', label: '🎲 Random' }
                ].map((option) => (
                  <button
                    key={option.value}
                    onClick={() => setSelectedOptions(prev => ({ 
                      ...prev, 
                      gender: option.value === 'random' ? undefined : option.value as Gender
                    }))}
                    className={`p-3 border-2 rounded-lg text-sm font-medium transition-all ${
                      selectedOptions.gender === option.value || 
                      (option.value === 'random' && !selectedOptions.gender)
                        ? 'border-blue-500 bg-blue-50 text-blue-700'
                        : 'border-gray-200 hover:border-gray-300 text-gray-700'
                    }`}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
            </div>

            {/* Mental Health Concern Selection */}
            <div className="mb-8">
              <h4 className="text-lg font-semibold text-gray-900 mb-1">Mental Health Concerns</h4>
              <p className="text-sm text-gray-600 mb-4">
                Select as many as apply. The first one you pick is what the patient came in for;
                the rest surface only if you make room for them. Random picks one concern for you.
              </p>
              <div className="grid grid-cols-2 md:grid-cols-3 gap-3">
                {[
                  { value: 'anxiety', label: 'Anxiety' },
                  { value: 'depression', label: 'Depression' },
                  { value: 'family-conflict', label: 'Family Conflict' },
                  { value: 'academic-stress', label: 'Academic Stress' },
                  { value: 'identity-issues', label: 'Identity Issues' },
                  { value: 'relationship-issues', label: 'Relationship Issues' },
                  { value: 'cultural-adjustment', label: 'Cultural Adjustment' },
                  { value: 'perfectionism', label: 'Perfectionism' }
                ].map((option) => {
                  const value = option.value as MentalHealthConcern;
                  const chosen = selectedOptions.concerns ?? [];
                  const index = chosen.indexOf(value);
                  const isSelected = index !== -1;
                  return (
                    <button
                      key={option.value}
                      onClick={() => setSelectedOptions(prev => {
                        const current = prev.concerns ?? [];
                        const next = current.includes(value)
                          ? current.filter(c => c !== value)
                          : [...current, value];
                        // Keep the deprecated singular field in step, so the
                        // primary concern is still correct for any caller that
                        // has not moved over yet.
                        return { ...prev, concerns: next, concern: next[0] };
                      })}
                      className={`relative p-3 border-2 rounded-lg text-sm font-medium transition-all ${
                        isSelected
                          ? 'border-blue-500 bg-blue-50 text-blue-700'
                          : 'border-gray-200 hover:border-gray-300 text-gray-700'
                      }`}
                    >
                      {isSelected && (
                        <span className="absolute top-1 left-1.5 text-xs font-bold text-blue-600">
                          {index + 1}
                        </span>
                      )}
                      {option.label}
                    </button>
                  );
                })}
                {/* Random clears every pick: with no concern chosen the
                    generator draws one at random. Also replaces the old "Clear". */}
                <button
                  onClick={() => setSelectedOptions(prev => ({ ...prev, concerns: [], concern: undefined }))}
                  className={`p-3 border-2 rounded-lg text-sm font-medium transition-all ${
                    (selectedOptions.concerns?.length ?? 0) === 0
                      ? 'border-blue-500 bg-blue-50 text-blue-700'
                      : 'border-gray-200 hover:border-gray-300 text-gray-700'
                  }`}
                >
                  🎲 Random
                </button>
              </div>
            </div>

            {/* Age Group Selection */}
            <div className="mb-8">
              <h4 className="text-lg font-semibold text-gray-900 mb-1">Age Group</h4>
              <p className="text-sm text-gray-600 mb-4">
                An exact age is drawn from the group you pick. Random picks from any age group.
              </p>
              <div className="grid grid-cols-2 md:grid-cols-3 gap-3">
                {(Object.keys(AGE_GROUPS) as AgeGroup[]).map((key) => {
                  const group = AGE_GROUPS[key];
                  const isSelected = selectedOptions.ageGroup === key;
                  return (
                    <button
                      key={key}
                      onClick={() => setSelectedOptions(prev => ({
                        ...prev,
                        // Clear the legacy numeric range so it cannot contradict
                        // the group the counsellor just chose.
                        ageRange: undefined,
                        ageGroup: prev.ageGroup === key ? undefined : key
                      }))}
                      className={`p-3 border-2 rounded-lg text-sm font-medium transition-all ${
                        isSelected
                          ? 'border-blue-500 bg-blue-50 text-blue-700'
                          : 'border-gray-200 hover:border-gray-300 text-gray-700'
                      }`}
                    >
                      {group.label}
                      <span className="block text-xs font-normal opacity-70">{group.detail}</span>
                    </button>
                  );
                })}
                {/* Same "Random" option the other sections have; no group means
                    the generator draws one from all five. */}
                <button
                  onClick={() => setSelectedOptions(prev => ({ ...prev, ageRange: undefined, ageGroup: undefined }))}
                  className={`p-3 border-2 rounded-lg text-sm font-medium transition-all ${
                    !selectedOptions.ageGroup
                      ? 'border-blue-500 bg-blue-50 text-blue-700'
                      : 'border-gray-200 hover:border-gray-300 text-gray-700'
                  }`}
                >
                  🎲 Random
                  <span className="block text-xs font-normal opacity-70">any age</span>
                </button>
              </div>
            </div>

            <div className="bg-gray-50 border border-gray-200 rounded-lg p-4 mb-6">
              <h4 className="font-medium text-gray-900 mb-2">Selected Patient Profile:</h4>
              <div className="text-sm text-gray-600 space-y-1">
                <p>
                  <strong>Cultural Background:</strong> {
                    selectedOptions.culturalBackground 
                      ? selectedOptions.culturalBackground.replace('-', ' ').replace(/\b\w/g, l => l.toUpperCase())
                      : 'Random'
                  }
                </p>
                <p>
                  <strong>Gender:</strong> {
                    selectedOptions.gender 
                      ? selectedOptions.gender.charAt(0).toUpperCase() + selectedOptions.gender.slice(1)
                      : 'Random'
                  }
                </p>
                <p>
                  <strong>Concerns:</strong> {
                    selectedOptions.concerns?.length
                      ? selectedOptions.concerns
                          .map(c => c.replace(/-/g, ' ').replace(/\b\w/g, l => l.toUpperCase()))
                          .join(', ')
                      : 'Random (one concern)'
                  }
                  {(selectedOptions.concerns?.length ?? 0) > 1 && (
                    <span className="block text-xs text-gray-500">
                      Primary: {selectedOptions.concerns![0]
                        .replace(/-/g, ' ')
                        .replace(/\b\w/g, l => l.toUpperCase())}
                    </span>
                  )}
                </p>
                <p>
                  <strong>Age group:</strong> {
                    selectedOptions.ageGroup
                      ? `${AGE_GROUPS[selectedOptions.ageGroup].label} (${AGE_GROUPS[selectedOptions.ageGroup].detail})`
                      : 'Random'
                  }
                </p>
              </div>
            </div>

            {/* Start Session Button */}
            <div className="text-center">
              <button
                onClick={startNewSession}
                className="px-8 py-3 bg-blue-600 text-white rounded-lg font-medium hover:bg-blue-700 transition-colors text-lg"
              >
                Start Training Session with This Patient
              </button>
            </div>
            </>
            )}
          </div>
        ) : !sessionActive && !currentSession ? (
          // Pre-session state (shouldn't show if selection is working)
          <div className="text-center py-8">
            <div className="w-16 h-16 bg-blue-100 rounded-full flex items-center justify-center mx-auto mb-4">
              <MessageCircle className="w-8 h-8 text-blue-600" />
            </div>
            <h3 className="text-lg font-medium text-gray-900 mb-2">Ready to Start Training?</h3>
            <p className="text-gray-600 mb-6">
              Practice your counseling skills with an AI-powered patient in a safe, culturally-informed environment.
            </p>
            <button
              onClick={() => setShowPatientSelection(true)}
              className="px-6 py-3 bg-blue-600 text-white rounded-lg font-medium hover:bg-blue-700 transition-colors"
            >
              Select Patient & Start Session
            </button>
          </div>
        ) : (
          // Chat messages
          <>
            {/* Intake (1.2B) and, for a returning patient, last session's notes
                (1.1B). Only while the session runs: once it ends, the new
                summary is appended to activeMemories and shown below instead. */}
            {sessionActive && currentPatient && (
              <PreSessionBriefing patient={currentPatient} memories={activeMemories} />
            )}
            {messages.map((message) => {
              const messageLang = detectLanguage(message.content);
              const translation = translationTarget
                ? translations[`${message.id}:${translationTarget}`]
                : undefined;
              // Read aloud whatever is on screen: the translation when one is shown.
              const displayedText = translation || message.content;
              const displayedLang: 'en' | 'es' = translation && translationTarget ? translationTarget : messageLang;
              const audioId = message.id + (translation ? `-${translationTarget}` : '');
              return (
                <div
                  key={message.id}
                  className={`flex ${message.senderType === 'counselor' ? 'justify-end' : 'justify-start'}`}
                >
                  <div className={`max-w-xs lg:max-w-md ${message.senderType === 'counselor' ? 'text-right' : 'text-left'}`}>
                    <div
                      className={`px-4 py-2 rounded-lg inline-block ${
                        message.senderType === 'counselor'
                          ? 'bg-blue-600 text-white'
                          : 'bg-gray-200 text-gray-900'
                      }`}
                    >
                      <p className="text-sm">{message.content}</p>
                      <div
                        className={`text-xs mt-1 ${
                          message.senderType === 'counselor' ? 'text-blue-200' : 'text-gray-500'
                        }`}
                      >
                        {message.timestamp.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                      </div>
                    </div>

                    {/* Audio controls */}
                    <div className={`mt-2 flex flex-wrap items-center gap-2 ${message.senderType === 'counselor' ? 'justify-end' : 'justify-start'}`}>
                      {/* Audio read-aloud */}
                      <button
                        onClick={() => handlePlayAudio(
                          audioId,
                          displayedText,
                          displayedLang,
                          message.senderType === 'patient' ? currentPatient?.gender : undefined
                        )}
                        disabled={playingAudio === audioId}
                        className="inline-flex items-center space-x-1 px-2 py-1 text-xs text-purple-600 hover:text-purple-700 hover:bg-purple-50 rounded-lg transition-colors disabled:opacity-50"
                        title="Read aloud (accessibility)"
                      >
                        <Volume2 size={12} className={playingAudio === audioId ? 'animate-pulse' : ''} />
                        <span>{playingAudio === audioId ? 'Playing...' : 'Listen'}</span>
                      </button>
                    </div>

                    {/* Translation into the selected language, if available */}
                    {translation && (
                      <div className={`mt-2 p-3 rounded-lg bg-indigo-50 border border-indigo-200 ${message.senderType === 'counselor' ? 'text-right' : 'text-left'}`}>
                        <p className="text-xs text-indigo-600 font-medium mb-1">
                          {translationTarget === 'es' ? 'Spanish translation:' : 'English translation:'}
                        </p>
                        <p className="text-sm text-indigo-900 whitespace-pre-wrap">{translation}</p>
                      </div>
                    )}
                  </div>
                </div>
              );
            })}

            {/* Opening line held back while the counselor reads the intake. */}
            {sessionActive && pendingOpening && (
              <div className="flex items-center justify-between gap-3 p-3 rounded-lg border border-blue-200 bg-blue-50 text-sm text-blue-900" role="status">
                <span>
                  Take a moment to read the intake above. {currentPatient?.name} will begin in{' '}
                  <span className="font-semibold tabular-nums">{openingCountdown}s</span>.
                </span>
                <button
                  onClick={deliverOpening}
                  className="flex-shrink-0 px-3 py-1.5 bg-white border border-blue-300 text-blue-700 rounded-md hover:bg-blue-100 transition-colors"
                >
                  I&apos;m ready
                </button>
              </div>
            )}

            {/* Typing indicator */}
            {isPatientTyping && (
              <div className="flex justify-start">
                <div className="bg-gray-200 text-gray-900 px-4 py-2 rounded-lg">
                  <div className="flex items-center space-x-1">
                    <span className="text-sm">{currentPatient?.name} is typing</span>
                    <div className="flex space-x-1">
                      <div className="w-1 h-1 bg-gray-500 rounded-full animate-bounce"></div>
                      <div className="w-1 h-1 bg-gray-500 rounded-full animate-bounce" style={{ animationDelay: '0.1s' }}></div>
                      <div className="w-1 h-1 bg-gray-500 rounded-full animate-bounce" style={{ animationDelay: '0.2s' }}></div>
                    </div>
                  </div>
                </div>
              </div>
            )}
          </>
        )}

        {/* The record this session produced, shown directly under the transcript
            it was made from. */}
        {!showPatientSelection && (isSummarising || sessionSummary) && (
          <SessionSummaryPanel
            summary={sessionSummary}
            isGenerating={isSummarising}
            patientName={currentPatient?.name}
          />
        )}

        <div ref={messagesEndRef} />
      </div>

      {/* Patient reply failure. Shown as an error -- never as patient dialogue. */}
      {sessionActive && patientError && (
        <div className="border-t border-red-200 bg-red-50 p-4">
          <div className="flex items-start space-x-3">
            <AlertTriangle className="w-5 h-5 text-red-600 flex-shrink-0 mt-0.5" />
            <div className="flex-1">
              <p className="text-sm font-medium text-red-800">
                Session paused &mdash; the simulated patient could not respond
              </p>
              <p className="text-sm text-red-700 mt-1">
                {patientError.message} {patientError.advice}
              </p>
              <p className="text-xs text-red-700 mt-2">
                This is not your fault, and nothing from this session has been lost.
              </p>
              <p className="text-xs font-mono text-red-600 mt-2">{patientError.detail}</p>
              <div className="flex space-x-2 mt-3">
                {RETRYABLE_FAILURES.includes(patientError.failure) && (
                  <button
                    onClick={retryPatientReply}
                    disabled={isPatientTyping}
                    className="inline-flex items-center px-3 py-1.5 text-sm bg-white border border-red-300 text-red-700 rounded-lg hover:bg-red-100 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                  >
                    <RotateCcw className="w-4 h-4 mr-1.5" />
                    Try again
                  </button>
                )}
                <button
                  onClick={endTrainingSession}
                  disabled={isSaving || isAnalyzing}
                  className="px-3 py-1.5 text-sm bg-white border border-red-300 text-red-700 rounded-lg hover:bg-red-100 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                >
                  End session
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Input Area */}
      {sessionActive && (
        <div className="border-t border-gray-200 p-4">
          <div className="flex justify-end mb-2">
            <button
              type="button"
              role="switch"
              aria-checked={conversationMode}
              onClick={toggleConversationMode}
              title="Talk hands-free: the mic listens on its own, a short pause sends your turn, and the patient's reply is read aloud."
              className="inline-flex items-center space-x-2 text-sm text-gray-700"
            >
              {/* Sized inline so the switch never collapses onto its label. */}
              <span
                aria-hidden="true"
                style={{
                  position: 'relative', display: 'inline-block', flexShrink: 0,
                  width: 36, height: 20, borderRadius: 10,
                  background: conversationMode ? '#2563eb' : '#d1d5db',
                  transition: 'background 0.15s'
                }}
              >
                <span
                  style={{
                    position: 'absolute', top: 2, left: conversationMode ? 18 : 2,
                    width: 16, height: 16, borderRadius: 8, background: '#fff',
                    boxShadow: '0 1px 2px rgba(0,0,0,0.25)', transition: 'left 0.15s'
                  }}
                />
              </span>
              <span>Conversation mode</span>
            </button>
          </div>
          {conversationMode && voice.state === 'recording' && voice.autoSendInMs === null && (
            <div className="flex items-center justify-between mb-2 text-sm text-red-700" role="status">
              <span className="flex items-center space-x-2">
                <span className="inline-flex items-end space-x-0.5 h-3.5" aria-hidden="true">
                  {[0, 1, 2, 3].map(i => (
                    <span
                      key={i}
                      className={`w-0.5 rounded-sm bg-red-600 ${voice.hearingSpeech ? 'animate-pulse h-3.5' : 'h-1'}`}
                      style={{ animationDelay: `${i * 0.15}s` }}
                    />
                  ))}
                </span>
                <span>Listening &mdash; just talk. Pause for a moment when you&apos;re done.</span>
              </span>
            </div>
          )}
          {conversationMode && voice.state === 'recording' && voice.autoSendInMs !== null && (
            <div className="mb-2 text-sm text-blue-700" role="status">
              <div className="flex items-center justify-between">
                <span>Sending in {Math.max(1, Math.ceil(voice.autoSendInMs / 1000))}s&hellip; keep talking to continue</span>
                <button onClick={stopAndEdit} className="ml-2 inline-flex items-center text-xs text-blue-700 underline hover:text-blue-800">
                  <X className="w-3.5 h-3.5 mr-0.5" />Don&apos;t send yet &mdash; let me edit
                </button>
              </div>
              <div className="h-1 mt-1 bg-blue-100 rounded overflow-hidden">
                <div
                  className="h-full bg-blue-600 transition-all duration-100"
                  style={{ width: `${Math.min(100, (1 - voice.autoSendInMs / 1000) * 100)}%` }}
                />
              </div>
            </div>
          )}
          {conversationMode && playingAudio !== null && voice.state === 'idle' && (
            <div className="flex items-center space-x-2 mb-2 text-sm text-gray-600" role="status">
              <Volume2 className="w-4 h-4" />
              <span>{currentPatient?.name} is speaking &mdash; the mic turns back on when {currentPatient?.name} finishes.</span>
            </div>
          )}
          {conversationMode && micMuted && (
            <div className="flex items-center space-x-2 mb-2 text-sm text-red-700" role="status">
              <MicOff className="w-4 h-4" />
              <span>Mic muted &mdash; {currentPatient?.name} can&apos;t hear you. Click the mic to unmute, or type a reply.</span>
            </div>
          )}
          {conversationMode && !micMuted && holdAutoListen && voice.state === 'idle' && (
            <div className="flex items-center space-x-2 mb-2 text-sm text-gray-600" role="status">
              <Info className="w-4 h-4" />
              <span>Conversation mode is paused while you edit. Send or clear your message to keep going.</span>
            </div>
          )}
          {!conversationMode && voice.state === 'recording' && (
            <div className="flex items-center space-x-2 mb-2 text-sm text-red-700" role="status">
              <span className="w-2.5 h-2.5 rounded-full bg-red-600 animate-pulse" />
              <span>
                Recording {Math.floor(voice.elapsedMs / 60000)}:{String(Math.floor(voice.elapsedMs / 1000) % 60).padStart(2, '0')}
                {' '}&mdash; click the stop button when you finish speaking
              </span>
            </div>
          )}
          {voice.state === 'transcribing' && (
            <div className="flex items-center space-x-2 mb-2 text-sm text-gray-600" role="status">
              <Loader2 className="w-4 h-4 animate-spin" />
              <span>
                {conversationMode && !holdAutoListen
                  ? 'Sending what you said\u2026'
                  : 'Turning your speech into text\u2026 you can review it before sending.'}
              </span>
            </div>
          )}
          {voice.error && (
            <div className="flex items-start justify-between mb-2 p-2 text-sm text-red-700 bg-red-50 border border-red-200 rounded-lg" role="alert">
              <span>{voice.error}</span>
              <button onClick={voice.clearError} className="ml-2 text-red-500 hover:text-red-700" aria-label="Dismiss">
                <X className="w-4 h-4" />
              </button>
            </div>
          )}
          <div className="flex space-x-2">
            <textarea
              ref={inputRef}
              value={counselorInput}
              onChange={(e) => {
                setCounselorInput(e.target.value);
                if (!e.target.value.trim()) draftWasDictatedRef.current = false;
              }}
              onKeyPress={handleKeyPress}
              placeholder={patientError ? 'Session paused \u2014 the patient could not respond'
                : conversationMode && micMuted ? 'Type your response, or click the mic to unmute...'
                : conversationMode && voice.state === 'recording' ? 'Listening...'
                : 'Type your response, or click the mic to speak it...'}
              className="flex-1 min-h-[60px] p-3 border border-gray-300 rounded-lg resize-none focus:ring-2 focus:ring-blue-500 focus:border-transparent text-black disabled:bg-gray-100 disabled:cursor-not-allowed"
              disabled={isPatientTyping || !!patientError}
            />
            <button
              onClick={() => {
                if (conversationMode) return toggleMute();
                if (voice.state !== 'recording') return void voice.start();
                voice.stop();
              }}
              disabled={conversationMode
                ? voice.state === 'transcribing'
                : voice.state === 'transcribing' || (voice.state === 'idle' && (isPatientTyping || !!patientError))}
              title={conversationMode
                ? (micMuted ? 'Unmute the mic' : 'Mute the mic')
                : voice.state === 'recording' ? 'Stop recording' : 'Speak your response'}
              aria-label={conversationMode
                ? (micMuted ? 'Unmute the mic' : 'Mute the mic')
                : voice.state === 'recording' ? 'Stop recording' : 'Speak your response'}
              aria-pressed={conversationMode ? micMuted : undefined}
              className={`px-3 py-2 min-w-[52px] rounded-lg border transition-colors disabled:opacity-50 disabled:cursor-not-allowed flex flex-col items-center justify-center ${
                conversationMode
                  ? micMuted
                    ? 'bg-red-50 border-red-300 text-red-700 hover:bg-red-100'
                    : 'bg-white border-gray-300 text-gray-800 hover:bg-gray-50'
                  : voice.state === 'recording'
                    ? 'bg-red-600 border-red-600 text-white hover:bg-red-700'
                    : 'bg-white border-gray-300 text-gray-700 hover:bg-gray-50'
              }`}
            >
              {conversationMode ? (
                voice.state === 'transcribing' ? <Loader2 className="w-4 h-4 animate-spin" /> : (
                  <>
                    {micMuted ? <MicOff className="w-4 h-4" /> : <Mic className="w-4 h-4" />}
                    <span className="text-[11px] leading-tight mt-0.5">{micMuted ? 'Unmute' : 'Mute'}</span>
                  </>
                )
              ) : voice.state === 'recording' ? <Square className="w-4 h-4" />
                : voice.state === 'transcribing' ? <Loader2 className="w-4 h-4 animate-spin" />
                : <Mic className="w-4 h-4" />}
            </button>
            <button
              onClick={() => sendCounselorMessage()}
              disabled={!counselorInput.trim() || isPatientTyping || !!pendingOpening || !!patientError || voice.state !== 'idle'}
              className="px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
            >
              <Send className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}

      {/* Session completed state */}
      {!sessionActive && currentSession && currentSession.sessionOutcome === 'completed' && (
        <div className="p-4 border-t border-gray-200 bg-green-50">
          <div className="flex items-center justify-between">
            <div className="flex items-center space-x-2">
              <CheckCircle className="w-5 h-5 text-green-600" />
              <span className="text-green-800 font-medium">
                {isSaving ? 'Saving Training Session...' :
                 isSummarising ? 'Writing the summary for next session...' :
                 isAnalyzing ? 'Analyzing Session...' :
                 'Training Session Saved'}
              </span>
              {(isSaving || isAnalyzing || isSummarising) && (
                <div className="animate-spin rounded-full h-4 w-4 border-b-2 border-green-600"></div>
              )}
            </div>
            <div className="flex space-x-2">
              <button
                onClick={resetSession}
                disabled={isSaving || isAnalyzing || isSummarising}
                className="flex items-center space-x-2 px-3 py-2 text-sm bg-white border border-gray-300 rounded-md hover:bg-gray-50 disabled:opacity-50 transition-colors"
              >
                <RotateCcw className="w-4 h-4" />
                <span>New Session</span>
              </button>
              {analysisResults && (
                <button 
                  onClick={() => setShowAnalysis(true)}
                  className="flex items-center space-x-2 px-3 py-2 text-sm bg-blue-600 text-white rounded-md hover:bg-blue-700 transition-colors"
                >
                  <BarChart3 className="w-4 h-4" />
                  <span>View Analysis</span>
                </button>
              )}
            </div>
          </div>
          {feedbackSkipped && !isSaving && (
            <div className="mt-3 flex items-start space-x-2 text-sm text-gray-700">
              <Info className="w-4 h-4 mt-0.5 flex-shrink-0 text-blue-600" />
              <div>
                <p>This session was saved, but no feedback was generated because:</p>
                <ul className="list-disc ml-5 mt-1 space-y-0.5">
                  {feedbackSkipped.map(reason => <li key={reason}>{reason}</li>)}
                </ul>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Save failed: the conversation stays on screen and can be saved again. */}
      {!sessionActive && currentSession && saveError && currentSession.sessionOutcome !== 'completed' && (
        <div className="p-4 border-t border-red-200 bg-red-50" role="alert">
          <div className="flex items-center justify-between flex-wrap gap-3">
            <div className="flex items-center space-x-2">
              <AlertTriangle className="w-5 h-5 text-red-600" />
              <span className="text-red-800 font-medium">Couldn&apos;t save this session</span>
            </div>
            <div className="flex space-x-2">
              <button
                onClick={() => { setSaveError(null); setSessionActive(true); }}
                disabled={isSaving}
                className="flex items-center space-x-2 px-3 py-2 text-sm bg-white border border-gray-300 rounded-md hover:bg-gray-50 disabled:opacity-50 transition-colors"
              >
                <RotateCcw className="w-4 h-4" />
                <span>Back to session</span>
              </button>
              <button
                onClick={endTrainingSession}
                disabled={isSaving}
                className="flex items-center space-x-2 px-3 py-2 text-sm bg-red-600 text-white rounded-md hover:bg-red-700 disabled:opacity-50 transition-colors"
              >
                {isSaving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
                <span>{isSaving ? 'Saving...' : 'Try saving again'}</span>
              </button>
            </div>
          </div>
          <p className="mt-2 text-sm text-red-800">
            Your conversation is still here and hasn&apos;t been lost. Check your internet connection and try again.
            If it keeps failing, please let the research team know.
          </p>
        </div>
      )}

      {/* Analysis Modal */}
      {showAnalysis && analysisResults && (
        <div className="fixed inset-0 bg-black bg-opacity-60 backdrop-blur-sm flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-2xl shadow-2xl max-w-6xl w-full max-h-[90vh] overflow-hidden">
            {/* Header */}
            <div className="bg-gradient-to-r from-green-600 to-blue-600 px-6 py-4 text-white relative">
              <button
                onClick={() => setShowAnalysis(false)}
                className="absolute top-4 right-4 text-white/80 hover:text-white"
              >
                <X className="w-6 h-6" />
              </button>
              
              <div className="flex items-center space-x-3">
                <div className="bg-white/20 backdrop-blur-sm rounded-full p-2">
                  <BarChart3 className="w-6 h-6" />
                </div>
                <div>
                  <h2 className="text-2xl font-bold">Training Session Analysis</h2>
                  <p className="text-white/90 mt-1">
                    Cultural competency evaluation for your conversation with {currentPatient?.name}
                  </p>
                </div>
              </div>
            </div>

            {/* Content */}
            <div className="p-6 max-h-[75vh] overflow-y-auto">
              {/* Overall Performance */}
              <div className="mb-6">
                <h3 className="text-xl font-semibold text-gray-900 mb-4">Overall Performance</h3>
                <div className="grid grid-cols-2 md:grid-cols-3 gap-4">
                  {analysisResults.overallPerformance && Object.entries(analysisResults.overallPerformance).map(([key, value]) => (
                    <div key={key} className="bg-gray-50 rounded-lg p-4">
                      <div className="text-sm text-gray-600 mb-1">
                        {key.replace(/([A-Z])/g, ' $1').replace(/^./, str => str.toUpperCase())}
                      </div>
                      <div className={`text-2xl font-bold ${
                        (value as number) >= 8 ? 'text-green-600' : 
                        (value as number) >= 6 ? 'text-yellow-600' : 'text-red-600'
                      }`}>
                        {Number(value).toFixed(1)}/10
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              {/* Spanish proficiency, shown only when the patient was
                  Latino/Hispanic and the counselor actually wrote Spanish. */}
              {spanishScore && (
                <div className="mb-6">
                  <h3 className="text-xl font-semibold text-gray-900 mb-4">Spanish Proficiency</h3>
                  <div className="bg-indigo-50 border border-indigo-200 rounded-lg p-4">
                    <div className="flex items-baseline space-x-3 mb-3">
                      <span className={`text-3xl font-bold ${
                        spanishScore.score >= 8 ? 'text-green-600' :
                        spanishScore.score >= 6 ? 'text-yellow-600' : 'text-red-600'
                      }`}>
                        {spanishScore.score.toFixed(1)}<span className="text-base text-gray-500">/10</span>
                      </span>
                      <span className="text-sm text-indigo-900">{spanishScore.feedback}</span>
                    </div>
                    <div className="grid md:grid-cols-2 gap-3 text-sm">
                      <div>
                        <span className="font-medium text-indigo-700">Strength:</span>
                        <span className="ml-1 text-indigo-900">{spanishScore.strengths}</span>
                      </div>
                      <div>
                        <span className="font-medium text-indigo-700">To improve:</span>
                        <span className="ml-1 text-indigo-900">{spanishScore.improvement}</span>
                      </div>
                    </div>
                  </div>
                </div>
              )}

              {/* Cultural Analysis */}
              <div className="mb-6">
                <h3 className="text-xl font-semibold text-gray-900 mb-4">Cultural Competency Analysis</h3>
                <div className="grid md:grid-cols-2 gap-4">
                  <div className="bg-green-50 border border-green-200 rounded-lg p-4">
                    <h4 className="font-semibold text-green-900 mb-2">Strengths</h4>
                    <ul className="space-y-1 text-sm text-green-800">
                      {analysisResults.conversationAnalysis?.strengths?.map((strength: string, index: number) => (
                        <li key={index}>• {strength}</li>
                      ))}
                    </ul>
                  </div>
                  <div className="bg-blue-50 border border-blue-200 rounded-lg p-4">
                    <h4 className="font-semibold text-blue-900 mb-2">Cultural Highlights</h4>
                    <ul className="space-y-1 text-sm text-blue-800">
                      {analysisResults.conversationAnalysis?.goodCulturalMoments?.map((moment: string, index: number) => (
                        <li key={index}>• {moment}</li>
                      ))}
                    </ul>
                  </div>
                </div>
              </div>

              {/* Areas for Improvement */}
              <div className="mb-6">
                <h3 className="text-xl font-semibold text-gray-900 mb-4">Areas for Improvement</h3>
                <div className="grid md:grid-cols-2 gap-4">
                  <div className="bg-yellow-50 border border-yellow-200 rounded-lg p-4">
                    <h4 className="font-semibold text-yellow-900 mb-2">General Improvements</h4>
                    <ul className="space-y-1 text-sm text-yellow-800">
                      {analysisResults.conversationAnalysis?.weaknesses?.map((weakness: string, index: number) => (
                        <li key={index}>• {weakness}</li>
                      ))}
                    </ul>
                  </div>
                  <div className="bg-orange-50 border border-orange-200 rounded-lg p-4">
                    <h4 className="font-semibold text-orange-900 mb-2">Cultural Opportunities</h4>
                    <ul className="space-y-1 text-sm text-orange-800">
                      {analysisResults.conversationAnalysis?.culturalMisses?.map((miss: string, index: number) => (
                        <li key={index}>• {miss}</li>
                      ))}
                    </ul>
                  </div>
                </div>
              </div>

              {/* Specific Suggestions */}
              {analysisResults.suggestions && (
                <div className="mb-6">
                  <h3 className="text-xl font-semibold text-gray-900 mb-4">Specific Suggestions</h3>
                  <div className="space-y-4">
                    {analysisResults.suggestions.culturalCompetency?.length > 0 && (
                      <div className="bg-purple-50 border border-purple-200 rounded-lg p-4">
                        <h4 className="font-semibold text-purple-900 mb-2">Cultural Competency</h4>
                        <ul className="space-y-1 text-sm text-purple-800">
                          {analysisResults.suggestions.culturalCompetency.map((suggestion: string, index: number) => (
                            <li key={index}>• {suggestion}</li>
                          ))}
                        </ul>
                      </div>
                    )}
                    {analysisResults.suggestions.therapeuticTechnique?.length > 0 && (
                      <div className="bg-indigo-50 border border-indigo-200 rounded-lg p-4">
                        <h4 className="font-semibold text-indigo-900 mb-2">Therapeutic Technique</h4>
                        <ul className="space-y-1 text-sm text-indigo-800">
                          {analysisResults.suggestions.therapeuticTechnique.map((suggestion: string, index: number) => (
                            <li key={index}>• {suggestion}</li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </div>
                </div>
              )}

              {/* Patient Context Reminder */}
              {currentPatient && (
                <div className="bg-gray-50 border border-gray-200 rounded-lg p-4">
                  <h4 className="font-semibold text-gray-900 mb-2">Patient Context</h4>
                  <div className="grid grid-cols-2 md:grid-cols-4 gap-4 text-sm text-gray-600">
                    <div>
                      <span className="font-medium">Cultural Background:</span><br />
                      {currentPatient.culturalBackground.replace('-', ' ').replace(/\b\w/g, l => l.toUpperCase())}
                    </div>
                    <div>
                      <span className="font-medium">Primary Concern:</span><br />
                      {concernsOf(currentPatient)
                        .map(c => c.replace(/-/g, ' ').replace(/\b\w/g, l => l.toUpperCase()))
                        .join(', ')}
                    </div>
                    <div>
                      <span className="font-medium">Communication Style:</span><br />
                      {currentPatient.communicationStyle}
                    </div>
                    <div>
                      <span className="font-medium">Trust Level:</span><br />
                      {currentPatient.trustLevel}
                    </div>
                  </div>
                </div>
              )}
            </div>

            {/* Footer */}
            <div className="bg-gray-50 px-6 py-4 flex justify-between items-center">
              <p className="text-sm text-gray-600">
                💡 This analysis helps you improve your cultural competency skills
              </p>
              <div className="flex space-x-3">
                <button
                  onClick={() => setShowAnalysis(false)}
                  className="px-4 py-2 border border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50 transition-colors"
                >
                  Close
                </button>
                <button
                  onClick={resetSession}
                  className="px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition-colors"
                >
                  Start New Session
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

// Opening line for a patient who has been here before. A returning client does
// not reintroduce themselves -- they pick up from a week that has passed. Which
// opener fits depends on how the last session ended, so rapport and any
// unfinished business steer the choice.
function generateReturningOpeningMessage(
  patient: SimulatedPatient,
  memories: SessionMemory[]
): string {
  if (!memories.length) {
    return generateOpeningMessage(patient);
  }

  const latest = memories[memories.length - 1];
  const thread = latest.unresolvedThreads[0];
  const commitment = latest.counselorCommitments[0];

  const byRapport: Record<SessionMemory['rapportLevel'], string[]> = {
    high: [
      "Hey. I've actually been looking forward to this one.",
      "Hi. So, a lot has happened since last time.",
      "I thought about what we talked about last time. A lot, actually."
    ],
    medium: [
      "Hi again. It's been a week, I guess.",
      "Hey. I wasn't sure I'd come back, but here I am.",
      "Hi. Things have been... about the same, honestly."
    ],
    low: [
      "Hi.",
      "I'm here. I don't really know what else to say.",
      "Hey. Not much has changed, if that's what you're going to ask."
    ]
  };

  const openers = [...byRapport[latest.rapportLevel]];

  // Give the model's non-LLM opener something concrete to land on when the last
  // session left an obvious loose end.
  if (commitment && latest.rapportLevel !== 'low') {
    openers.push(`Hi. So, that thing I said I'd try — ${commitment.toLowerCase()} — I kind of did and kind of didn't.`);
  }
  if (thread && latest.rapportLevel === 'low') {
    openers.push("Hi. I've been thinking about whether I actually want to get into all that again.");
  }

  return openers[Math.floor(Math.random() * openers.length)];
}

// Helper function to generate opening message
function generateOpeningMessage(patient: SimulatedPatient): string {
  const openings = {
    anxiety: [
      "Hi, I'm not really sure how to start this. I've been feeling really anxious lately and thought maybe talking to someone would help.",
      "I've been having a lot of anxiety recently. I figured I should finally talk to someone about it.",
      "This is my first time doing this. I guess I'm here because I can't seem to stop worrying about everything."
    ],
    depression: [
      "I don't really know what's wrong with me. I just feel... empty lately. Nothing seems to matter anymore.",
      "I've been really down lately and I can't seem to shake it off.",
      "I feel like I'm just going through the motions. Everything feels pointless right now."
    ],
    'family-conflict': [
      "I'm having a lot of problems with my family right now. We just can't seem to understand each other.",
      "Things at home are really tense. My parents have expectations that I'm struggling to meet.",
      "I love my family, but sometimes I feel like we're from completely different worlds."
    ],
    // These four used to fall through to "I'm dealing with some perfectionism
    // issues" -- exactly the clinical self-labelling pilot testers flagged
    // (feedback 2.1b). Real clients name a situation, not a diagnosis.
    'academic-stress': [
      "Hi. Honestly I'm kind of behind on everything right now and I don't really know where to start.",
      "I've just had a lot going on. It's mostly work stuff, I think. It's fine, it's just a lot.",
      "So I haven't really been keeping up, and it's starting to get to me."
    ],
    'identity-issues': [
      "I don't really know how to explain why I'm here. I've just been feeling kind of... off. Like I don't fit anywhere.",
      "This is going to sound weird, but I've been thinking about who I am a lot lately. I don't know.",
      "Hi. I'm not sure this is the kind of thing people come in for, but I figured I'd try."
    ],
    'relationship-issues': [
      "So, things with someone close to me haven't been great. I keep replaying stuff in my head.",
      "I had kind of a big fight with someone and I can't stop thinking about it.",
      "Hi. I guess I'm here because of a relationship thing. It's complicated."
    ],
    'cultural-adjustment': [
      "Hi. I moved here not that long ago and it's been... harder than I thought, I guess.",
      "Everything here is just different. I don't know, I thought I'd be used to it by now.",
      "I'm not sure what to say. I'm just tired a lot, and I miss home more than I expected."
    ],
    perfectionism: [
      "I've been really stressed. I redid the same thing like four times last night and it still felt wrong.",
      "People keep telling me I'm doing fine, but it doesn't feel like it.",
      "Hi. I don't know, I just feel like I'm always behind, even when I'm not."
    ]
  };

  const concern = patient.mentalHealthConcern;
  const messages = openings[concern] || [
    "Hi. I'm not totally sure how to start. Things have just been hard lately."
  ];

  return messages[Math.floor(Math.random() * messages.length)];
}