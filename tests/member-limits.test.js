import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { LanService, MemoryStore } from '../core/service.js';
import { MemberLimits, installMemberLimitAdmission, installMemberLimitPrompt } from '../carrier/limits.mjs';
import { foldNativePeriods } from '../carrier/usage.mjs';
import { installMemberModelStream } from '../carrier/models.mjs';
import { publicMemberAccessFixture } from '../verification/public-member-access.mjs';

const modules = process.env.DSH_LAN_CONTRACT_MODULES;
const at = Date.parse('2026-10-24T08:00:00Z');
function sample(time, inputTokens = 10, turn = 1) {
  return { type: 'assistant/message', time, data: { turn, step: 1, message: { source: { provider: 'test', model: 'm' } }, ...(inputTokens === null ? {} : { usage: { inputTokens, outputTokens: 2 } }) } };
}
async function fixture(t) {
  const coreStore = new MemoryStore(), cap = {}, store = new MemoryStore();
  const core = new LanService({ store: coreStore, hostCapability: cap }); await core.start(); t.after(() => core.close());
  const password = 'synthetic-quota-only-password';
  const admin = await core.execute({ action: 'bootstrap', username: 'admin', displayName: 'Admin', password }, { ownerBootstrap: true });
  const caller = { token: admin.token, csrf: admin.csrf }, users = {}, events = new Map();
  for (const username of ['alice', 'bob']) users[username] = (await core.execute({ action: 'admin.createUser', username, displayName: username, password }, caller)).user.id;
  let now = at;
  const usage = { ready: true, periods: new Map(), async refresh() { this.periods = new Map(Object.entries(users).map(([, id]) => [id, foldNativePeriods(events.get(id) ?? [], undefined, now)])); } };
  const options = { core, coreStore, hostCapability: cap, store, usage, now: () => now };
  const limits = await new MemberLimits(options).start();
  const update = (id, value) => limits.update({ action: 'admin.updateLimits', userId: id, expectedRevision: limits.policy(id).revision, ...value }, caller);
  const setPricing = value => limits.updatePricing({ action: 'admin.updatePricing', expectedRevision: limits.pricingSnapshot().revision, models: value.models ?? [{ provider: 'test', model: 'm', ...value }] }, caller);
  return { ...options, limits, caller, users, events, update, setPricing, setNow: value => { now = value; }, password };
}

test('limits default to unlimited; only administrators with CSRF can persist USD limits and prices', async t => {
  const f = await fixture(t), id = f.users.alice;
  assert.deepEqual(f.limits.policy(id), { revision: 0, maxConcurrent: null, dailyUsd: null, monthlyUsd: null });
  assert.deepEqual(f.limits.pricingSnapshot(), { revision: 0, models: [] });
  await f.update(id, { maxConcurrent: 2, dailyUsd: 1.5, monthlyUsd: 5.25 });
  await f.setPricing({ input: 2, output: 8, cacheRead: 0.5, cacheWrite: 1.25 });
  const resumed = await new MemberLimits(f).start();
  assert.equal(resumed.policy(id).monthlyUsd, 5.25);
  assert.deepEqual(resumed.pricingSnapshot(), { revision: 1, models: [{ provider: 'test', model: 'm', input: 2, output: 8, cacheRead: 0.5, cacheWrite: 1.25 }] });
  const member = await f.core.execute({ action: 'login', username: 'alice', password: f.password });
  const request = { action: 'admin.updateLimits', userId: id, expectedRevision: 1, maxConcurrent: 1 };
  await assert.rejects(f.limits.update(request, { token: member.token, csrf: member.csrf }), { code: 'FORBIDDEN' });
  await assert.rejects(f.limits.update(request, { token: f.caller.token, csrf: 'invalid' }), { code: 'CSRF_INVALID' });
  await assert.rejects(f.update(id, { dailyUsd: -1 }), { code: 'INVALID_INPUT' });
  await assert.rejects(f.limits.update({ ...request, expectedRevision: 0 }, f.caller), { code: 'LIMITS_CONFLICT' });
  const pricingRequest = { action: 'admin.updatePricing', expectedRevision: 1, models: [{ provider: 'test', model: 'm', input: 1, output: 2, cacheRead: 3, cacheWrite: 4 }] };
  await assert.rejects(f.limits.updatePricing(pricingRequest, { token: member.token, csrf: member.csrf }), { code: 'FORBIDDEN' });
  await assert.rejects(f.limits.updatePricing(pricingRequest, { token: f.caller.token, csrf: 'invalid' }), { code: 'CSRF_INVALID' });
  await assert.rejects(f.limits.updatePricing({ ...pricingRequest, models: [{ ...pricingRequest.models[0], input: -1 }] }, f.caller), { code: 'INVALID_INPUT' });
  await assert.rejects(f.limits.updatePricing({ ...pricingRequest, models: [pricingRequest.models[0], pricingRequest.models[0]] }, f.caller), { code: 'INVALID_INPUT' });
  await assert.rejects(f.limits.updatePricing({ ...pricingRequest, expectedRevision: 0 }, f.caller), { code: 'PRICING_CONFLICT' });
});

