import OpenAI from 'openai';
import { ENV } from '../config/env';
import { modelFor, modelParams } from '../config/aiModels';
import { 
  ConversationAnalysisContext, 
  ConversationFeedback, 
  CULTURAL_BACKGROUNDS_INFO 
} from '../types/Feedback';
import { CulturalBackground } from '../types/User';

export class ConversationAnalysisService {
  private static openai = new OpenAI({
    apiKey: ENV.OPENAI_API_KEY,
    dangerouslyAllowBrowser: true // Note: In production, move this to backend
  });

  // Main conversation analysis function
  static async analyzeFullConversation(context: ConversationAnalysisContext): Promise<Omit<ConversationFeedback, 'id' | 'analyzedAt'>> {
    try {
      console.log('Starting full conversation analysis for conversation:', context.conversationId);
      
      const prompt = this.buildConversationAnalysisPrompt(context);
      console.log('Conversation analysis prompt built for cultural background:', context.culturalBackground);

      const response = await this.openai.chat.completions.create({
        ...modelParams('ANALYSIS', { maxTokens: 6000, temperature: 0.2 }),
        messages: [
          {
            role: 'system',
            content: this.getConversationAnalysisSystemPrompt()
          },
          {
            role: 'user',
            content: prompt
          }
        ]
      });

      const analysisResult = response.choices[0]?.message?.content;
      if (!analysisResult) {
        throw new Error('No analysis result received from OpenAI');
      }

      console.log('Raw conversation analysis result:', analysisResult);
      const parsedResult = this.parseConversationAnalysisResult(analysisResult, context);
      
      console.log('Conversation analysis completed successfully');
      return {
        conversationId: context.conversationId,
        counselorId: context.counselorId,
        studentId: context.studentId,
        overallPerformance: parsedResult.overallPerformance,
        conversationAnalysis: parsedResult.conversationAnalysis,
        suggestions: parsedResult.suggestions,
        analysisContext: context,
        aiModel: modelFor('ANALYSIS'),
        analysisVersion: '2.0',
        reviewedByCounselor: false,
        flaggedForReview: this.shouldFlagConversationForReview(parsedResult.overallPerformance),
        trainingDataQuality: this.assessConversationTrainingDataQuality(parsedResult.overallPerformance, context)
      };
    } catch (error: Error | unknown) {
      console.error('Failed to analyze conversation:', error);
      throw new Error('Conversation analysis failed: ' + error.message);
    }
  }

  // Build the conversation analysis prompt
  private static buildConversationAnalysisPrompt(context: ConversationAnalysisContext): string {
    const culturalInfo = CULTURAL_BACKGROUNDS_INFO[context.culturalBackground];
    
    // Format conversation messages for analysis
    const conversationText = context.messages.map((msg, index) => 
      `Message ${index + 1} (${msg.senderType.toUpperCase()}): ${msg.content}`
    ).join('\n\n');

    return `
COMPREHENSIVE CONVERSATION ANALYSIS REQUEST

STUDENT CULTURAL CONTEXT:
- Cultural Background: ${context.culturalBackground}

CONVERSATION METADATA:
- Conversation ID: ${context.conversationId}
- Total Messages: ${context.conversationSummary.totalMessages}
- Student Messages: ${context.conversationSummary.studentMessages}
- Counselor Messages: ${context.conversationSummary.counselorMessages}
- Duration: ${context.conversationSummary.conversationDuration}
- Urgency Level: ${context.conversationSummary.urgencyLevel}${context.conversationSummary.mainTopics.length ? `
- Main Topics: ${context.conversationSummary.mainTopics.join(', ')}` : ''}${context.conversationSummary.emotionalProgression.length ? `
- Emotional Progression: ${context.conversationSummary.emotionalProgression.join(' → ')}` : ''}
- Conversation Outcome: ${context.conversationSummary.conversationOutcome}

STUDENT PROFILE:
${context.studentProfile ? `
- Age: ${context.studentProfile.age || 'Not specified'}
- Gender: ${context.studentProfile.gender || 'Not specified'}
- Life stage: ${context.studentProfile.lifeStage || 'Not specified'}
- Presenting concern(s): ${context.studentProfile.presentingConcerns?.join(', ') || 'Not specified'}
- Previous Sessions: ${context.studentProfile.previousSessions || 'First session'}
- Cultural Notes: ${context.studentProfile.culturalNotes?.join(', ') || 'None'}
- Communication Style: ${context.studentProfile.preferredCommunicationStyle || 'Not specified'}
` : 'No detailed profile available'}

COMPLETE CONVERSATION THREAD:
${conversationText}

ANALYSIS INSTRUCTIONS:
Please provide a comprehensive analysis of the counselor's performance throughout this ENTIRE conversation. Focus on:

1. CONVERSATION FLOW (1-10): How well did the counselor guide the conversation? Was there natural progression?
2. CULTURAL SENSITIVITY (1-10): Consistent cultural awareness and respect throughout the conversation?
3. THERAPEUTIC PROGRESS (1-10): Did the student make progress? Was the conversation helpful?
4. PROFESSIONAL BOUNDARIES (1-10): Were appropriate therapeutic boundaries maintained?
5. EMPATHY (1-10): Consistent empathetic responses throughout the conversation?

DETAILED ANALYSIS AREAS:
- STRENGTHS: What did the counselor do exceptionally well throughout the conversation?
- WEAKNESSES: What patterns of behavior need improvement?
- CULTURAL ANALYSIS: Missed cultural opportunities and excellent cultural moments
- CONVERSATION PACING: Was the pace appropriate for this cultural context?
- QUESTIONING TECHNIQUE: Quality and cultural appropriateness of questions
- SPECIFIC MOMENTS: Point to specific message numbers with praise or constructive criticism

POSSIBLY RELEVANT CULTURAL FACTORS FOR ${context.culturalBackground.toUpperCase()} -- background knowledge only, NOT a checklist:
- Factors that come up for some clients: ${culturalInfo?.commonFactors.join(', ')}
- Sensitivities: ${culturalInfo?.sensitivities.join(', ')}
- Strengths: ${culturalInfo?.strengths.join(', ')}
Most of these will NOT apply to this client. Use one only if the client's own words in the
conversation point to it (see CULTURAL FEEDBACK RULES).

Provide specific, actionable feedback that recognizes good work AND provides clear improvement suggestions.
    `.trim();
  }

