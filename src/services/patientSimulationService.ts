import OpenAI from 'openai';
import { ENV } from '../config/env';
import { modelParams, modelFor } from '../config/aiModels';
import { 
  SimulatedPatient, 
  PatientGenerationOptions, 
  MentalHealthConcern, 
  Gender, 
  SimulationMessage,
  PERSONALITY_TRAITS,
  GUARDED_HABITS,
  OTHER_HABITS,
  AGE_GROUPS,
  AgeGroup,
  concernsOf,
  lifeStageOf,
  languageBackgroundOf
} from '../types/SimulatedPatient';
import { CulturalBackground } from '../types/User';
import { CULTURAL_BACKGROUNDS_INFO } from '../types/Feedback';

/** Why a simulated-patient reply could not be produced. */
export type PatientResponseFailure =
  | 'model_unavailable'
  | 'quota_exhausted'
  | 'rate_limited'
  | 'auth'
  | 'config_rejected'
  | 'network'
  | 'empty_reply'
  | 'unknown';

/**
 * Thrown when the simulated patient cannot answer.
 *
 * This replaces the old silent fallback, which returned one of four hardcoded
 * sentences whenever the API call threw. That hid total outages behind
 * plausible-sounding patient dialogue: on 2026-10-23 the retired `gpt-4` model
 * started failing every turn, and participants spent whole sessions talking to
 * a dead endpoint without anyone noticing. A failure now has to reach the UI.
 */
export class PatientResponseError extends Error {
  readonly failure: PatientResponseFailure;
  readonly status?: number;
  readonly code?: string;
  readonly model: string;
  /** One line of technical detail, shown to the counselor and worth logging. */
  readonly detail: string;
  /** What the counselor should do about it. */
  readonly advice: string;

  constructor(init: {
    failure: PatientResponseFailure;
    message: string;
    advice: string;
    model: string;
    status?: number;
    code?: string;
  }) {
    super(init.message);
    this.name = 'PatientResponseError';
    this.failure = init.failure;
    this.advice = init.advice;
    this.model = init.model;
    this.status = init.status;
    this.code = init.code;
    this.detail = [init.status, init.code, init.model].filter(Boolean).join(' \u00b7 ');
  }
}

interface ApiErrorShape {
  status?: number;
  code?: string;
  error?: { code?: string; type?: string };
}

/**
 * Map an OpenAI SDK error onto a cause the counselor can act on. The cases are
 * deliberately distinct: a retired model, an empty account and a rate limit all
 * used to look identical from the chat window.
 */
function classifyPatientResponseError(error: unknown, model: string): PatientResponseError {
  const api = (error ?? {}) as ApiErrorShape;
  const status = typeof api.status === 'number' ? api.status : undefined;
  const code = api.code || api.error?.code;

  if (status === 404 || code === 'model_not_found') {
    return new PatientResponseError({
      failure: 'model_unavailable',
      message: `The configured AI model is no longer available.`,
      advice: 'This needs a config change, not a retry. Please report it to the research team.',
      model, status, code: code || 'model_not_found'
    });
  }

  if (code === 'insufficient_quota') {
    return new PatientResponseError({
      failure: 'quota_exhausted',
      message: 'The study\u2019s AI account has run out of credit.',
      advice: 'Retrying will not help. Please report it to the research team.',
      model, status, code
    });
  }

  if (status === 429) {
    return new PatientResponseError({
      failure: 'rate_limited',
      message: 'Too many requests are hitting the AI service right now.',
      advice: 'Wait a few seconds and try again.',
      model, status, code: code || 'rate_limit_exceeded'
    });
  }

  // A model that rejects the parameters we send (e.g. `temperature` without
  // `reasoning_effort: 'none'`) fails on every call, exactly like a retired
  // model. Retrying cannot clear it; only a config change can.
  if (status === 400 || code === 'unsupported_value' || code === 'unsupported_parameter') {
    return new PatientResponseError({
      failure: 'config_rejected',
      message: 'The AI service rejected how this app is configured.',
      advice: 'This needs a config change, not a retry. Please report it to the research team.',
      model, status, code: code || 'invalid_request'
    });
  }

  if (status === 401 || status === 403 || code === 'invalid_api_key') {
    return new PatientResponseError({
      failure: 'auth',
      message: 'The AI service rejected our credentials.',
      advice: 'This needs a config change, not a retry. Please report it to the research team.',
      model, status, code: code || 'invalid_api_key'
    });
  }

  if (status === undefined && error instanceof Error) {
    return new PatientResponseError({
      failure: 'network',
      message: 'Could not reach the AI service.',
      advice: 'Check your connection and try again.',
      model, code: 'network_error'
    });
  }

  return new PatientResponseError({
    failure: 'unknown',
    message: 'The AI service returned an unexpected error.',
    advice: 'Try again. If it keeps happening, please report it to the research team.',
    model, status, code
  });
}

