// Writes a 2-sentence event description with OpenRouter.
// Admins only: the caller's session must belong to an account in the admins table.
// The OpenRouter key is read from the OPENROUTER_API_KEY secret and never sent to the browser.

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

// Free models, tried in order. Free models are often rate-limited (429), so a fallback helps.
const MODELS = [
  'google/gemma-4-26b-a4b-it:free',
  'nvidia/nemotron-3.5-lightning:free',
  'z-ai/glm-5.3:free',
];

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, 'Content-Type': 'application/json' },
  });
}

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
    const title = typeof body.title === 'string' ? body.title.trim().slice(0, 200) : '';
    const location = typeof body.location === 'string' ? body.location.trim().slice(0, 200) : '';
    if (!title) return json({ error: 'A title is required' }, 400);

    const key = Deno.env.get('OPENROUTER_API_KEY');
    if (!key) return json({ error: 'AI is not configured yet (missing OPENROUTER_API_KEY secret)' }, 500);

    let description = '';
    let lastStatus = 0;
    for (const model of MODELS) {
      const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${key}`,
          'Content-Type': 'application/json',
          'X-Title': 'EventHub',
        },
        body: JSON.stringify({
          model,
          max_tokens: 150,
          messages: [
            {
              role: 'system',
              content: 'You write short, friendly event descriptions for a ticketing website. Reply with exactly two sentences and nothing else.',
            },
            { role: 'user', content: `Event: ${title}\nLocation: ${location || 'not specified'}` },
          ],
        }),
      });
      if (!res.ok) {
        lastStatus = res.status;
        continue; // try the next model
      }
      const data = await res.json();
      description = String(data?.choices?.[0]?.message?.content ?? '').trim();
      if (description) break;
    }

    if (!description) {
      const reason = lastStatus ? `status ${lastStatus}` : 'an empty reply';
      return json({ error: `The AI service is busy or unavailable (${reason}). Try again in a minute.` }, 502);
    }

    return json({ description });
  } catch (err) {
    return json({ error: `Unexpected error: ${(err as Error).message}` }, 500);
  }
});
