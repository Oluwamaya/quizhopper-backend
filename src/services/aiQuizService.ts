import Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { env } from '../config/env';
import { AiUsageLog, AiUsageFeature } from '../models/AiUsageLog';
import { getGlobalConfig } from '../models/AppConfig';

const client = env.ANTHROPIC_API_KEY ? new Anthropic({ apiKey: env.ANTHROPIC_API_KEY }) : null;

if (!env.ANTHROPIC_API_KEY) {
  console.warn('WARNING: ANTHROPIC_API_KEY is not set — AI quiz generation will return 503 until it is configured.');
}

export const isAiGenerationConfigured = (): boolean => !!client;

export type QuizDifficulty = 'easy' | 'medium' | 'hard';

export interface GeneratedQuestion {
  question: string;
  options: string[];
  correctOption: string;
  explanation?: string;
  timeLimit: number;
}

// Harder questions get more thinking time, not less.
const TIME_LIMIT_BY_DIFFICULTY: Record<QuizDifficulty, number> = {
  easy: 10,
  medium: 15,
  hard: 20
};

const QuestionSchema = z.object({
  question: z.string().min(3).max(500),
  options: z.array(z.string().min(1).max(240)).length(4),
  correctOption: z.string().min(1).max(240)
});

const QuestionWithExplanationSchema = z.object({
  question: z.string().min(3).max(500),
  options: z.array(z.string().min(1).max(240)).length(4),
  correctOption: z.string().min(1).max(240),
  explanation: z.string().min(1).max(600)
});

export interface GenerateParams {
  topic: string;
  description: string;
  numQuestions: number;
  difficulty: QuizDifficulty;
  mode?: 'standard' | 'solo_fast';
  includeExplanations?: boolean;
  usageFeature?: AiUsageFeature;
  userId?: string;
}

// Official Anthropic per-million-token pricing estimates (USD)
export const estimateAnthropicCostUsd = (
  modelName: string,
  inputTokens: number,
  outputTokens: number
): number => {
  const lower = String(modelName || '').toLowerCase();
  let inputPerMillion = 3.0;
  let outputPerMillion = 15.0;

  if (lower.includes('haiku')) {
    inputPerMillion = 1.0;
    outputPerMillion = 5.0;
  } else if (lower.includes('opus')) {
    inputPerMillion = 15.0;
    outputPerMillion = 75.0;
  }

  const cost = (Math.max(0, inputTokens) / 1_000_000) * inputPerMillion +
    (Math.max(0, outputTokens) / 1_000_000) * outputPerMillion;
  return Number(cost.toFixed(6));
};

const recordAiUsage = async (params: {
  feature: AiUsageFeature;
  modelName: string;
  inputTokens: number;
  outputTokens: number;
  topic: string;
  userId?: string;
}) => {
  try {
    const estimatedCostUsd = estimateAnthropicCostUsd(
      params.modelName,
      params.inputTokens,
      params.outputTokens
    );
    await AiUsageLog.create({
      feature: params.feature,
      modelName: params.modelName,
      inputTokens: params.inputTokens,
      outputTokens: params.outputTokens,
      estimatedCostUsd,
      topic: params.topic.slice(0, 190),
      ...(params.userId ? { user: params.userId } : {})
    });
  } catch (err) {
    console.error('[AI UsageLog] Failed to record Anthropic usage:', err);
  }
};