test('token and global-price stores migrate to per-model USD policy without losing concurrency', async t => {
  const f = await fixture(t), id = f.users.alice;
  const legacy = new MemoryStore({ version: 1, users: { [id]: { maxConcurrent: 2, dailyTokens: 100, monthlyTokens: 500, revision: 3 } } });
  const migrated = await new MemberLimits({ ...f, store: legacy }).start();
  assert.deepEqual(migrated.policy(id), { revision: 3, maxConcurrent: 2, dailyUsd: null, monthlyUsd: null });
  assert.equal((await legacy.load()).version, 3);
  const global = new MemoryStore({ version: 2, pricing: { revision: 4, input: 1, output: 2, cacheRead: 3, cacheWrite: 4 }, users: { [id]: { maxConcurrent: 1, dailyUsd: 2, monthlyUsd: 5, revision: 2 } } });
  const fromGlobal = await new MemberLimits({ ...f, store: global }).start();
  assert.deepEqual(fromGlobal.pricingSnapshot(), { revision: 4, models: [] });
  assert.deepEqual(fromGlobal.policy(id), { revision: 2, maxConcurrent: 1, dailyUsd: 2, monthlyUsd: 5 });
});

test('concurrent admissions reserve atomically per account and release exactly once', async t => {
  const f = await fixture(t), a = f.users.alice, b = f.users.bob;
  await f.update(a, { maxConcurrent: 3 }); await f.update(b, { maxConcurrent: 1 });
  const result = await Promise.allSettled(Array.from({ length: 30 }, (_, i) => f.limits.stream(a, 'a-' + i)));
  const leases = result.filter(x => x.status === 'fulfilled').map(x => x.value);
  assert.equal(leases.length, 3);
  assert.ok(result.filter(x => x.status === 'rejected').every(x => x.reason.code === 'MEMBER_CONCURRENCY_LIMIT'));
  const other = await f.limits.stream(b, 'b'); other.close();
  leases[0].close(); leases[0].close();
  const next = await f.limits.stream(a, 'a-next'); assert.equal(f.limits.snapshot(a).active, 3);
  for (const lease of [...leases, next]) lease.close();
  assert.equal(f.limits.snapshot(a).active, 0);
});

test('calendar budgets use USD pricing, separate days and months, and roll over in Asia/Shanghai', async t => {
  const f = await fixture(t), id = f.users.alice;
  const events = [sample(at - 86400000, 20, 1), sample(at, 10, 2)];
  f.events.set(id, events);
  await f.setPricing({ input: 1_000_000, output: 1_000_000, cacheRead: 0, cacheWrite: 0 });
  await f.update(id, { dailyUsd: 12, monthlyUsd: 100 });
  await assert.rejects(f.limits.prepare(id), { code: 'MEMBER_DAILY_USD_LIMIT' });
  await f.update(id, { dailyUsd: 13, monthlyUsd: 34 });
  await assert.rejects(f.limits.prepare(id), { code: 'MEMBER_MONTHLY_USD_LIMIT' });
  assert.equal(f.limits.snapshot(id).usage.daily.costUsd, 12);
  assert.equal(f.limits.snapshot(id).usage.monthly.costUsd, 34);
  f.setNow(Date.parse('2026-11-01T00:00:00+08:00'));
  await f.limits.prepare(id);
  assert.equal(f.limits.snapshot(id).usage.daily.totalTokens, 0);
  assert.equal(f.limits.snapshot(id).usage.daily.costUsd, 0);
  assert.equal(f.limits.snapshot(id).usage.monthly.totalTokens, 0);
  assert.equal(f.limits.snapshot(id).usage.monthly.costUsd, 0);
});

