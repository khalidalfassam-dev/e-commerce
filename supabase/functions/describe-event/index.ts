// describe-event: writes a 2-sentence event description from a title and a location, using OpenRouter.
// Admins only: the caller's session must belong to an account in the admins table.
// The OpenRouter key is read from the OPENROUTER_API_KEY secret and never sent to the browser.

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

// Free models (names end in ":free"), checked against OpenRouter's model list on 2026-12-17.
// Tried in order: free models are often rate-limited (429), so the next one is used instead.
const MODELS = [
  'google/gemma-4-31b-it:free',
  'google/gemma-4-26b-a4b-it:free',
  'nvidia/nemotron-3.5-lightning:free',
  'z-ai/glm-5.3:free',
];

const INSTRUCTION = 'Write exactly 2 friendly sentences describing this event. Return only the description.';
const MODEL_TIMEOUT_MS = 12000;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, 'Content-Type': 'application/json' },
  });
}

const clean = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return json({ error: 'Use POST' }, 405);

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
    const anonKey = Deno.env.get('SUPABASE_ANON_KEY')!;
    const auth = req.headers.get('Authorization') ?? '';

    // Ask the database whether this signed-in user is an admin.
    const adminRes = await fetch(`${supabaseUrl}/rest/v1/rpc/is_admin`, {
      method: 'POST',
      headers: { apikey: anonKey, Authorization: auth, 'Content-Type': 'application/json' },
      body: '{}',
    });
    if (!adminRes.ok || (await adminRes.json()) !== true) {
      return json({ error: 'Admins only' }, 403);
    }

    const body = await req.json().catch(() => ({}));
    const title = clean(body.title, 200);
    const location = clean(body.location, 200);
    if (!title) return json({ error: 'A title is required' }, 400);

    const key = Deno.env.get('OPENROUTER_API_KEY');
    if (!key) return json({ error: 'AI is not configured yet (missing OPENROUTER_API_KEY secret)' }, 500);

    const userText = location ? `Event title: ${title}\nLocation: ${location}` : `Event title: ${title}`;

    let lastProblem = '';
    for (const model of MODELS) {
      try {
        const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
          method: 'POST',
          signal: AbortSignal.timeout(MODEL_TIMEOUT_MS),
          headers: {
            Authorization: `Bearer ${key}`,
            'Content-Type': 'application/json',
            'X-Title': 'EventHub',
          },
          body: JSON.stringify({
            model,
            max_tokens: 300,
            messages: [
              { role: 'system', content: INSTRUCTION },
              { role: 'user', content: userText },
            ],
          }),
        });
        if (!res.ok) {
          lastProblem = `status ${res.status}`;
          continue; // try the next model
        }
        const data = await res.json();
        const description = String(data?.choices?.[0]?.message?.content ?? '').trim().replace(/^["']|["']$/g, '');
        if (description) return json({ description, model });
        lastProblem = 'an empty reply';
      } catch (err) {
        lastProblem = (err as Error).name === 'TimeoutError' ? 'a timeout' : (err as Error).message;
      }
    }

    return json({ error: `The AI service is busy or unavailable (${lastProblem}). Try again in a minute.` }, 502);
  } catch (err) {
    return json({ error: `Unexpected error: ${(err as Error).message}` }, 500);
  }
});