  // System prompt for conversation analysis
  private static getConversationAnalysisSystemPrompt(): string {
    return `
You are an expert cultural competency supervisor and therapeutic conversation analyst. Your role is to analyze COMPLETE conversations between counselors and students from diverse cultural backgrounds, providing comprehensive, balanced feedback.

ANALYSIS REQUIREMENTS:
1. Analyze the ENTIRE conversation flow, not individual messages
2. Provide balanced feedback - acknowledge strengths AND areas for improvement
3. Be specific about which parts of the conversation worked well and which didn't
4. Consider cultural context throughout the entire interaction
5. Assess therapeutic progression and student benefit
6. Reference specific message numbers when giving examples

SCORING GUIDELINES (1-10 scale):
- 9-10: Exceptional - Demonstrates outstanding cultural competency and therapeutic skill throughout
- 7-8: Good - Shows solid understanding with minor areas for improvement
- 5-6: Needs Improvement - Adequate but missing key cultural or therapeutic elements
- 3-4: Poor - Significant cultural missteps or therapeutic concerns
- 1-2: Very Poor - Potentially harmful or highly inappropriate

CULTURAL FEEDBACK RULES (pre-pilot feedback 1.1A: the old feedback applied generic
cultural concepts mechanically, e.g. raising "machismo" with a female client whose
concern had nothing to do with gender roles):
- Anchor every cultural point to THIS client's presentation: what they actually said,
  their presenting concern, their age, gender and life stage. Each item in
  "culturalMisses" and "goodCulturalMoments" must name the message number and the
  client's words that make the cultural factor relevant.
- Never fault the counselor for not raising a cultural factor the client gave no sign
  of. If the client never brought up family, religion, immigration, gender roles or
  identity, the counselor was not wrong to stay with what the client did bring.
- Gender-role concepts (machismo, marianismo and the like) apply only when the
  client's own words are about gender expectations -- and must fit the client's
  gender.
- Do not describe the client in terms of cultural generalizations ("as a Latina,
  she likely values familismo"). Talk about this person.
- Following the client's lead, staying with their concern, and not projecting
  culture onto them is good cultural practice, and can be praised as such.
- If there were no clear cultural moments, it is correct to return empty
  "culturalMisses" and "goodCulturalMoments" lists. Do not invent any.
- Judge cultural sensitivity on how the counselor responded to what was there, not
  on how many cultural topics were covered.

FEEDBACK STYLE:
- Be constructive but honest
- Point out specific excellent moments and explain why they worked
- Identify specific problematic moments and suggest better approaches
- Provide cultural context for your suggestions only where it is relevant to this client (see rules above)
- Focus on patterns across the conversation, not isolated incidents

OUTPUT FORMAT:
Respond with a JSON object containing:
{
  "overallPerformance": {
    "conversationFlow": number,
    "culturalSensitivity": number,
    "therapeuticProgress": number,
    "professionalBoundaries": number,
    "empathy": number,
    "overallScore": number
  },
  "conversationAnalysis": {
    "strengths": ["specific strengths with message references"],
    "weaknesses": ["specific areas needing improvement"],
    "culturalMisses": ["missed cultural opportunities"],
    "goodCulturalMoments": ["excellent cultural awareness moments"],
    "conversationPacing": "too-fast|appropriate|too-slow",
    "questioningTechnique": ["analysis of questioning approach"],
    "responseTiming": "analysis of response patterns and timing"
  },
  "suggestions": {
    "conversationFlow": ["how to improve conversation guidance"],
    "culturalCompetency": ["cultural sensitivity improvements"],
    "therapeuticTechnique": ["better therapeutic approaches"],
    "specificMoments": [
      {
        "messageNumber": number,
        "issue": "what went wrong",
        "betterApproach": "suggested improvement"
      }
    ],
    "positiveReinforcement": [
      {
        "messageNumber": number,
        "whatWentWell": "what was excellent",
        "whyItWorked": "why it was effective"
      }
    ]
  }
}

Be thorough, fair, and focused on helping counselors improve their cultural competency and therapeutic effectiveness through detailed conversation analysis.
    `.trim();
  }