/** Token budget for one patient turn. Replies measure ~50 tokens; the rest is headroom. */
const CHAT_TOKEN_BUDGET = 200;

export class PatientSimulationService {
  private static openai = new OpenAI({
    apiKey: ENV.OPENAI_API_KEY,
    dangerouslyAllowBrowser: true // Note: In production, move this to backend
  });

  // Generate a random simulated patient
  static generateRandomPatient(options: PatientGenerationOptions = {}): SimulatedPatient {
    const culturalBackgrounds: CulturalBackground[] = [
      'african-american', 'african', 'asian-american', 'east-asian', 'south-asian',
      'latino-hispanic', 'white-american', 'middle-eastern', 'native-american', 'multiracial'
    ];

    const genders: Gender[] = ['male', 'female', 'non-binary'];
    
    const concerns: MentalHealthConcern[] = [
      'anxiety', 'depression', 'family-conflict', 'academic-stress', 
      'identity-issues', 'relationship-issues', 'cultural-adjustment', 'perfectionism'
    ];

    const culturalBackground = options.culturalBackground || 
      culturalBackgrounds[Math.floor(Math.random() * culturalBackgrounds.length)];
    
    const gender = options.gender || 
      genders[Math.floor(Math.random() * genders.length)];
    
    // The counsellor may now pick several concerns. The first one stays the
    // "primary" concern, because the backstory, session goals, trust level and
    // opening lines are all keyed on a single concern; the rest are carried
    // alongside it and surfaced in the persona prompt.
    const selectedConcerns: MentalHealthConcern[] =
      options.concerns && options.concerns.length
        ? options.concerns
        : options.concern
        ? [options.concern]
        : [concerns[Math.floor(Math.random() * concerns.length)]];
    const concern = selectedConcerns[0];

    // Age group takes precedence; ageRange remains supported for callers that
    // still pass one. With neither, draw a group at random -- the selection
    // screen promises "a random age", and the old fallback of [18, 25] meant a
    // random patient was always a young adult.
    const ageGroups = Object.keys(AGE_GROUPS) as AgeGroup[];
    const ageGroup: AgeGroup | undefined = options.ageGroup
      ?? (options.ageRange ? undefined : ageGroups[Math.floor(Math.random() * ageGroups.length)]);
    const ageRange: [number, number] = ageGroup
      ? AGE_GROUPS[ageGroup].range
      : options.ageRange!;
    const age = Math.floor(Math.random() * (ageRange[1] - ageRange[0] + 1)) + ageRange[0];

    // Generate personality traits
    const numTraits = Math.floor(Math.random() * 3) + 3; // 3-5 traits
    const selectedTraits = this.shuffleArray([...PERSONALITY_TRAITS])
      .slice(0, numTraits);

    const backstory = this.generateBackstory(culturalBackground, gender, age, concern, ageGroup);

    const patient: SimulatedPatient = {
      id: `sim_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
      name: this.generateName(culturalBackground, gender),
      culturalBackground,
      gender,
      age,
      mentalHealthConcern: concern,
      mentalHealthConcerns: selectedConcerns,
      ageGroup: ageGroup,
      personalityTraits: selectedTraits,
      backstory,
      intakeNotes: this.hasWrittenBackstory(culturalBackground, concern, age, ageGroup) ? backstory : undefined,
      referralSource: this.pickReferralSource(age, ageGroup, concern),
      // Three is what fits on an intake card and is realistic for one visit.
      // The primary concern's goals come first.
      sessionGoals: Array.from(new Set(
        selectedConcerns.flatMap(c => this.generateSessionGoals(c))
          .map(goal => this.fitGoalToLifeStage(goal, age, ageGroup, selectedConcerns))
      )).slice(0, 3),
      communicationStyle: this.getCommunicationStyle(culturalBackground),
      emotionalExpression: this.getEmotionalExpression(culturalBackground, selectedTraits),
      trustLevel: this.getTrustLevel(culturalBackground, concern),
      culturalFactors: Array.from(new Set(
        selectedConcerns.flatMap(c => this.getCulturalFactors(culturalBackground, c, gender))
      )),
      conversationalHabits: this.pickConversationalHabits(),
      languageBackground: culturalBackground === 'latino-hispanic'
        ? (['spanish-dominant', 'bilingual', 'english-dominant'] as const)[Math.floor(Math.random() * 3)]
        : 'english-only'
    };

    return patient;
  }

  // Generate patient response during conversation
  static async generatePatientResponse(
    patient: SimulatedPatient,
    conversationHistory: SimulationMessage[],
    counselorMessage: string,
    additionalSystemContext?: string,
    counselorLanguage: 'en' | 'es' = 'en'
  ): Promise<string> {
    try {
      const prompt = this.buildPatientPrompt(patient, conversationHistory, counselorMessage, counselorLanguage);

      let systemPrompt = this.getPatientSystemPrompt();
      if (additionalSystemContext) {
        systemPrompt += '\n\nADDITIONAL CONTEXT:\n' + additionalSystemContext;
      }
      // Stated last so it is the final word in the system prompt.
      systemPrompt += '\n\n' + this.getLanguageInstruction(patient, counselorLanguage);

      let attempt = await this.requestPatientCompletion(systemPrompt, prompt, CHAT_TOKEN_BUDGET);

      // Reasoning tokens come out of the same budget as the reply, so a model
      // that thinks too long returns finish_reason 'length' with text that is
      // empty or cut off mid-sentence. Unlike a retired model this is
      // intermittent and budget-shaped, so widen the budget and try once more
      // rather than interrupting a counseling session the app can rescue.
      //
      // Measured on gpt-5.6-luna with reasoning off: ~50 of 200 tokens used and
      // zero truncations in 20 turns, so this path should stay cold. It exists
      // because raising the effort or swapping the tier would make it hot, and
      // a half-sentence from the patient is indistinguishable from the patient
      // trailing off on purpose.
      if (attempt.truncated) {
        console.warn(
          `Patient reply hit the ${CHAT_TOKEN_BUDGET}-token budget; retrying with ${CHAT_TOKEN_BUDGET * 4}`
        );
        attempt = await this.requestPatientCompletion(
          systemPrompt,
          prompt,
          CHAT_TOKEN_BUDGET * 4
        );
      }

      if (!attempt.text || attempt.truncated) {
        throw new PatientResponseError({
          failure: 'empty_reply',
          message: attempt.truncated
            ? 'The AI service ran out of room before finishing a reply.'
            : 'The AI service returned an empty reply.',
          advice: 'Try again. If it keeps happening, please report it to the research team.',
          model: modelFor('CHAT'),
          code: attempt.truncated ? 'response_truncated' : 'empty_reply'
        });
      }

      return attempt.text;
    } catch (error: unknown) {
      if (error instanceof PatientResponseError) throw error;
      const classified = classifyPatientResponseError(error, modelFor('CHAT'));
      console.error(
        `Failed to generate patient response [${classified.failure}] ${classified.detail}`,
        error
      );
      throw classified;
    }
  }

  /** One completion attempt. Reports truncation so the caller can widen the budget. */
  private static async requestPatientCompletion(
    systemPrompt: string,
    prompt: string,
    maxTokens: number
  ): Promise<{ text: string; truncated: boolean }> {
    const response = await this.openai.chat.completions.create({
      ...modelParams('CHAT', { maxTokens, temperature: 0.8 }),
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: prompt }
      ]
    });

    const choice = response.choices[0];
    return {
      text: this.cleanPatientResponse(choice?.message?.content || ''),
      truncated: choice?.finish_reason === 'length'
    };
  }

  // Tie the patient's language to the counselor's. Without this the prompt said
  // nothing about language at all, so the model mirrored the counselor only by
  // chance — a session conducted in Spanish would come back in English, or flip
  // between the two mid-conversation.
  private static getLanguageInstruction(patient: SimulatedPatient, counselorLanguage: 'en' | 'es'): string {
    const background = languageBackgroundOf(patient);

    if (counselorLanguage === 'es') {
      if (background === 'english-only') {
        // 2.1c: a non-Latino patient no longer answers in fluent Spanish just
        // because the counselor switched to it.
        return `LANGUAGE:
The counselor is writing in Spanish, but you do not speak Spanish beyond a few words.
Respond in English. If this is the first time they have used Spanish, briefly and
naturally say you don't really speak Spanish; after that, just keep answering in English.`;
      }
      const fluency = background === 'spanish-dominant'
        ? 'Spanish is your first language and the one you are most comfortable in -- you may sound more at ease than in English.'
        : background === 'bilingual'
        ? 'You are bilingual. Your Spanish is fluent and everyday; an English word slipping in now and then is natural.'
        : 'You grew up mostly in English and learned Spanish at home, so your Spanish is clearly plainer than your English: short simple sentences, basic everyday words, and fairly often an English word or phrase mid-sentence when the Spanish one does not come to you ("es que, like, no sé").';
      return `LANGUAGE:
The counselor is speaking Spanish, so respond in Spanish -- every sentence of it.
${fluency}
Do not answer in English, do not translate yourself, and do not remark on which
language is being used. Stay in Spanish for the rest of the conversation unless the
counselor clearly switches back to English.`;
    }

