export type DeepSeekDecision = {
  address: string;
  action: 'skip' | 'watch' | 'enter';
  score: number;
  reason: string;
  maxSpendEth?: number;
  tpPct?: number;
  slPct?: number;
};

type ChatCompletionResponse = {
  choices?: {
    message?: {
      content?: string;
    };
  }[];
};

type DeepSeekPayload = {
  candidates?: unknown[];
  [key: string]: unknown;
};

function env(key: string): string {
  return process.env[key]?.trim() ?? '';
}

function deepSeekBaseUrl(): string {
  return env('DEEPSEEK_BASE_URL') || 'https://api.deepseek.com';
}

export function deepSeekConfigured(): boolean {
  return Boolean(env('DEEPSEEK_API_KEY'));
}

function normalizeDecision(raw: unknown): DeepSeekDecision | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const address = typeof r.address === 'string' ? r.address : '';
  if (!/^0x[a-fA-F0-9]{40}$/.test(address)) return null;

  const actionRaw = typeof r.action === 'string' ? r.action.toLowerCase() : '';
  const action =
    actionRaw === 'enter' || actionRaw === 'watch' || actionRaw === 'skip'
      ? actionRaw
      : 'skip';
  const scoreRaw = Number(r.score);
  const score = Number.isFinite(scoreRaw)
    ? Math.min(100, Math.max(0, Math.round(scoreRaw)))
    : 0;
  const reason =
    typeof r.reason === 'string' && r.reason.trim()
      ? r.reason.trim().slice(0, 220)
      : 'No reason provided';

  const maxSpendEth = Number(r.maxSpendEth);
  const tpPct = Number(r.tpPct);
  const slPct = Number(r.slPct);

  return {
    address,
    action,
    score,
    reason,
    ...(Number.isFinite(maxSpendEth) && maxSpendEth > 0 ? { maxSpendEth } : {}),
    ...(Number.isFinite(tpPct) && tpPct > 0 ? { tpPct } : {}),
    ...(Number.isFinite(slPct) && slPct > 0 ? { slPct } : {}),
  };
}

function parseDecisions(content: string): DeepSeekDecision[] {
  const parsed = JSON.parse(content) as unknown;
  const rows =
    parsed && typeof parsed === 'object' && Array.isArray((parsed as { decisions?: unknown[] }).decisions)
      ? (parsed as { decisions: unknown[] }).decisions
      : [];
  return rows.map(normalizeDecision).filter((x): x is DeepSeekDecision => Boolean(x));
}

async function requestDecisions(payload: unknown, maxTokens: number): Promise<DeepSeekDecision[]> {
  const apiKey = env('DEEPSEEK_API_KEY');
  if (!apiKey) return [];

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 25_000);
  try {
    const res = await fetch(`${deepSeekBaseUrl().replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: env('DEEPSEEK_MODEL') || 'deepseek-v4-flash',
        response_format: { type: 'json_object' },
        max_tokens: maxTokens,
        messages: [
          {
            role: 'system',
            content:
              'You are a conservative crypto LP risk analyst. Output strict json only. ' +
              'Never assume execution is allowed. Prefer skip unless metrics are strong.',
          },
          {
            role: 'user',
            content:
              'Return json exactly as {"decisions":[{"address":"0x...","action":"skip|watch|enter","score":0-100,"reason":"short","maxSpendEth":0.003,"tpPct":8,"slPct":10}]}. ' +
              'Analyze these screener candidates for small-wallet Uniswap LP dry-run only:\n' +
              JSON.stringify(payload),
          },
        ],
      }),
    });

    if (!res.ok) {
      const body = await res.text();
      throw new Error(`DeepSeek HTTP ${res.status}: ${body.slice(0, 240)}`);
    }
    const json = (await res.json()) as ChatCompletionResponse;
    const content = json.choices?.[0]?.message?.content?.trim();
    if (!content) throw new Error('DeepSeek returned empty content');
    return parseDecisions(content);
  } finally {
    clearTimeout(timeout);
  }
}

function candidatePayloads(payload: unknown): unknown[] {
  if (!payload || typeof payload !== 'object') return [];
  const p = payload as DeepSeekPayload;
  if (!Array.isArray(p.candidates) || p.candidates.length < 2) return [];
  return p.candidates.map((candidate) => ({
    ...p,
    candidates: [candidate],
  }));
}

export async function analyzeWithDeepSeek(payload: unknown): Promise<DeepSeekDecision[]> {
  try {
    const decisions = await requestDecisions(payload, 1800);
    if (decisions.length) return decisions;
  } catch (firstError) {
    const singles = candidatePayloads(payload);
    if (!singles.length) throw firstError;
    const out: DeepSeekDecision[] = [];
    for (const single of singles) {
      try {
        out.push(...(await requestDecisions(single, 700)));
      } catch {
        // Ignore per-candidate AI failures; local guards remain authoritative.
      }
    }
    if (out.length) return out;
    throw firstError;
  }
  const out: DeepSeekDecision[] = [];
  for (const single of candidatePayloads(payload)) {
    try {
      out.push(...(await requestDecisions(single, 700)));
    } catch {
      // Ignore per-candidate AI failures; local guards remain authoritative.
    }
  }
  return out;
}