test('cache read and write tokens use their own rates and uncached input uses the input rate', async t => {
  const f = await fixture(t), id = f.users.alice;
  f.events.set(id, [{ type: 'assistant/message', time: at, data: { turn: 1, step: 1, message: { source: { provider: 'test', model: 'm' } }, usage: { inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 2_000_000, cacheWriteTokens: 3_000_000 } } }]);
  await f.setPricing({ input: 2, output: 8, cacheRead: 0.5, cacheWrite: 1.25 });
  await f.usage.refresh();
  const usage = f.limits.snapshot(id).usage.daily;
  // inputTokens is the total input including cache: uncached 1M, cache read 2M, cache write 3M
  assert.equal(usage.costUsd, 1 * 2 + 1 * 8 + 2 * 0.5 + 3 * 1.25);
});

test('unknown usage or missing prices blocks only configured USD budgets, never becomes zero', async t => {
  const f = await fixture(t), id = f.users.alice;
  f.events.set(id, [sample(at, null)]);
  await f.limits.prepare(id);
  await f.update(id, { dailyUsd: 100 });
  await assert.rejects(f.limits.prepare(id), { code: 'MEMBER_USAGE_UNAVAILABLE' });
  assert.equal(f.limits.snapshot(id).usage.daily.unknownCalls, 1);
  await f.setPricing({ input: 1, output: 1, cacheRead: 1, cacheWrite: 1 });
  await assert.rejects(f.limits.prepare(id), { code: 'MEMBER_USAGE_UNAVAILABLE' });
  f.events.set(id, [sample(at - 86400000, null)]);
  await f.limits.prepare(id);
  await f.update(id, { dailyUsd: null, monthlyUsd: 100 });
  await assert.rejects(f.limits.prepare(id), { code: 'MEMBER_USAGE_UNAVAILABLE' });
  await f.update(id, { dailyUsd: null, monthlyUsd: null });
  f.usage.refresh = async () => { throw new Error('ledger unavailable'); };
  await f.limits.prepare(id);
});

test('a configured USD budget is blocked until the used model has all four prices', async t => {
  const f = await fixture(t), id = f.users.alice;
  f.events.set(id, [sample(at, 10)]);
  await f.update(id, { dailyUsd: 5 });
  await assert.rejects(f.limits.prepare(id), { code: 'MEMBER_USAGE_UNAVAILABLE' });
  await f.setPricing({ input: 1, output: 1, cacheRead: 0, cacheWrite: 0 });
  await f.limits.prepare(id);
  await f.update(id, { dailyUsd: null });
  await f.setPricing({ input: 1, output: 1, cacheRead: null, cacheWrite: 0 });
  await f.update(id, { dailyUsd: 5 });
  await assert.rejects(f.limits.prepare(id), { code: 'MEMBER_USAGE_UNAVAILABLE' });
});

test('parent, child and reminder wakeups share slots; rejection leaves native inbox untouched', async t => {
  const f = await fixture(t), id = f.users.alice;
  await f.update(id, { maxConcurrent: 1 });
  function agent(name) {
    const idle = Promise.withResolvers();
    return { id: name, inbox: [], send(input, target, wake) { this.inbox.push(input); if (wake) this.wakeDriver(); }, wakeDriver() {}, runMaintenance(job) { return job(); }, whenIdle() { return idle.promise; }, end: idle.resolve };
  }
  const a = agent('parent'), child = agent('child'), b = agent('other-user');
  const restores = [installMemberLimitAdmission(a, f.limits, id), installMemberLimitAdmission(child, f.limits, id), installMemberLimitAdmission(b, f.limits, f.users.bob)];
  t.after(() => restores.forEach(fn => fn()));
  a.send({ source: { kind: 'user-rpc' } }, 'next-turn', true);
  assert.throws(() => child.send({ source: { kind: 'schedule' } }, 'next-turn', true), { code: 'MEMBER_CONCURRENCY_LIMIT' });
  assert.equal(child.inbox.length, 0);
  b.send({}, 'next-turn', true);
  a.end(); await new Promise(resolve => setImmediate(resolve));
  child.send({ source: { kind: 'schedule' } }, 'next-turn', true);
  assert.equal(child.inbox.length, 1); child.end(); b.end();
});

