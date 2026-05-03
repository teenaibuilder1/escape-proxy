// Per-IP bucket lives in module scope: shared across invocations on the same
// warm container, lost on cold start. Good enough to throttle a classroom;
// not a security boundary.
const buckets = new Map();
const WINDOW_MS = 60_000;
const MAX_REQS = 20;

function clientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (fwd) return fwd.split(',')[0].trim();
  return req.socket?.remoteAddress || 'unknown';
}

function allow(ip) {
  const now = Date.now();
  const b = buckets.get(ip);
  if (!b || now > b.reset) {
    buckets.set(ip, { count: 1, reset: now + WINDOW_MS });
    return { ok: true, remaining: MAX_REQS - 1, retryAfter: 0 };
  }
  if (b.count >= MAX_REQS) {
    return { ok: false, remaining: 0, retryAfter: Math.ceil((b.reset - now) / 1000) };
  }
  b.count++;
  return { ok: true, remaining: MAX_REQS - b.count, retryAfter: 0 };
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') { res.status(200).end(); return; }

  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Method not allowed' });
    return;
  }

  const ip = clientIp(req);
  const gate = allow(ip);
  res.setHeader('X-RateLimit-Limit', String(MAX_REQS));
  res.setHeader('X-RateLimit-Remaining', String(gate.remaining));
  if (!gate.ok) {
    res.setHeader('Retry-After', String(gate.retryAfter));
    res.status(429).json({ error: 'Rate limit exceeded. Try again in a minute.' });
    return;
  }

  const { prompt } = req.body || {};
  if (typeof prompt !== 'string' || !prompt.trim()) {
    res.status(400).json({ error: 'Missing or empty "prompt" string in request body.' });
    return;
  }

  const response = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': process.env.ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01'
    },
    body: JSON.stringify({
      model: 'claude-haiku-4-5-20251001',
      max_tokens: 500,
      messages: [{ role: 'user', content: prompt }]
    })
  });
  const data = await response.json();
  if (!response.ok) {
    res.status(response.status).json({ error: data?.error?.message || 'Upstream error' });
    return;
  }
  res.status(200).json({ text: data.content[0].text });
}
