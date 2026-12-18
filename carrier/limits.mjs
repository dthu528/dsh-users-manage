import * as v from '../core/validation.js';
import { reject } from '../core/errors.js';
import { foldNativePeriods, periodKeys, pricedUsageCost, PRICING_FIELDS, modelKey } from './usage.mjs';

const FIELDS = ['maxConcurrent', 'dailyUsd', 'monthlyUsd'];
const freshPricing = () => ({ revision: 0, models: [] });
function money(value, name) {
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1_000_000_000) reject('INVALID_INPUT', `Invalid ${name}.`);
  return Math.round(value * 1_000_000) / 1_000_000;
}
function pricingModels(value) {
  if (!Array.isArray(value) || value.length > 512) reject('INVALID_INPUT', 'Invalid model pricing.');
  const seen = new Set(), rows = [];
  for (const row of value) {
    v.object(row, ['provider', 'model', ...PRICING_FIELDS]);
    const provider = v.text(row.provider, 'provider', 160), model = v.text(row.model, 'model', 160), key = modelKey(provider, model);
    if (seen.has(key)) reject('INVALID_INPUT', 'Duplicate model pricing.');
    seen.add(key);
    const entry = { provider, model, ...Object.fromEntries(PRICING_FIELDS.map(field => [field, money(row[field] ?? null, field)])) };
    if (PRICING_FIELDS.some(field => entry[field] !== null)) rows.push(entry);
  }
  return rows.sort((a, b) => a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model));
}
function pricingState(value) {
  v.object(value, ['revision', 'models']);
  return { revision: v.integer(value.revision, 'revision'), models: pricingModels(value.models) };
}
export function accountLimits(value = {}) {
  v.object(value, FIELDS, []);
  return {
    maxConcurrent: value.maxConcurrent == null ? null : v.integer(value.maxConcurrent, 'maxConcurrent'),
    dailyUsd: money(value.dailyUsd ?? null, 'dailyUsd'),
    monthlyUsd: money(value.monthlyUsd ?? null, 'monthlyUsd'),
  };
}

/** Native logs remain the sole token ledger. Only policy and administrator
 * pricing are persisted here. Prices are USD per one million tokens. */
