import { activeModule } from './companionModules.js';
import { IN_FLIGHT_STATUSES } from './pipelineSummary.js';

const stages = new Set(['new', 'exploring', 'planned', 'parked']);
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const buildFields = 'id,title,status,pr_number,updated_at,target,checks_status,deploy_status';

async function readBody(req) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 16000) throw new SyntaxError('Too large');
  }
  return JSON.parse(raw);
}

export async function handleInnovation(req, res, { CORS, supabase, checkAdminSecret, authorizeProfileAccess }) {
  const reply = (status, data) => {
    res.writeHead(status, { ...CORS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(data));
  };
  const error = (code, message) => reply(code, { error: message });
  const url = new URL(req.url, 'http://localhost');
  if (!supabase) return error(503, 'Storage unavailable');
  try {
    if (url.pathname === '/companion/feedback' && req.method === 'POST') {
      const body = await readBody(req);
      if (typeof body?.userId !== 'string' || !uuid.test(body.userId) || typeof body.note !== 'string' ||
          !body.note.trim() || body.note.length > 1600 ||
          typeof body.clientKey !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(body.clientKey)) {
        return error(400, 'Invalid note');
      }
      const actor = await authorizeProfileAccess(req, body.userId);
      if (!actor.ok || actor.mode !== 'user' || actor.userId !== body.userId) return error(403, 'Sign in again');
      // No transcript, account profile, model instructions or build dispatch.
      const item = { owner_id: actor.userId, client_key: body.clientKey,
        module_id: activeModule.id, note: body.note.trim() };
      const { data, error: failure } = await supabase.from('product_feedback')
        .insert(item).select('id').single();
      if (failure?.code === '23505') {
        const prior = await supabase.from('product_feedback').select('id,note')
          .eq('owner_id', actor.userId).eq('client_key', body.clientKey).single();
        if (prior.data?.note !== item.note) return error(409, 'An earlier version was already sent');
        return reply(200, { id: prior.data.id });
      }
      if (failure || !data?.id) return error(503, 'Feedback inbox unavailable');
      return reply(201, { id: data.id });
    }

    if (!checkAdminSecret(req)) return error(401, 'Unauthorized');
    if (req.method === 'PATCH') {
      const body = await readBody(req);
      if (typeof body?.id !== 'string' || !uuid.test(body.id) || !stages.has(body.state) ||
          (body.requestId !== null && !uuid.test(body.requestId))) return error(400, 'Invalid update');
      const result = await supabase.from('product_feedback')
        .update({ state: body.state, request_id: body.requestId, updated_at: new Date().toISOString() })
        .eq('id', body.id).eq('updated_at', body.updatedAt).select('id').maybeSingle();
      if (result.error || !result.data) return error(409, 'Refresh and check the linked request.');
      return reply(200, result.data);
    }
    if (req.method !== 'GET') return error(405, 'Method unavailable');
    const stage = url.searchParams.get('stage') || 'new';
    const page = Number(url.searchParams.get('page') || 0);
    if (!stages.has(stage) || !Number.isSafeInteger(page) || page < 0 || page > 100000) {
      return error(400, 'Invalid filter');
    }
    const [inbox, active, recent, releases] = await Promise.all([
      supabase.from('product_feedback')
        .select('id,note,module_id,state,created_at,updated_at,request_id,request:dev_build_requests(' + buildFields + ')', { count: 'exact' })
        .eq('state', stage).order('created_at', { ascending: false }).order('id').range(page * 20, page * 20 + 19),
      supabase.from('dev_build_requests').select(buildFields, { count: 'exact' }).eq('archived', false)
        .in('status', IN_FLIGHT_STATUSES).order('updated_at', { ascending: false }).limit(100),
      supabase.from('dev_build_requests').select(buildFields).eq('status', 'deployed')
        .order('updated_at', { ascending: false }).limit(15),
      supabase.from('releases').select('version,status,platform,completed_at,created_at,run_number')
        .order('created_at', { ascending: false }).limit(12),
    ]);
    if ([inbox, active, recent, releases].some(result => result.error)) return error(503, 'Could not load the innovation board.');
    return reply(200, {
      notes: inbox.data, total: inbox.count, active: active.data, activeCount: active.count,
      shipped: recent.data, releases: releases.data,
    });
  } catch (err) {
    return err instanceof SyntaxError ? error(400, 'Invalid request') : error(503, 'Could not reach the inbox.');
  }
}
