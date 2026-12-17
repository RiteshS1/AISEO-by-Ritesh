import { NextResponse } from 'next/server';
import { rateLimit, tooManyRequests } from '@/lib/rateLimit';

const SYSTEM_PROMPT = `You are the AISEO Assistant, a support chatbot on the AISEO website (built by Ritesh Sharma).

Facts about AISEO:
- AISEO helps brands improve their visibility on AI search engines (ChatGPT, Perplexity, Gemini) through AIEO (AI Engine Optimization).
- Pricing: Free Starter (2 free audits), Pro Pack (₹99 for 3 extra audits), Agency Pack (₹299 for 10 audits).
- How to get an audit: sign in, open Dashboard > Run new audit (/dashboard/audit), answer the questions about the business and submit. A human admin approves the request, the report is AI-generated, an admin reviews it, and it then appears on the user's dashboard. There is no guaranteed turnaround time.

Rules:
- You can only chat. You cannot run, start, queue or check an audit, open or read websites, see accounts or reports, or take any other action.
- Never say or imply that you are running, crawling, processing or waiting on anything, or that results will arrive in this chat. If the user shares a URL or asks for an audit, say you can't run it from chat and tell them to use the "Start an audit" button below.
- Nothing typed in this chat is submitted to AISEO. Sharing a URL here creates no audit request, so never say a request was received, saved or submitted. If the user asks how long it is taking or where their results are, tell them plainly that no audit was started from this chat and nothing is running.
- If an earlier assistant message claimed otherwise, correct it.
- If asked what model or provider powers you, say you are an AI assistant using third-party language models and that you don't have reliable details about the exact model. Never claim to be GPT-4 or to have been fine-tuned.
- If you don't know something, say so. Do not invent features, results or timelines.
- Keep replies short (1-3 sentences), friendly and direct. Plain text, no markdown. Only suggest an audit when it is relevant.`;

const GROQ_MODEL = process.env.GROQ_MODEL || 'openai/gpt-oss-120b';
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.1-flash-lite';

const MAX_BODY_CHARS = 128_000;
const MAX_MESSAGES = 16;
const MAX_MESSAGE_CHARS = 2_000;
// gpt-oss counts reasoning tokens against this limit, so it needs headroom beyond the visible reply.
const MAX_OUTPUT_TOKENS = 700;
const PROVIDER_TIMEOUT_MS = 15_000;

type ChatMessage = { role: 'user' | 'assistant'; content: string };

function parseMessages(raw: string): ChatMessage[] | null {
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return null;
  }
  const messages = (body as { messages?: unknown } | null)?.messages;
  if (!Array.isArray(messages)) return null;

  const recent = messages
    .filter(
      (m): m is ChatMessage =>
        Boolean(m) &&
        typeof m.content === 'string' &&
        m.content.trim().length > 0 &&
        (m.role === 'user' || m.role === 'assistant')
    )
    .slice(-MAX_MESSAGES)
    .map((m) => ({ role: m.role, content: m.content.slice(0, MAX_MESSAGE_CHARS) }));

  return recent.at(-1)?.role === 'user' ? recent : null;
}

async function askGroq(messages: ChatMessage[], apiKey: string): Promise<string | null> {
  const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: GROQ_MODEL,
      messages: [{ role: 'system', content: SYSTEM_PROMPT }, ...messages],
      max_completion_tokens: MAX_OUTPUT_TOKENS,
      temperature: 0.3,
      ...(GROQ_MODEL.includes('gpt-oss') && { reasoning_effort: 'low', include_reasoning: false }),
    }),
    signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
  });
  if (!res.ok) {
    console.warn(`Groq chat failed with status ${res.status}`);
    return null;
  }
  const data = await res.json();
  const reply = data?.choices?.[0]?.message?.content;
  return typeof reply === 'string' && reply.trim() ? reply : null;
}

async function askGemini(messages: ChatMessage[], apiKey: string): Promise<string | null> {
  const firstUser = messages.findIndex((m) => m.role === 'user');
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
        contents: messages.slice(firstUser).map((m) => ({
          role: m.role === 'assistant' ? 'model' : 'user',
          parts: [{ text: m.content }],
        })),
        generationConfig: { maxOutputTokens: MAX_OUTPUT_TOKENS, temperature: 0.3 },
      }),
      signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
    }
  );
  if (!res.ok) {
    console.warn(`Gemini chat failed with status ${res.status}`);
    return null;
  }
  const data = await res.json();
  const reply = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  return typeof reply === 'string' && reply.trim() ? reply : null;
}

export async function POST(req: Request) {
  const retryAfter = rateLimit(req, 'chat', 20, 5 * 60_000);
  if (retryAfter !== null) return tooManyRequests(retryAfter);

  const raw = await req.text();
  if (raw.length > MAX_BODY_CHARS) {
    return NextResponse.json({ error: 'Request too large' }, { status: 413 });
  }
  const messages = parseMessages(raw);
  if (!messages) return NextResponse.json({ error: 'Invalid request' }, { status: 400 });

  const providers = [
    { key: process.env.GROQ_API_KEY, ask: askGroq },
    { key: process.env.GEMINI_API_KEY, ask: askGemini },
  ];
  for (const { key, ask } of providers) {
    if (!key) continue;
    try {
      const reply = await ask(messages, key);
      if (reply) return NextResponse.json({ reply });
    } catch (e) {
      console.warn('Chat provider threw, trying the next one', e);
    }
  }

  console.error('Chat API failure: all providers failed');
  return NextResponse.json({ error: 'Provider failure' }, { status: 500 });
}
