import { createServer, request } from 'node:http';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';

// Only this loopback listener is published through the tunnel. The original
// listener remains on Railway's private network for the voice worker.
const queryOwner = new Set(['/events', '/logs', '/dashboard/today', '/stats/all', '/subscribe', '/dev/requests']);
const reads = new Set(['/companion/module', '/api/sessions', '/content/feed',
  '/api/pipeline/work-items', '/api/pipeline/releases', '/api/pipeline/digest']);
const writes = new Set(['/session/turn', '/session/report', '/livekit/token',
  '/companion/feedback', '/events', '/events/update', '/logs/activity',
  '/context/seed', '/context/analyze', '/context/session-outcome',
  '/push/register', '/nudge/send', '/sync/messages', '/sync/events', '/events/voice-failure',
  '/dev/capture', '/dev/directive']);
const appOnly = new Set(['/context/seed', '/context/analyze', '/context/session-outcome']);
const MAX_BYTES = 1024 * 1024;
const fail = (status) => { throw Object.assign(new Error('Pilot request rejected'), { status }); };

export async function pilotRequest(req, { host, email, auth, clientToken }) {
  if (!host || !email || !auth || req.headers.host?.toLowerCase() !== host) fail(403);
  const raw = req.url;
  if (!/^\/[a-zA-Z0-9/_-]*(?:\?[^#]*)?$/.test(raw) || raw.startsWith('//')) fail(404);
  const path = raw.split('?')[0];
  const get = req.method === 'GET';
  if (get && (raw === '/health' || raw === '/')) return { health: true };
  const profile = /^\/context\/profile\/([a-f0-9-]+)(\/voice)?$/.exec(path);
  const risk = /^\/risk-windows\/([a-f0-9-]+)$/.exec(path);
  const devRead = /^\/dev\/requests\/[a-f0-9-]+$/.test(path);
  const allowed = get
    ? reads.has(path) || queryOwner.has(path) || devRead || risk || (profile && !profile[2])
    : req.method === 'POST' && (writes.has(path) || profile?.[2]);
  if (!allowed || ((!get || profile || risk) && raw !== path)) fail(404);
  const bearer = req.headers.authorization;
  if (!/^Bearer [^\s,]+$/.test(bearer || '')) fail(401);
  const { data, error } = await auth.getUser(bearer.slice(7));
  const u = data?.user;
  if (error || !u?.id) fail(401);
  if (u.is_anonymous || !u.email_confirmed_at || u.email?.toLowerCase() !== email) fail(403);
  if ((risk || profile) && (risk || profile)[1] !== u.id) fail(403);
  const url = new URL(raw, 'http://localhost');
  if (url.searchParams.getAll('userId').some(id => id !== u.id)) fail(403);
  if (queryOwner.has(path)) url.searchParams.set('userId', u.id);
  let payload;
  if (!get) {
    if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) fail(415);
    let size = 0;
    const chunks = [];
    for await (const chunk of req) {
      if ((size += chunk.length) > MAX_BYTES) fail(413);
      chunks.push(chunk);
    }
    let body;
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { fail(400); }
    if (!body || Array.isArray(body) || typeof body !== 'object') fail(400);
    for (const k of ['userId', 'user_id', 'identity', 'owner_id']) {
      if (body[k] != null && body[k] !== u.id) fail(403);
    }
    body.userId = u.id;
    if (path === '/livekit/token') {
      body.identity = u.id;
      body.room = 'bb-pilot-' + randomUUID();
    }
    payload = Buffer.from(JSON.stringify(body));
  }
  const internal = appOnly.has(path) || path.startsWith('/dev/') || path.startsWith('/api/pipeline/');
  if (internal && !clientToken) fail(503);
  // Rebuild headers. No admin credentials, proxy headers or cookies are forwarded.
  const headers = { authorization: internal ? 'Bearer ' + clientToken : bearer };
  if (payload) Object.assign(headers, { 'content-type': 'application/json', 'content-length': payload.length });
  return { method: req.method, path: path + url.search, headers, payload };
}

export function pilotListener(config) {
  return createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store, no-transform');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Robots-Tag', 'noindex');
    const end = status => {
      if (res.headersSent) return res.destroy();
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(status === 200 ? '{"ok":true}' : '{"ok":false}');
    };
    try {
      const route = await pilotRequest(req, config);
      if (route.health) return end(200);
      if (res.destroyed) return;
      const origin = request({ hostname: '127.0.0.1', port: config.port, method: route.method,
        path: route.path, headers: route.headers }, response => {
        res.writeHead(response.statusCode, {
          'Content-Type': response.headers['content-type'] || 'application/json',
        });
        response.on('error', () => res.destroy());
        response.pipe(res);
      });
      origin.on('error', () => end(502));
      res.on('close', () => origin.destroy());
      origin.end(route.payload);
    } catch (error) {
      end([400,401,403,404,413,415,503].includes(error.status) ? error.status : 503);
    }
  });
}

export function startPilotGateway(supabase, port) {
  const host = process.env.BB_PILOT_HOST?.toLowerCase();
  if (!host) return;
  const email = process.env.BB_PILOT_EMAIL?.trim().toLowerCase();
  if (!email || !supabase || !process.env.BB_CLIENT_TOKEN) throw new Error('Incomplete pilot configuration');
  const gate = pilotListener({ host, email, auth: supabase.auth, clientToken: process.env.BB_CLIENT_TOKEN, port });
  gate.listen(3334, '127.0.0.1', () => {
    console.log('[Pilot] Private mobile gateway ready on loopback port 3334');
    const token = process.env.BB_TUNNEL_TOKEN;
    if (!token) return console.log('[Pilot] Waiting for Cloudflare tunnel configuration');
    let delay = 5000;
    function connect() {
      const child = spawn('/usr/local/bin/cloudflared', ['tunnel','--no-autoupdate','run'], {
        env: { TUNNEL_TOKEN: token, HOME: '/tmp' }, stdio: ['ignore', 'ignore', 'pipe'],
      });
      child.stderr.on('data', data => {
        if (data.toString().includes('Registered tunnel connection')) {
          delay = 5000;
          console.log('[Pilot] Cloudflare tunnel registered');
        }
      });
      child.on('error', () => console.error('[Pilot] Tunnel process unavailable'));
      child.on('close', () => {
        console.warn('[Pilot] Tunnel disconnected, retry scheduled');
        setTimeout(connect, delay).unref();
        delay = Math.min(60000, delay * 2);
      });
    }
    connect();
  });
}