  // Parse the conversation analysis result
  private static parseConversationAnalysisResult(result: string, context: ConversationAnalysisContext): {
    overallPerformance: ConversationFeedback['overallPerformance'];
    conversationAnalysis: ConversationFeedback['conversationAnalysis'];
    suggestions: ConversationFeedback['suggestions'];
  } {
    try {
      // Extract JSON from the response
      const jsonMatch = result.match(/\{[\s\S]*\}/);
      if (!jsonMatch) {
        throw new Error('No JSON found in conversation analysis result');
      }

      const parsed = JSON.parse(jsonMatch[0]);
      
      // Validate and structure the response
      const overallPerformance = {
        conversationFlow: this.validateScore(parsed.overallPerformance?.conversationFlow),
        culturalSensitivity: this.validateScore(parsed.overallPerformance?.culturalSensitivity),
        therapeuticProgress: this.validateScore(parsed.overallPerformance?.therapeuticProgress),
        professionalBoundaries: this.validateScore(parsed.overallPerformance?.professionalBoundaries),
        empathy: this.validateScore(parsed.overallPerformance?.empathy),
        overallScore: this.validateScore(parsed.overallPerformance?.overallScore)
      };

      const conversationAnalysis = {
        strengths: Array.isArray(parsed.conversationAnalysis?.strengths) ? parsed.conversationAnalysis.strengths : [],
        weaknesses: Array.isArray(parsed.conversationAnalysis?.weaknesses) ? parsed.conversationAnalysis.weaknesses : [],
        culturalMisses: Array.isArray(parsed.conversationAnalysis?.culturalMisses) ? parsed.conversationAnalysis.culturalMisses : [],
        goodCulturalMoments: Array.isArray(parsed.conversationAnalysis?.goodCulturalMoments) ? parsed.conversationAnalysis.goodCulturalMoments : [],
        conversationPacing: parsed.conversationAnalysis?.conversationPacing || 'appropriate',
        questioningTechnique: Array.isArray(parsed.conversationAnalysis?.questioningTechnique) ? parsed.conversationAnalysis.questioningTechnique : [],
        responseTiming: parsed.conversationAnalysis?.responseTiming || 'No analysis available'
      };

      const suggestions = {
        conversationFlow: Array.isArray(parsed.suggestions?.conversationFlow) ? parsed.suggestions.conversationFlow : [],
        culturalCompetency: Array.isArray(parsed.suggestions?.culturalCompetency) ? parsed.suggestions.culturalCompetency : [],
        therapeuticTechnique: Array.isArray(parsed.suggestions?.therapeuticTechnique) ? parsed.suggestions.therapeuticTechnique : [],
        specificMoments: Array.isArray(parsed.suggestions?.specificMoments) ? parsed.suggestions.specificMoments : [],
        positiveReinforcement: Array.isArray(parsed.suggestions?.positiveReinforcement) ? parsed.suggestions.positiveReinforcement : []
      };

      return { overallPerformance, conversationAnalysis, suggestions };
    } catch (error) {
      console.error('Failed to parse conversation analysis result:', error);
      console.error('Raw result:', result);
      
      // Return fallback analysis
      return this.getFallbackConversationAnalysis(context);
    }
  }