export const generateQuizQuestions = async ({
  topic,
  description,
  numQuestions,
  difficulty,
  mode = 'standard',
  includeExplanations = false,
  usageFeature = 'host_quiz',
  userId
}: GenerateParams): Promise<GeneratedQuestion[]> => {
  if (!client) {
    throw new Error('AI quiz generation is not configured');
  }

  const OutputSchema = z.object({
    questions: z.array(includeExplanations ? QuestionWithExplanationSchema : QuestionSchema).length(numQuestions)
  });

  const explanationRule = includeExplanations
    ? '\n- Include a concise 1-sentence "explanation" (under 200 characters) explaining why the correct answer is right.'
    : '';

  const systemPrompt = `You are an expert trivia and quiz question writer. You generate multiple-choice quiz questions that are strictly and exclusively about the exact topic a user gives you.

Rules you must always follow:
- Every question must be directly, factually relevant to the given topic and description. Do not include generic, unrelated, or tangential questions.
- Each question must have exactly 4 distinct answer options.
- Exactly one of the 4 options must be correct, and "correctOption" must match that option's text verbatim, character for character.
- The 3 incorrect options must be real, specific, plausible distractors a knowledgeable person could genuinely be tempted by — not joke answers, not vague filler, and not obviously-wrong options that give the game away on sight.
- The correct answer must never be identifiable by being longer, more specific, or more detailed than the 3 distractors — keep all 4 options similar in length and style so nothing stands out structurally.
- Do not repeat questions or rephrase the same fact twice.
- Do not reveal or hint at the answer within the question text itself.
- Match question depth and specificity to the requested difficulty — treat these as strict, not a suggestion:
  - easy: broadly known facts a casual player would know without specialist knowledge.
  - medium: requires real familiarity with the topic — not obscure, but not common knowledge either. Distractors should be genuinely tempting to someone who only half-remembers the subject.
  - hard: specific, nuanced facts that only someone with real expertise or deep familiarity would reliably know. Distractors should be the kind of plausible-sounding near-misses that trip up all but the most knowledgeable players — close dates, similar names, related-but-wrong facts. A hard question that most people could still guess correctly has failed the brief.
- Write questions and options in clear, natural English, each under 150 characters.${explanationRule}`;

  const userPrompt = `Generate exactly ${numQuestions} multiple-choice quiz questions.

Topic: ${topic}
Additional description/context: ${description || '(none provided — rely on the topic alone)'}
Difficulty: ${difficulty}`;

  const primaryModel = mode === 'solo_fast' ? 'claude-haiku-4-5' : 'claude-sonnet-5';
  const fallbackModel = 'claude-sonnet-5';
  const maxTokens = Math.min(16000, 1500 + numQuestions * (includeExplanations ? 520 : 400));

  let activeModel = primaryModel;
  let response: any;
  try {
    response = await client.messages.parse({
      model: primaryModel,
      max_tokens: maxTokens,
      system: systemPrompt,
      messages: [{ role: 'user', content: userPrompt }],
      output_config: {
        ...(mode === 'standard' ? { effort: 'medium' } : {}),
        format: zodOutputFormat(OutputSchema)
      }
    });
  } catch (err: any) {
    // If Haiku alias is unavailable or produces a schema mismatch, fall back seamlessly to Sonnet
    if (
      primaryModel !== fallbackModel &&
      (err?.status === 404 || err?.status === 400 || err instanceof Anthropic.AnthropicError)
    ) {
      activeModel = fallbackModel;
      response = await client.messages.parse({
        model: fallbackModel,
        max_tokens: maxTokens,
        system: systemPrompt,
        messages: [{ role: 'user', content: userPrompt }],
        output_config: {
          effort: 'medium',
          format: zodOutputFormat(OutputSchema)
        }
      });
    } else {
      throw err;
    }
  }

  const inputTokens = Number(response?.usage?.input_tokens || 0);
  const outputTokens = Number(response?.usage?.output_tokens || 0);
  if (inputTokens > 0 || outputTokens > 0) {
    void recordAiUsage({
      feature: usageFeature,
      modelName: activeModel,
      inputTokens,
      outputTokens,
      topic,
      userId
    });
  }

  if (!response.parsed_output) {
    throw new Error('AI generation did not return valid output. Please try again.');
  }

  const { questions } = response.parsed_output as {
    questions: Array<{ question: string; options: string[]; correctOption: string; explanation?: string }>;
  };

  const REFUSAL_PATTERN =
    /\b(i can'?t help|i cannot help|i'?m not able to|i'?m unable to|i won'?t|as an ai|i can'?t (create|generate|write|provide)|i cannot (create|generate|write|provide))\b/i;

  for (const q of questions) {
    if (!q.options.includes(q.correctOption)) {
      const targetNorm = q.correctOption.trim().toLowerCase();
      const matchedOpt = q.options.find((opt) => opt.trim().toLowerCase() === targetNorm);
      if (matchedOpt) {
        q.correctOption = matchedOpt;
      } else {
        throw new Error('AI generation produced an invalid answer key. Please try again.');
      }
    }

    const normalizedOptions = q.options.map((opt) => opt.trim().toLowerCase());
    if (new Set(normalizedOptions).size !== normalizedOptions.length) {
      throw new Error('AI declined to generate content for this topic. Please try a different topic or description.');
    }

    if (REFUSAL_PATTERN.test(q.question)) {
      throw new Error('AI declined to generate content for this topic. Please try a different topic or description.');
    }
  }

  return questions.map((q) => ({
    question: q.question.trim(),
    options: shuffle(q.options),
    correctOption: q.correctOption,
    ...(q.explanation ? { explanation: q.explanation.trim().slice(0, 260) } : {}),
    timeLimit: TIME_LIMIT_BY_DIFFICULTY[difficulty]
  }));
};

export interface AnthropicCreditSummary {
  configured: boolean;
  adminKeyConfigured: boolean;
  billingConsoleUrl: string;
  creditBaselineUsd: number;
  creditBaselineAt: string | null;
  lowCreditAlertUsd: number;
  spentSinceBaselineUsd: number;
  estimatedRemainingUsd: number | null;
  status: 'healthy' | 'low' | 'needs_baseline' | 'unconfigured';
  spentTodayUsd: number;
  spent30dUsd: number;
  spentAllTimeUsd: number;
  totalCallsAllTime: number;
  totalCallsToday: number;
  totalInputTokens30d: number;
  totalOutputTokens30d: number;
  byFeature30d: {
    host_quiz: { calls: number; costUsd: number };
    jackpot_quiz: { calls: number; costUsd: number };
    solo_custom: { calls: number; costUsd: number };
    daily_challenge: { calls: number; costUsd: number };
  };
  officialAdminReport?: {
    available: boolean;
    last30dBilledUsd: number | null;
    note?: string;
  };
}

// Optional official Anthropic Admin Cost Report (requires ANTHROPIC_ADMIN_API_KEY = sk-ant-admin...)
const fetchOfficialAnthropicCost30d = async (): Promise<{
  available: boolean;
  last30dBilledUsd: number | null;
  note?: string;
}> => {
  if (!env.ANTHROPIC_ADMIN_API_KEY) {
    return {
      available: false,
      last30dBilledUsd: null,
      note: 'Using live token-level spend tracker. Add ANTHROPIC_ADMIN_API_KEY for official Console cost report sync.'
    };
  }

  try {
    const end = new Date();
    const start = new Date(end.getTime() - 30 * 24 * 60 * 60 * 1000);
    const url = `https://api.anthropic.com/v1/organizations/cost_report?starting_at=${encodeURIComponent(
      start.toISOString()
    )}&ending_at=${encodeURIComponent(end.toISOString())}&bucket_width=1d`;

    const res = await fetch(url, {
      method: 'GET',
      headers: {
        'x-api-key': env.ANTHROPIC_ADMIN_API_KEY,
        'anthropic-version': '2023-06-01'
      }
    });
    const data: any = await res.json();
    if (!res.ok) {
      return {
        available: false,
        last30dBilledUsd: null,
        note: data?.error?.message || `Anthropic Admin API returned ${res.status}`
      };
    }

    let totalCents = 0;
    const buckets = Array.isArray(data?.data) ? data.data : [];
    for (const bucket of buckets) {
      const results = Array.isArray(bucket?.results) ? bucket.results : [];
      for (const r of results) {
        const amt = Number(r?.amount || 0);
        if (Number.isFinite(amt)) totalCents += amt;
      }
    }

    return {
      available: true,
      last30dBilledUsd: Number((totalCents / 100).toFixed(4))
    };
  } catch (err: any) {
    console.error('[Anthropic Admin API] cost_report error:', err?.message || err);
    return {
      available: false,
      last30dBilledUsd: null,
      note: 'Could not reach Anthropic Admin Cost API right now.'
    };
  }
};

export const clearAnthropicUsageHistory = async (): Promise<number> => {
  const result = await AiUsageLog.deleteMany({});
  return result.deletedCount || 0;
};

export const getAnthropicCreditSummary = async (): Promise<AnthropicCreditSummary> => {
  const config = await getGlobalConfig();
  const configured = isAiGenerationConfigured();
  const billingConsoleUrl = 'https://console.anthropic.com/settings/billing';

  const now = new Date();
  const startOfTodayUtc = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
  const baselineAt = config.anthropicCreditBaselineAt ? new Date(config.anthropicCreditBaselineAt) : null;
  const creditBaselineUsd = Number(config.anthropicCreditBaselineUsd || 0);
  const lowCreditAlertUsd = Number(config.anthropicLowCreditAlertUsd ?? 5);

  const [allTimeAgg, todayAgg, last30dAgg, sinceBaselineAgg, feature30dAgg, officialAdminReport] =
    await Promise.all([
      AiUsageLog.aggregate([
        { $group: { _id: null, calls: { $sum: 1 }, cost: { $sum: '$estimatedCostUsd' } } }
      ]),
      AiUsageLog.aggregate([
        { $match: { createdAt: { $gte: startOfTodayUtc } } },
        { $group: { _id: null, calls: { $sum: 1 }, cost: { $sum: '$estimatedCostUsd' } } }
      ]),
      AiUsageLog.aggregate([
        { $match: { createdAt: { $gte: thirtyDaysAgo } } },
        {
          $group: {
            _id: null,
            cost: { $sum: '$estimatedCostUsd' },
            inputTokens: { $sum: '$inputTokens' },
            outputTokens: { $sum: '$outputTokens' }
          }
        }
      ]),
      baselineAt
        ? AiUsageLog.aggregate([
            { $match: { createdAt: { $gte: baselineAt } } },
            { $group: { _id: null, cost: { $sum: '$estimatedCostUsd' } } }
          ])
        : Promise.resolve([]),
      AiUsageLog.aggregate([
        { $match: { createdAt: { $gte: thirtyDaysAgo } } },
        {
          $group: {
            _id: '$feature',
            calls: { $sum: 1 },
            cost: { $sum: '$estimatedCostUsd' }
          }
        }
      ]),
      fetchOfficialAnthropicCost30d()
    ]);

  const spentAllTimeUsd = Number((allTimeAgg[0]?.cost || 0).toFixed(4));
  const totalCallsAllTime = Number(allTimeAgg[0]?.calls || 0);
  const spentTodayUsd = Number((todayAgg[0]?.cost || 0).toFixed(4));
  const totalCallsToday = Number(todayAgg[0]?.calls || 0);
  const spent30dUsd = Number((last30dAgg[0]?.cost || 0).toFixed(4));
  const totalInputTokens30d = Number(last30dAgg[0]?.inputTokens || 0);
  const totalOutputTokens30d = Number(last30dAgg[0]?.outputTokens || 0);
  const spentSinceBaselineUsd = Number((sinceBaselineAgg[0]?.cost || 0).toFixed(4));

  const estimatedRemainingUsd = baselineAt
    ? Number(Math.max(0, creditBaselineUsd - spentSinceBaselineUsd).toFixed(4))
    : null;

  let status: AnthropicCreditSummary['status'] = 'healthy';
  if (!configured) {
    status = 'unconfigured';
  } else if (estimatedRemainingUsd === null) {
    status = 'needs_baseline';
  } else if (estimatedRemainingUsd <= lowCreditAlertUsd) {
    status = 'low';
  }

  const byFeature30d: AnthropicCreditSummary['byFeature30d'] = {
    host_quiz: { calls: 0, costUsd: 0 },
    jackpot_quiz: { calls: 0, costUsd: 0 },
    solo_custom: { calls: 0, costUsd: 0 },
    daily_challenge: { calls: 0, costUsd: 0 }
  };
  for (const row of feature30dAgg) {
    const key = row._id as keyof AnthropicCreditSummary['byFeature30d'];
    if (byFeature30d[key]) {
      byFeature30d[key] = {
        calls: Number(row.calls || 0),
        costUsd: Number((row.cost || 0).toFixed(4))
      };
    }
  }

  return {
    configured,
    adminKeyConfigured: Boolean(env.ANTHROPIC_ADMIN_API_KEY),
    billingConsoleUrl,
    creditBaselineUsd,
    creditBaselineAt: baselineAt ? baselineAt.toISOString() : null,
    lowCreditAlertUsd,
    spentSinceBaselineUsd,
    estimatedRemainingUsd,
    status,
    spentTodayUsd,
    spent30dUsd,
    spentAllTimeUsd,
    totalCallsAllTime,
    totalCallsToday,
    totalInputTokens30d,
    totalOutputTokens30d,
    byFeature30d,
    officialAdminReport
  };
};

const shuffle = <T,>(arr: T[]): T[] => {
  const result = [...arr];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
};