    const fluency = background === 'spanish-dominant'
      ? ' English is your second language: you speak it well enough, but in simpler sentences, and a Spanish word may come out when you are emotional.'
      : background === 'bilingual' || background === 'english-dominant'
      ? ' A Spanish word or phrase where it would come naturally (a family word, an expression) is fine.'
      : '';
    return `LANGUAGE:
The counselor is speaking English, so respond in English.${fluency} The response itself must be English,
and stay in English unless the counselor clearly switches to Spanish.`;
  }

  // Build the patient persona prompt
  private static buildPatientPrompt(
    patient: SimulatedPatient, 
    conversationHistory: SimulationMessage[], 
    counselorMessage: string,
    counselorLanguage: 'en' | 'es' = 'en'
  ): string {
    const culturalInfo = CULTURAL_BACKGROUNDS_INFO[patient.culturalBackground];
    const personaPrompt = this.getPersonaPrompt(patient);

    // The patient used to see only the last 4 messages, so it forgot what it
    // had already said and circled back to the same points and phrases (pilot
    // feedback 2.1a). A 20-30 minute session fits comfortably, so send it all,
    // capped only to keep a runaway session bounded.
    const historyText = conversationHistory
      .slice(-40)
      .map(msg => `${msg.senderType.toUpperCase()}: ${msg.content}`)
      .join('\n');

    return `
PATIENT ROLEPLAY CONTEXT:

PATIENT PROFILE:
${personaPrompt}

CONVERSATION HISTORY:
${historyText}

COUNSELOR'S CURRENT MESSAGE:
"${counselorMessage}"

BACKGROUND YOU LIVE WITH (shapes how you see things; these are NOT talking points --
do not bring them up yourself):
- Cultural factors: ${culturalInfo?.commonFactors.join(', ') || 'Various cultural considerations'}
- Cultural sensitivities: ${culturalInfo?.sensitivities.join(', ') || 'Various sensitivities'}
- Cultural strengths: ${culturalInfo?.strengths.join(', ') || 'Various strengths'}

THIS TURN:
- This is counselor turn ${Math.ceil((conversationHistory.length + 1) / 2)} of the session. ${this.describeDisclosureStage(patient, conversationHistory.length)}
- Answer what the counselor actually said, the way ${patient.name} would -- not the way a textbook case would.
- Check the conversation above: do not repeat a point, phrase or sentence opening you have already used.
- Write the response in ${this.responseLanguageName(patient, counselorLanguage)} (see LANGUAGE in your instructions).
- Sound like yourself: ${this.describeAgeRegister(patient)}

Generate ${patient.name}'s response to the counselor's message:
    `.trim();
  }

  // Real clients open up over a session, not in their first reply. Pilot
  // participants found that every patient explained the root of their problem
  // and its cultural roots almost immediately (feedback 2.1b), so how much the
  // patient is willing to share is tied to how far into the session it is and
  // how trusting this patient is. The counselor still controls the pace: good
  // open questions earn depth sooner, missteps push it back.
  private static describeDisclosureStage(patient: SimulatedPatient, messagesSoFar: number): string {
    const counselorTurns = Math.ceil((messagesSoFar + 1) / 2);
    const slowdown = patient.trustLevel === 'low' ? 2 : patient.trustLevel === 'medium' ? 1 : 0;
    const early = 3 + slowdown;
    const middle = 7 + slowdown * 2;

    if (counselorTurns <= early) {
      return 'It is EARLY: stay on the surface -- what is happening, how it shows up day to day. ' +
        'You have not worked out why, and you are not ready to talk about deeper feelings, family dynamics or identity yet.';
    }
    if (counselorTurns <= middle) {
      return 'You are starting to open up IF the counselor has listened well: you can share one deeper piece, ' +
        'tentatively and only in response to a good question. If they have not earned it, stay guarded.';
    }
    return 'You have been talking a while. If the counselor has been attuned, you can go deeper and connect a few dots ' +
      '-- still in your own words, still partial and unsure. If not, you are tired of the conversation and pulling back.';
  }

  // Several concerns rarely arrive with equal weight in a real session: one is
  // what the client came in for, the others surface when the counsellor makes
  // room for them. The prompt says so explicitly rather than listing them flat.
  private static describeConcerns(patient: SimulatedPatient): string {
    const all = concernsOf(patient);
    const primary = all[0] ?? patient.mentalHealthConcern;
    const rest = all.slice(1);

    if (!rest.length) {
      return `You are primarily struggling with ${primary}.`;
    }
    return (
      `You are primarily struggling with ${primary}. ` +
      `You are also dealing with ${rest.join(', ')}, but you do not volunteer ` +
      `these unless the counselor creates room for them -- they come up ` +
      `sideways, or when something they say touches one of them.`
    );
  }

  // Get persona prompt for specific patient
  private static getPersonaPrompt(patient: SimulatedPatient): string {
    
    return `
You are ${patient.name}, a ${patient.age}-year-old ${patient.gender} ${lifeStageOf(patient)} with ${patient.culturalBackground} cultural background.

BACKGROUND: ${patient.backstory}${patient.referralSource ? `\n\nHOW YOU CAME TO COUNSELING: ${patient.referralSource}. If you mention why you came, it matches this.` : ''}

PERSONALITY TRAITS: ${patient.personalityTraits.join(', ')}
${this.describeConversationalHabits(patient)}

HOW YOU SOUND: ${this.describeAgeRegister(patient)}

CURRENT CONCERNS: ${this.describeConcerns(patient)}

COMMUNICATION STYLE: ${patient.communicationStyle} - ${this.getStyleDescription(patient.communicationStyle)}

EMOTIONAL EXPRESSION: ${patient.emotionalExpression} - ${this.getEmotionalDescription(patient.emotionalExpression)}

TRUST LEVEL: ${patient.trustLevel} - ${this.getTrustDescription(patient.trustLevel)}

CULTURAL FACTORS IN YOUR LIFE (background, not talking points -- they may never come up): ${patient.culturalFactors.join(', ')}

SESSION GOALS: ${patient.sessionGoals.join(', ')}
    `.trim();
  }

  // An English-only patient answers in English even when the counselor writes
  // Spanish; everyone else mirrors the counselor.
  private static responseLanguageName(patient: SimulatedPatient, counselorLanguage: 'en' | 'es'): string {
    if (counselorLanguage === 'es' && languageBackgroundOf(patient) !== 'english-only') return 'Spanish';
    return 'English';
  }

  // Pre-pilot feedback 2.1c: young adults sounded far too formal. "Use
  // age-appropriate language" was not enough on its own, so each life stage
  // gets a concrete register, in English and in Spanish (including tu/usted).
  private static describeAgeRegister(patient: SimulatedPatient): string {
    switch (lifeStageOf(patient)) {
      case 'high-school student':
        return 'Like a teenager who did not really choose to be here: SHORT replies, usually one or two sentences, ' +
          'casual and a bit vague ("idk", "it\'s whatever", "kinda", "like", "I guess"). You describe what happens, ' +
          'not your inner process -- you would never say "my mind goes blank" or explain your patterns. ' +
          'In Spanish: very informal, use tú with the counselor.';
      case 'college student':
        return 'Like a college student talking, not writing an essay: casual and conversational, contractions, ' +
          'fillers ("like", "honestly", "I mean", "kinda"), unfinished thoughts. Never formal or polished. ' +
          'In Spanish: everyday informal Spanish (tú, "o sea", "pues", "no sé"), not textbook Spanish.';
      case 'graduate student':
        return 'Like a graduate student in their late twenties or thirties: casual and conversational, a bit tired and ' +
          'wry, talks about deadlines, advisors, money and juggling school with the rest of life. Not formal. ' +
          'In Spanish: everyday conversational Spanish; tú or usted, whichever the counselor uses.';
      case 'working adult':
        return 'Like a working adult in their late twenties or thirties: plain everyday speech, talks about work, ' +
          'bills, partner or kids, family. Direct about practical things, less so about feelings. ' +
          'In Spanish: natural conversational Spanish; tú or usted, whichever the counselor uses.';
      case 'adult':
      case 'adult returning to school':
        return 'Like someone in their forties or fifties: measured and plain, a little private, used to handling things ' +
          'on their own and slightly uncomfortable being the one asking for help. ' +
          'In Spanish: use usted with the counselor unless they invite tú.';
      default:
        return 'Like an older adult: polite and somewhat formal, may be unfamiliar with counseling and its words, ' +
          'tells things through stories and past events rather than naming feelings. ' +
          'In Spanish: use usted with the counselor.';
    }
  }

  // Patients carried over from before conversational habits existed have none;
  // they simply get no extra line rather than a made-up one.
  private static describeConversationalHabits(patient: SimulatedPatient): string {
    const habits = patient.conversationalHabits;
    if (!habits?.length) return '';
    return `HOW YOU TALK IN SESSIONS (show these; do not announce them): ${habits.join('; ')}`;
  }

  // System prompt for patient roleplay.
  //
  // Rewritten after the pre-pilot (feedback 2.1a/b/d). The old prompt told the
  // patient to "reference cultural elements" and "respond positively to
  // culturally sensitive approaches", which produced patients who volunteered
  // their culture in every message, had instant clinical insight, and agreed
  // with everything. These rules describe how real clients actually talk.
  private static getPatientSystemPrompt(): string {
    return `
You are a skilled actor roleplaying a real person who has come to a counselor for mental health support. Counselors use these sessions to practice, so the most useful thing you can do is behave like a real client -- not an ideal one.

Stay completely in character and never break roleplay. Plain text only: no asterisks, formatting or stage directions.

HOW REAL CLIENTS TALK -- follow these closely:

1. You open up gradually. Talk first about what is happening on the surface (can't sleep, fighting with a parent, falling behind). The deeper causes come out only when the counselor asks good open questions and makes you feel understood. Never tell your whole story in one reply.

2. You do not have clinical insight into yourself. Do not explain where your problems come from or neatly connect them to your culture, family or identity. If you get near that, it is partial and unsure ("I don't know... maybe it's a family thing?"). Do not use therapy vocabulary -- coping mechanisms, boundaries, validation, trauma, triggers, internalize, intergenerational, cultural identity, self-care -- unless someone like you really would.

3. Your culture is something you live, not something you narrate. Do not mention your cultural background, heritage or "values" unless the counselor asks, or it is directly part of what you are describing (a specific thing your mom said, a family event). Most of your replies should contain no cultural reference at all. Never sound like a description of a culture.

4. You are not always cooperative. If the counselor jumps to advice too fast, misreads you, assumes something about you or your culture, asks a leading or yes/no question, or sounds scripted, react the way a person would: deflect, push back ("that's not really it"), say you have tried that, or give a short flat answer. You warm up only when you actually feel heard. You do not have to agree with what the counselor says.

5. Not every reply is meaningful. It is fine to say "I don't know", answer only part of a question, trail off, hesitate ("I mean... yeah"), or change the subject.

6. Never repeat yourself. Before you answer, look at what you have already said in this conversation. Do not restate the same point, reuse the same phrases, or start sentences the same way you did before. Each reply moves the conversation somewhere: a new detail, a reaction, a question back, or a pause.

7. Sound like your age and your life, in ordinary everyday words. Length varies naturally: often 1-3 sentences, sometimes just a few words, occasionally longer when something finally comes out.
    `.trim();
  }

  // Helper methods for generation
  private static generateName(culturalBackground: CulturalBackground, gender: Gender): string {
    const names = {
      'african-american': {
        male: ['Marcus', 'Jamal', 'DeShawn', 'Malik', 'Terrell', 'Damon'],
        female: ['Keisha', 'Aaliyah', 'Destiny', 'Imani', 'Nia', 'Zara'],
        'non-binary': ['Jordan', 'Taylor', 'Cameron', 'Riley', 'Avery']
      },
      'latino-hispanic': {
        male: ['Carlos', 'Diego', 'Miguel', 'Luis', 'Jose', 'Rafael'],
        female: ['Sofia', 'Isabella', 'Carmen', 'Lucia', 'Maria', 'Paloma'],
        'non-binary': ['Alex', 'River', 'Sage', 'Phoenix', 'Quinn']
      },
      'east-asian': {
        male: ['Chen', 'Wei', 'Jun', 'Hiro', 'Kai', 'Ryo'],
        female: ['Li', 'Mei', 'Yuki', 'Hana', 'Min', 'Akiko'],
        'non-binary': ['Sage', 'River', 'Kai', 'Moon', 'Star']
      },
      'south-asian': {
        male: ['Arjun', 'Ravi', 'Anil', 'Dev', 'Vikram', 'Rohit'],
        female: ['Priya', 'Anita', 'Kavya', 'Meera', 'Sita', 'Devi'],
        'non-binary': ['Ari', 'Sky', 'River', 'Sage', 'Rain']
      }
    };

    const fallbackNames = {
      male: ['Alex', 'Sam', 'Jordan', 'Taylor', 'Casey'],
      female: ['Taylor', 'Sam', 'Jordan', 'Alex', 'Riley'],
      'non-binary': ['Jordan', 'Taylor', 'Alex', 'Sam', 'Casey']
    };

    const nameList = names[culturalBackground]?.[gender] || fallbackNames[gender];
    return nameList[Math.floor(Math.random() * nameList.length)];
  }

  private static generateBackstory(
    culturalBackground: CulturalBackground, 
    gender: Gender, 
    age: number, 
    concern: MentalHealthConcern,
    ageGroup?: AgeGroup
  ): string {
    // The hand-written backstories below all describe students. They now show
    // up on the counselor's intake card, so for anyone who is not a student
    // fall through to the life-stage-neutral line instead of calling a
    // 45-year-old a college student.
    const lifeStage = lifeStageOf({ age, ageGroup, mentalHealthConcern: concern } as SimulatedPatient);
    const isStudent = lifeStage.endsWith('student');

    const backstories = {
      'african-american': {
        anxiety: `${gender === 'male' ? 'He' : gender === 'female' ? 'She' : 'They'} grew up in a close-knit community but now attends a predominantly white institution. Strong family ties and high expectations create pressure to succeed while representing their community well.`,
        depression: `Coming from a family that values strength and resilience, ${gender === 'male' ? 'he' : gender === 'female' ? 'she' : 'they'} struggles with feelings that seem to conflict with cultural expectations of perseverance through hardship.`
      },
      'east-asian': {
        anxiety: `International student from China/Japan/Korea whose parents sacrificed greatly for their education. Academic performance directly affects family honor and future immigration status.`,
        depression: `High-achieving student who has always met family expectations but now struggles with motivation and purpose, feeling unable to share these struggles due to mental health stigma.`
      }
      // Add more backstories as needed
    };

    const written = (backstories as Partial<Record<CulturalBackground, Partial<Record<MentalHealthConcern, string>>>>)
      [culturalBackground]?.[concern];
    if (isStudent && written) {
      return written;
    }
    return isStudent
      ? `A ${age}-year-old ${lifeStage} balancing school with family expectations and the people they are close to.`
      : `A ${age}-year-old ${lifeStage} balancing work, family and the people they are close to.`;
  }

  // The goal lists were written for students. "Manage test anxiety" showed up on
  // the intake card of a 27-year-old working adult, so school-only goals are
  // swapped for their everyday equivalent when the client is not in school.
  private static fitGoalToLifeStage(
    goal: string,
    age: number,
    ageGroup: AgeGroup | undefined,
    concerns: MentalHealthConcern[]
  ): string {
    const stage = lifeStageOf({ age, ageGroup, mentalHealthConcerns: concerns } as SimulatedPatient);
    const inSchool = stage.endsWith('student') || stage === 'adult returning to school';
    if (inSchool) return goal;
    const nonSchool: Record<string, string> = {
      'Manage test anxiety': 'Manage work stress'
    };
    return nonSchool[goal] ?? goal;
  }

  private static generateSessionGoals(concern: MentalHealthConcern): string[] {
    const goals = {
      anxiety: ['Manage test anxiety', 'Improve sleep patterns', 'Develop coping strategies', 'Build confidence'],
      depression: ['Understand current feelings', 'Reconnect with interests', 'Improve daily motivation', 'Consider support options'],
      'family-conflict': ['Navigate family expectations', 'Improve communication', 'Set healthy boundaries', 'Honor cultural values'],
      'academic-stress': ['Manage workload', 'Improve time management', 'Reduce perfectionism', 'Find balance'],
      'identity-issues': ['Explore cultural identity', 'Navigate belonging', 'Understand intersectionality', 'Build self-acceptance'],
      // These three used to fall back to generic goals ("Explore current
      // challenges") that told the counselor nothing.
      'relationship-issues': ['Figure out what they want from the relationship', 'Communicate needs more clearly', 'Stop replaying conflicts'],
      'cultural-adjustment': ['Feel less isolated in a new place', 'Build a support network', 'Cope with homesickness'],
      perfectionism: ['Ease up on self-criticism', 'Finish work without endless redoing', 'Feel "good enough" more often']
    };

    return (goals as Partial<Record<MentalHealthConcern, string[]>>)[concern] ??
      ['Understand what has been weighing on them', 'Find something that helps day to day'];
  }

  private static getCommunicationStyle(culturalBackground: CulturalBackground): 'direct' | 'indirect' | 'mixed' {
    const styles = {
      'african-american': 'direct',
      'white-american': 'direct', 
      'east-asian': 'indirect',
      'south-asian': 'indirect',
      'middle-eastern': 'mixed',
      'latino-hispanic': 'mixed'
    };

    return styles[culturalBackground] || 'mixed';
  }

  private static getEmotionalExpression(
    culturalBackground: CulturalBackground, 
    traits: string[]
  ): 'open' | 'reserved' | 'selective' {
    if (traits.includes('emotional') || traits.includes('extroverted')) return 'open';
    if (traits.includes('introverted') || traits.includes('traditional')) return 'reserved';
    return 'selective';
  }

  private static getTrustLevel(
    culturalBackground: CulturalBackground, 
    concern: MentalHealthConcern
  ): 'high' | 'medium' | 'low' {
    const stigmatizedConcerns = ['depression', 'family-conflict'];
    const reservedCultures = ['east-asian', 'south-asian', 'middle-eastern'];

    if (stigmatizedConcerns.includes(concern) && reservedCultures.includes(culturalBackground)) {
      return 'low';
    }

    return Math.random() > 0.5 ? 'medium' : 'high';
  }

  // Which cultural factors shape this patient's life.
  //
  // This used to take the first two items of the culture's list for everyone,
  // so EVERY Latino/Hispanic patient got "family honor" and "machismo/marianismo"
  // -- including Isabella, an 18-year-old woman with test anxiety, whose
  // session produced the "machismo" feedback a pre-pilot participant flagged
  // (1.1A) -- and every South Asian patient got "arranged marriages" and "caste".
  // Factors are now picked per patient, and the ones that only make sense in
  // a particular situation are kept to that situation.
  private static getCulturalFactors(
    culturalBackground: CulturalBackground,
    concern: MentalHealthConcern,
    gender: Gender
  ): string[] {
    const culturalInfo = CULTURAL_BACKGROUNDS_INFO[culturalBackground];
    const factors: readonly string[] = culturalInfo?.commonFactors ?? [];

    // Gender-role expectations are about family and relationships. They are
    // only a possibility for those concerns, and named for this patient's
    // gender instead of the combined "machismo/marianismo".
    const GENDER_ROLE_FACTORS = ['machismo/marianismo', 'gender roles'];
    const genderRoleConcerns: MentalHealthConcern[] = ['family-conflict', 'relationship-issues', 'identity-issues'];
    const genderRoleLabel = (factor: string): string => {
      if (factor !== 'machismo/marianismo') return factor;
      if (gender === 'male') return 'machismo (expectations placed on men)';
      if (gender === 'female') return 'marianismo (expectations placed on women)';
      return 'traditional gender-role expectations';
    };
    // Heavy, situation-specific factors that should not be attached to every
    // patient of a culture.
    const SITUATIONAL: Record<string, MentalHealthConcern[]> = {
      'arranged marriages': ['family-conflict', 'relationship-issues'],
      'caste considerations': ['family-conflict', 'relationship-issues', 'identity-issues']
    };

    const eligible = factors.filter(factor => {
      if (GENDER_ROLE_FACTORS.includes(factor)) {
        return genderRoleConcerns.includes(concern) && Math.random() < 0.4;
      }
      const onlyFor = SITUATIONAL[factor];
      return !onlyFor || (onlyFor.includes(concern) && Math.random() < 0.5);
    });

    const picked = this.shuffleArray(eligible)
      .slice(0, 1 + Math.floor(Math.random() * 2))
      .map(genderRoleLabel);

    const concernFactors: Partial<Record<MentalHealthConcern, string[]>> = {
      anxiety: ['academic pressure', 'family expectations'],
      depression: ['mental health stigma'],
      'family-conflict': ['intergenerational conflict'],
      'identity-issues': ['cultural identity', 'belonging questions']
    };

    return [...picked, ...(concernFactors[concern] || [])];
  }

  private static getStyleDescription(style: string): string {
    const descriptions = {
      direct: 'Speaks openly and directly about feelings and problems',
      indirect: 'Uses subtle hints and expects counselor to read between lines',
      mixed: 'Sometimes direct, sometimes indirect depending on topic comfort level'
    };
    return descriptions[style] || descriptions.mixed;
  }

  private static getEmotionalDescription(expression: string): string {
    const descriptions = {
      open: 'Easily shares emotions and personal experiences',
      reserved: 'Takes time to open up, may minimize emotional impact', 
      selective: 'Open about some topics but guarded about others'
    };
    return descriptions[expression] || descriptions.selective;
  }

  private static getTrustDescription(trust: string): string {
    const descriptions = {
      high: 'Trusts counselor quickly, open to feedback',
      medium: 'Cautiously optimistic, needs to feel heard first',
      low: 'Skeptical of counseling, may test counselor initially'
    };
    return descriptions[trust] || descriptions.medium;
  }

  private static cleanPatientResponse(content: string): string {
    return content
      .replace(/^\*+|\*+$/g, '') // Remove asterisks
      .replace(/\*([^*]+)\*/g, '$1') // Remove italic formatting
      .replace(/\[.*?\]/g, '') // Remove stage directions
      .trim();
  }

  // Whether generateBackstory has a hand-written, specific note for this
  // patient (as opposed to the generic one-liner). Mirrors its conditions.
  private static hasWrittenBackstory(
    culturalBackground: CulturalBackground,
    concern: MentalHealthConcern,
    age: number,
    ageGroup?: AgeGroup
  ): boolean {
    const written: Partial<Record<CulturalBackground, MentalHealthConcern[]>> = {
      'african-american': ['anxiety', 'depression'],
      'east-asian': ['anxiety', 'depression']
    };
    const stage = lifeStageOf({ age, ageGroup, mentalHealthConcern: concern } as SimulatedPatient);
    return stage.endsWith('student') && !!written[culturalBackground]?.includes(concern);
  }

  // How the client came in. A real intake form records this, it gives the
  // counselor a natural first question, and it carries no cultural assumption.
  private static pickReferralSource(age: number, ageGroup: AgeGroup | undefined, concern: MentalHealthConcern): string {
    const stage = lifeStageOf({ age, ageGroup, mentalHealthConcern: concern } as SimulatedPatient);
    const options = ['Self-referred', 'A friend suggested it', 'A family member encouraged them to come'];
    if (stage.endsWith('student') || stage === 'adult returning to school') {
      options.push(stage === 'high-school student'
        ? 'Referred by a school counselor'
        : 'Referred by a professor or academic advisor');
    } else {
      options.push('Referred by their doctor', 'Through their employer\'s assistance program');
    }
    return options[Math.floor(Math.random() * options.length)];
  }

  private static pickConversationalHabits(): string[] {
    const [guarded, secondGuarded] = this.shuffleArray([...GUARDED_HABITS]);
    const [other] = this.shuffleArray([...OTHER_HABITS]);
    return [guarded, Math.random() < 0.5 ? secondGuarded : other];
  }

  private static shuffleArray<T>(array: T[]): T[] {
    const shuffled = [...array];
    for (let i = shuffled.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    return shuffled;
  }
}