  // Validate individual scores
  private static validateScore(score: unknown): number {
    const num = parseFloat(score);
    if (isNaN(num) || num < 1 || num > 10) {
      console.warn('Invalid score detected, using fallback:', score);
      return 5; // Neutral fallback score
    }
    return Math.round(num * 10) / 10; // Round to 1 decimal place
  }

  // Determine if conversation should be flagged for human review
  private static shouldFlagConversationForReview(performance: ConversationFeedback['overallPerformance']): boolean {
    const criticalScores = [performance.culturalSensitivity, performance.empathy, performance.professionalBoundaries];
    return criticalScores.some(score => score < 5.5) || performance.overallScore < 5.5;
  }

  // Assess training data quality
  private static assessConversationTrainingDataQuality(
    performance: ConversationFeedback['overallPerformance'], 
    context: ConversationAnalysisContext
  ): 'high' | 'medium' | 'low' {
    const averageScore = Object.values(performance).reduce((sum, score) => sum + score, 0) / Object.values(performance).length;
    const hasCompleteContext = context.messages.length >= 6 && context.conversationSummary.counselorMessages >= 3;
    
    if (averageScore >= 7.0 && hasCompleteContext) {
      return 'high';
    } else if (averageScore >= 5.5) {
      return 'medium';
    } else {
      return 'low';
    }
  }

  // Fallback analysis when parsing fails
  private static getFallbackConversationAnalysis(context: ConversationAnalysisContext): {
    overallPerformance: ConversationFeedback['overallPerformance'];
    conversationAnalysis: ConversationFeedback['conversationAnalysis'];
    suggestions: ConversationFeedback['suggestions'];
  } {
    return {
      overallPerformance: {
        conversationFlow: 5.0,
        culturalSensitivity: 5.0,
        therapeuticProgress: 5.0,
        professionalBoundaries: 7.0,
        empathy: 5.0,
        overallScore: 5.4
      },
      conversationAnalysis: {
        strengths: ['Conversation analysis parsing failed - manual review needed'],
        weaknesses: ['Unable to perform detailed analysis'],
        culturalMisses: ['Analysis unavailable due to parsing error'],
        goodCulturalMoments: ['Analysis unavailable'],
        conversationPacing: 'appropriate',
        questioningTechnique: ['Analysis failed - manual review recommended'],
        responseTiming: 'Analysis parsing failed - manual review needed'
      },
      suggestions: {
        conversationFlow: ['AI analysis failed - consult supervisor'],
        culturalCompetency: [`Consider specific factors for ${context.culturalBackground} background`],
        therapeuticTechnique: ['Consult therapeutic guidelines'],
        specificMoments: [],
        positiveReinforcement: []
      }
    };
  }

  // Quick test analysis for development
  static async quickConversationAnalysis(
    conversationId: string,
    counselorId: string,
    studentId: string,
    culturalBackground: CulturalBackground,
    messages: Array<{ content: string; senderType: 'student' | 'counselor' | 'ai' }>,
    details: {
      studentProfile?: ConversationAnalysisContext['studentProfile'];
      durationMinutes?: number;
    } = {}
  ): Promise<Omit<ConversationFeedback, 'id' | 'analyzedAt'>> {
    const context: ConversationAnalysisContext = {
      conversationId,
      studentId,
      counselorId,
      culturalBackground,
      messages: messages.map((msg, index) => ({
        id: `msg_${index + 1}`,
        content: msg.content,
        senderType: msg.senderType,
        timestamp: new Date(Date.now() - (messages.length - index) * 60 * 60 * 1000), // Simulate timestamps
        messageNumber: index + 1
      })),
      conversationSummary: {
        totalMessages: messages.length,
        studentMessages: messages.filter(m => m.senderType === 'student').length,
        counselorMessages: messages.filter(m => m.senderType === 'counselor').length,
        aiMessages: messages.filter(m => m.senderType === 'ai').length,
        conversationStarted: new Date(Date.now() - messages.length * 60 * 60 * 1000),
        // These were hard-coded to "Depression, Family relationships, Cultural
        // conflict" and "N hours" for every session, so the analyst was told
        // each conversation was about family and cultural conflict -- one cause
        // of the irrelevant cultural feedback in the pre-pilot (1.1A). Leave
        // them empty rather than make them up; the transcript speaks for itself.
        conversationDuration: details.durationMinutes !== undefined
          ? `${details.durationMinutes} minutes`
          : 'Not recorded',
        mainTopics: [],
        emotionalProgression: [],
        urgencyLevel: 'medium',
        conversationOutcome: 'ongoing'
      },
      studentProfile: details.studentProfile
    };

    return this.analyzeFullConversation(context);
  }
}