export class MemberLimits {
  constructor(options) { Object.assign(this, options); this.active = new Map(); }
  async start() {
    const loaded = await this.store.load();
    let value;
    if (loaded === null) value = { version: 3, pricing: freshPricing(), users: {} };
    else {
      v.object(loaded, ['version', 'pricing', 'users'], ['version', 'users']);
      if (loaded.version === 1) {
        if (!loaded.users || Array.isArray(loaded.users) || typeof loaded.users !== 'object') reject('INVALID_LIMITS', 'Invalid limits storage');
        value = { version: 3, pricing: freshPricing(), users: {} };
        for (const [id, row] of Object.entries(loaded.users)) {
          v.id(id, 'usr'); v.object(row, ['revision', 'maxConcurrent', 'dailyTokens', 'monthlyTokens']);
          value.users[id] = { ...accountLimits({ maxConcurrent: row.maxConcurrent ?? null, dailyUsd: null, monthlyUsd: null }), revision: v.integer(row.revision, 'revision') };
        }
        await this.store.save(value);
      } else if (loaded.version === 2) {
        if (!loaded.users || Array.isArray(loaded.users) || typeof loaded.users !== 'object') reject('INVALID_LIMITS', 'Invalid limits storage');
        v.object(loaded.pricing, ['revision', 'input', 'output', 'cacheRead', 'cacheWrite']);
        for (const key of PRICING_FIELDS) money(loaded.pricing[key] ?? null, key);
        value = { version: 3, pricing: { revision: v.integer(loaded.pricing.revision, 'revision'), models: [] }, users: {} };
        for (const [id, row] of Object.entries(loaded.users)) {
          v.id(id, 'usr'); v.object(row, ['revision', ...FIELDS]);
          value.users[id] = { ...accountLimits(Object.fromEntries(FIELDS.map(k => [k, row[k]]))), revision: v.integer(row.revision, 'revision') };
        }
        await this.store.save(value);
      } else if (loaded.version === 3) {
        if (!loaded.users || Array.isArray(loaded.users) || typeof loaded.users !== 'object') reject('INVALID_LIMITS', 'Invalid limits storage');
        const pricing = pricingState(loaded.pricing);
        for (const [id, row] of Object.entries(loaded.users)) {
          v.id(id, 'usr'); v.object(row, ['revision', ...FIELDS]);
          v.integer(row.revision, 'revision'); accountLimits(Object.fromEntries(FIELDS.map(k => [k, row[k]])));
        }
        value = { version: 3, pricing, users: structuredClone(loaded.users) };
      } else reject('INVALID_LIMITS', 'Invalid limits storage');
    }
    this.state = value; return this;
  }
  policy(userId) { return { revision: 0, ...accountLimits(), ...this.state.users[userId] }; }
  pricingSnapshot() { return structuredClone(this.state.pricing); }
  decorateUsage(usage) {
    const pricing = this.state.pricing;
    const bucket = value => { const { models: _models, ...visible } = value; return { ...visible, costUsd: pricedUsageCost(value, pricing) }; };
    return { ...usage, daily: bucket(usage.daily), monthly: bucket(usage.monthly) };
  }
  snapshot(userId) {
    const raw = this.usage.periods.get(userId) ?? foldNativePeriods([], undefined, this.now?.() ?? Date.now());
    return { ...this.policy(userId), active: this.active.get(userId)?.size ?? 0, usage: this.decorateUsage(raw) };
  }
  /** Decorate the Host usage board with USD costs and the current price sheet. */
  usageBoard(board) {
    if (!board || !Array.isArray(board.users)) return board;
    const pricing = this.pricingSnapshot();
    return { ...board, pricing, users: board.users.map(row => {
      const source = { ...(row.knownTokens ?? row), models: row.models ?? {} };
      const costUsd = row.incomplete && row.knownCalls === 0 ? null : pricedUsageCost(source, pricing);
      const { models: _models, ...visible } = row;
      return { ...visible, costUsd };
    }) };
  }
  update(request, caller) {
    return this.core.runAdministratorOperation(caller, async () => {
      v.object(request, ['action', 'userId', 'expectedRevision', ...FIELDS], ['action', 'userId', 'expectedRevision']); v.id(request.userId, 'usr');
      if (request.action !== 'admin.updateLimits') reject('INVALID_INPUT', 'Unknown limits action.');
      const state = await this.coreStore.load();
      if (!state.users.some(row => row.id === request.userId)) reject('USER_NOT_FOUND', 'Account was not found.', 404);
      const current = this.policy(request.userId);
      if (v.integer(request.expectedRevision, 'revision') !== current.revision) reject('LIMITS_CONFLICT', 'Limits changed. Refresh before saving.', 409);
      const limits = accountLimits(Object.fromEntries(FIELDS.map(k => [k, Object.hasOwn(request, k) ? request[k] : current[k]])));
      const next = structuredClone(this.state);
      next.users[request.userId] = { ...limits, revision: current.revision + 1 };
      await this.store.save(next); this.state = next;
      return { limits: this.snapshot(request.userId) };
    });
  }
  updatePricing(request, caller) {
    return this.core.runAdministratorOperation(caller, async () => {
      v.object(request, ['action', 'expectedRevision', 'models'], ['action', 'expectedRevision', 'models']);
      if (request.action !== 'admin.updatePricing') reject('INVALID_INPUT', 'Unknown pricing action.');
      const current = this.state.pricing;
      if (v.integer(request.expectedRevision, 'revision') !== current.revision) reject('PRICING_CONFLICT', 'Pricing changed. Refresh before saving.', 409);
      const next = structuredClone(this.state);
      next.pricing = { revision: current.revision + 1, models: pricingModels(request.models) };
      await this.store.save(next); this.state = next;
      return { pricing: this.pricingSnapshot() };
    });
  }
  check(userId) {
    this.beforeAdmission?.();
    this.core.memberAccess(userId, this.hostCapability);
    const policy = this.policy(userId), usage = this.usage.periods.get(userId) ?? foldNativePeriods([], undefined, this.now?.() ?? Date.now());
    // Calendar rollover is checked against a fresh ledger at the model seam.
    // A synchronous reminder must never be rejected using yesterday's totals.
    if (usage.day !== periodKeys(this.now?.() ?? Date.now()).day) return;
    for (const [field, bucket, code, message] of [
      ['dailyUsd', 'daily', 'MEMBER_DAILY_USD_LIMIT', '今日美元额度已用完，请明日再试或联系管理员。'],
      ['monthlyUsd', 'monthly', 'MEMBER_MONTHLY_USD_LIMIT', '本月美元额度已用完，请联系管理员。'],
    ]) {
      if (policy[field] === null) continue;
      if (!this.usage.ready || usage.undatedCalls || usage[bucket].unknownCalls || usage[bucket].unavailableSessions) reject('MEMBER_USAGE_UNAVAILABLE', '用量记录尚不完整，暂时无法核对额度。请联系管理员。', 503);
      const cost = pricedUsageCost(usage[bucket], this.state.pricing);
      if (cost === null) reject('MEMBER_USAGE_UNAVAILABLE', '尚未配置模型价格，暂时无法核对美元额度。请联系管理员。', 503);
      if (cost >= policy[field]) reject(code, message, 429);
    }
  }
  async prepare(userId) {
    const policy = this.policy(userId);
    if (policy.dailyUsd !== null || policy.monthlyUsd !== null) {
      try { await this.usage.refresh(); }
      catch { reject('MEMBER_USAGE_UNAVAILABLE', '暂时无法读取用量记录，请稍后重试。', 503); }
    }
    this.check(userId);
  }
  reserve(userId, sessionId) {
    this.check(userId);
    let running = this.active.get(userId);
    if (running?.has(sessionId)) return { created: false, close() {} };
    const limit = this.policy(userId).maxConcurrent;
    if (limit !== null && (running?.size ?? 0) >= limit) reject('MEMBER_CONCURRENCY_LIMIT', '同时运行的任务已达上限，请等待现有任务结束。', 429);
    if (!running) this.active.set(userId, running = new Map());
    const key = Symbol(); running.set(sessionId, key);
    return { created: true, close: () => {
      if (running.get(sessionId) === key) running.delete(sessionId);
      if (!running.size && this.active.get(userId) === running) this.active.delete(userId);
    } };
  }
  async stream(userId, sessionId) {
    await this.prepare(userId);
    return this.reserve(userId, sessionId ?? Symbol());
  }
  nativeError(error) {
    return this.RemoteError && /^MEMBER_(CONCURRENCY_LIMIT|DAILY_USD_LIMIT|MONTHLY_USD_LIMIT|USAGE_UNAVAILABLE)$/.test(error?.code)
      ? new this.RemoteError('lan/usage-limit', error.message, { reason: error.code }) : error;
  }
}