test('actual native LLM and Agent drivers enforce quotas without cancelling in-flight requests', { skip: !modules, timeout: 25000 }, async t => {
  const f = await fixture(t), directory = await mkdtemp(join(tmpdir(), 'dsh-native-limits-'));
  const native = await publicMemberAccessFixture({ modules, directory });
  const load = name => import(pathToFileURL(join(modules, '@deepseek-ai', name, 'lib/index.js')).href);
  const brands = await load('dsh-llm'), fibers = [], handles = [], pending = new Map();
  const mount = async (module, config) => { const fiber = native.host.plugin(module, config); fibers.push(fiber); await fiber.await(); };
  t.after(async () => { try { for (const handle of handles) { handle.agent.cancel({ kind: 'user' }); await handle.dispose(); } for (const fiber of fibers.reverse()) await fiber.dispose(); } finally { await native.close(); await rm(directory, { recursive: true }); } });
  class Adapter extends brands.LlmAdapter {
    async resolveModel(provider, id) { return { provider, id, name: id }; }
    async *stream(options) {
      yield { type: 'text-delta', index: 0, text: 'synthetic' };
      await new Promise((resolve, reject) => {
        pending.set(options.sessionId, resolve);
        options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
      });
      yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 2 } };
      yield { type: 'finish', reason: { kind: 'stop' } };
    }
  }
  await mount(ctx => ctx.get('llm').registerAdapter(['offline-member-proof'], new Adapter()));
  await mount((await load('dsh-tools')).default);
  await mount(await load('dsh-tool-registry-native'));
  await mount((await load('dsh-system-prompt')).default, { includeHarnessIdentity: false, includeRuntimeContext: false });
  await mount((await load('dsh-agent-loop')).default, {});
  const ownerOf = sessionId => sessionId === 'limits-bob' ? f.users.bob : f.users.alice;
  const models = { requestUser: options => ownerOf(options.sessionId), auxiliaryOptions: async (_, options) => options,
    async authorize() { return { signal: new AbortController().signal, assertCurrent() {}, close() {} }; } };
  const restore = installMemberModelStream(native.host.get('llm'), { models, limits: f.limits, ...brands }); t.after(restore);
  for (const sessionId of ['limits-alice', 'limits-child', 'limits-bob']) {
    const handle = await native.host.get('agents').create({ sessionId, agentOptions: { provider: 'offline-member-proof', model: 'offline' }, meta: { cwd: directory } });
    handles.push(handle);
    const remove = installMemberLimitAdmission(handle.agent, f.limits, ownerOf(sessionId)); t.after(remove);
  }
  const [a, child, b] = handles.map(h => h.agent);
  await f.update(f.users.alice, { maxConcurrent: 1 });
  const prompt = { content: [{ type: 'text', text: 'synthetic request' }], source: { kind: 'user', rpcId: 'quota-replay-proof' } };
  a.followup(prompt);
  for (let n = 0; !pending.has(a.id); n++) { assert.ok(n < 100, 'native model began: ' + JSON.stringify(a.session.log?.slice(-4))); await new Promise(resolve => setTimeout(resolve, 10)); }
  assert.throws(() => child.followup(prompt), { code: 'MEMBER_CONCURRENCY_LIMIT' });
  b.followup(prompt);
  for (let n = 0; !pending.has(b.id); n++) { assert.ok(n < 100); await new Promise(resolve => setTimeout(resolve, 10)); }
  await f.setPricing({ models: [{ provider: 'offline-member-proof', model: 'offline', input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }] });
  await f.update(f.users.alice, { maxConcurrent: 1, dailyUsd: 0 });
  assert.equal(a.status, 'running', 'policy update leaves the current native request running');
  pending.get(a.id)(); pending.get(b.id)();
  await Promise.all([a.whenIdle(), b.whenIdle()]); await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.limits.snapshot(f.users.alice).active, 0);
  assert.throws(() => child.followup(prompt), { code: 'MEMBER_DAILY_USD_LIMIT' });
  const commands = native.host.get('sessionController').commands;
  const restorePrompt = installMemberLimitPrompt(commands, f.limits, ownerOf); t.after(restorePrompt);
  assert.deepEqual(await commands.prompt({ sessionId: a.id, requestId: 'quota-replay-proof', mode: 'queue', content: prompt.content }, prompt.source), { accepted: true }, 'already accepted native prompts remain idempotent after reaching quota');
  await assert.rejects(commands.prompt({ sessionId: a.id, requestId: 'new-quota-prompt', mode: 'queue', content: prompt.content }, { kind: 'user', rpcId: 'new-quota-prompt' }), { code: 'MEMBER_DAILY_USD_LIMIT' });
});
