import test from 'node:test';
import assert from 'node:assert/strict';
import { createAdministratorEntry } from '../carrier/administrator-entry.mjs';

test('member root redirects to the service entry without relaying credentials; owner and untrusted roots pass through', async () => {
  const auth = { trust(headers) { if (headers.host !== '192.168.1.7:59080') throw Object.assign(new Error('denied'), { code: 'HOST_DENIED' }); } };
  const middleware = createAdministratorEntry(auth);
  const request = async (headers, method = 'GET', url = '/') => {
    const result = { passed: false };
    const res = { writeHead(status, values) { result.status = status; result.headers = values; }, end(body) { result.body = body; } };
    await middleware({ headers, method, url }, res, () => { result.passed = true; });
    return result;
  };
  const guest = await request({ host: '192.168.1.7:59080', origin: 'https://external.example', 'sec-fetch-site': 'cross-site' }, 'GET', '/?token=not-a-credential-exchange');
  assert.equal(guest.status, 302); assert.equal(guest.headers.location, '/lan/');
  assert.equal(guest.body, undefined); assert.equal(guest.headers['set-cookie'], undefined);
  assert.equal((await request({ host: '192.168.1.7:59080' }, 'POST')).status, 405);
  const head = await request({ host: '192.168.1.7:59080' }, 'HEAD'); assert.equal(head.status, 302); assert.equal(head.body, undefined);
  assert.equal((await request({ host: '192.168.1.7:59080' }, 'GET', '/lan/')).passed, true);
  assert.equal((await request({ host: 'untrusted.example:59080' })).passed, true);
  assert.equal((await request({ host: '127.0.0.1:59080' })).passed, true);
});