export function installMemberLimitPrompt(receiver, limits, userOf) {
  const controller = receiver[Symbol.for('cordis.original')] ?? receiver, original = controller.prompt;
  if (typeof original !== 'function') throw new Error('Native prompt admission is unavailable');
  const wrapper = async function(request, ...rest) {
    limits.beforeAdmission?.();
    const userId = userOf(request.sessionId);
    if (userId) {
      try { await limits.prepare(userId); }
      catch (error) {
        // A retry of an already accepted prompt is not new work. Preserve the
        // native inbox/log idempotency before reporting a newly reached limit.
        if (/^MEMBER_/.test(error?.code) && request.requestId) {
          const commands = controller.commands ?? controller;
          const agent = await commands.resolveAgent?.(request.sessionId);
          const matches = message => message.source?.kind === 'user' && message.source.rpcId === request.requestId;
          if (agent && (agent.inbox.nextTurn.some(matches) || agent.inbox.nextStep.some(matches) || agent.session.snapshotEvents().some(event => event.type === 'user/message' && matches(event.data)))) return original.call(this, request, ...rest);
        }
        throw limits.nativeError(error);
      }
    }
    return original.call(this, request, ...rest);
  };
  controller.prompt = wrapper;
  return () => { if (controller.prompt === wrapper) controller.prompt = original; };
}

/** Keep native inboxes and drivers. Check before insertion, reserve synchronously,
 * then release only when that same native Agent becomes idle or is disposed. */
export function installMemberLimitAdmission(agent, limits, userId) {
  const restores = [], leases = new Set();
  if (['send', 'wakeDriver', 'runMaintenance', 'whenIdle'].some(name => typeof agent[name] !== 'function')) throw new Error('Native Agent admission is unavailable');
  for (const name of ['send', 'wakeDriver', 'runMaintenance']) {
    const original = agent[name], descriptor = Object.getOwnPropertyDescriptor(agent, name);
    if (typeof original !== 'function') throw new Error(`Native ${name} admission is unavailable`);
    const wrapper = function(...args) {
      if (name === 'send' && !args[2]) return original.apply(this, args);
      let lease;
      try { lease = limits.reserve(userId, agent.id); }
      catch (error) { throw limits.nativeError(error); }
      try {
        const result = original.apply(this, args);
        if (lease.created) {
          leases.add(lease);
          void Promise.resolve(agent.whenIdle()).catch(() => {}).finally(() => { lease.close(); leases.delete(lease); });
        }
        return result;
      } catch (error) { lease.close(); throw error; }
    };
    agent[name] = wrapper;
    restores.push(() => { if (agent[name] === wrapper) { if (descriptor) Object.defineProperty(agent, name, descriptor); else delete agent[name]; } });
  }
  return () => { for (const lease of leases) lease.close(); for (const restore of restores.reverse()) restore(); };
}
