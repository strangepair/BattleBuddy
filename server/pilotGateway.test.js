import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { pilotRequest } from './pilotGateway.js';

const host = 'pilot.example.test';
const user = { id: 'aa-bb', email: 'owner@example.test', email_confirmed_at: '2026-01-01' };
function call(url, body, person = user, headers = {}) {
  const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []);
  Object.assign(req, { url, method: body ? 'POST' : 'GET',
    headers: { host, 'content-type':'application/json', authorization:'Bearer session', ...headers } });
  const auth = { getUser: async token => ({ data: { user: token === 'session' ? person : null } }) };
  return pilotRequest(req, { host, auth, email:user.email, clientToken:'internal' });
}
test('only status is available before pilot sign-in', async () => {
  assert.deepEqual(await call('/health',null,null), {health:true});
  await assert.rejects(call('/logs',null,null), {status:401});
  await assert.rejects(call('/logs',null,{...user,email_confirmed_at:null}), {status:403});
  await assert.rejects(call('/logs',null,{...user,email:'other@example.test'}), {status:403});
  await assert.rejects(call('/admin/console'), {status:404});
  await assert.rejects(call('/livekit/agent-config',{}), {status:404});
});
test('sends only the verified identity and strips client-supplied privileged headers', async () => {
  await assert.rejects(call('/events?userId=aa-bb&userId=other'), {status:403});
  await assert.rejects(call('/context/profile/aa-cc'), {status:403});
  await assert.rejects(call('/session/turn',{userId:'other'}), {status:403});
  const route = await call('/livekit/token',{room:'old'},user,{'x-bb-admin-secret':'ignored'});
  assert.equal(route.headers['x-bb-admin-secret'],undefined);
  assert.equal(route.headers.authorization,'Bearer session');
  assert.equal(JSON.parse(route.payload).identity,user.id);
  assert.match(JSON.parse(route.payload).room,/^bb-pilot-/);
  assert.equal((await call('/context/seed',{})).headers.authorization,'Bearer internal');
  assert.equal((await call('/logs')).path,'/logs?userId=aa-bb');
});
