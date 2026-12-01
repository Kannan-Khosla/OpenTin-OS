import { afterEach, describe, expect, it, vi } from 'vitest';
import { apiFetch, getApiActivitySnapshot, subscribeToApiActivity, READ_TIMEOUT_MS } from './api.js';

describe('API activity', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

  it('stays active until every overlapping request finishes', async () => {
    const resolvers = [];
    vi.stubGlobal('fetch', vi.fn(() => new Promise((resolve) => resolvers.push(resolve))));
    const states = [];
    const unsubscribe = subscribeToApiActivity(() => states.push(getApiActivitySnapshot()));

    const first = apiFetch('/first');
    const second = apiFetch('/second');
    expect(getApiActivitySnapshot()).toBe(true);

    resolvers[0]({ ok: true });
    await first;
    expect(getApiActivitySnapshot()).toBe(true);

    resolvers[1]({ ok: true });
    await second;
    expect(getApiActivitySnapshot()).toBe(false);
    expect(states).toEqual([true, false]);
    unsubscribe();
  });

  it('shares one fetch for identical concurrent GET requests', async () => {
    let release;
    const response = { ok: true, clone: vi.fn(() => ({ ok: true })) };
    vi.stubGlobal('fetch', vi.fn(() => new Promise((resolve) => { release = () => resolve(response); })));

    const first = apiFetch('/same');
    const second = apiFetch('/same');

    expect(fetch).toHaveBeenCalledTimes(1);
    release();
    await expect(first).resolves.toEqual({ ok: true });
    await expect(second).resolves.toEqual({ ok: true });
    expect(response.clone).toHaveBeenCalledTimes(2);
  });

  it('captures the session request token and sends it only on unsafe requests', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce({ ok: true, status: 200, headers: { get: () => 'csrf-token' } })
      .mockResolvedValue({ ok: true, status: 204, headers: { get: () => null } }));

    await apiFetch('/api/auth/me');
    await apiFetch('/api/items/1', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    await apiFetch('/api/items');

    const patchHeaders = fetch.mock.calls[1][1].headers;
    const getHeaders = fetch.mock.calls[2][1].headers;
    expect(patchHeaders.get('X-CSRF-Token')).toBe('csrf-token');
    expect(patchHeaders.get('Content-Type')).toBe('application/json');
    expect(getHeaders.has('X-CSRF-Token')).toBe(false);
    expect(fetch.mock.calls[1][1].credentials).toBe('include');
  });

  it('keeps background polling out of the visible activity indicator', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, status: 200, headers: { get: () => null } }));
    const states = [];
    const unsubscribe = subscribeToApiActivity(() => states.push(getApiActivitySnapshot()));

    await apiFetch('/api/poll', { quiet: true });

    expect(states).toEqual([]);
    expect(getApiActivitySnapshot()).toBe(false);
    expect(fetch.mock.calls[0][1]).not.toHaveProperty('quiet');
    unsubscribe();
  });

  it('evicts a stalled shared GET after its deadline and allows a fresh explicit retry', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn((url, { signal }) => new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))));
    const first = apiFetch('/api/items?deadline-test');
    const shared = apiFetch('/api/items?deadline-test');
    const results = Promise.allSettled([first, shared]);
    expect(fetch).toHaveBeenCalledOnce();
    expect(getApiActivitySnapshot()).toBe(true);
    await vi.advanceTimersByTimeAsync(READ_TIMEOUT_MS);
    expect(await results).toEqual([
      expect.objectContaining({ status: 'rejected', reason: expect.objectContaining({ name: 'TimeoutError' }) }),
      expect.objectContaining({ status: 'rejected', reason: expect.objectContaining({ name: 'TimeoutError' }) }),
    ]);
    expect(getApiActivitySnapshot()).toBe(false);
    fetch.mockResolvedValueOnce({ ok: true, status: 200 });
    await expect(apiFetch('/api/items?deadline-test')).resolves.toMatchObject({ ok: true });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('preserves caller cancellation and does not abort the caller when the read deadline expires', async () => {
    vi.useFakeTimers();
    const caller = new AbortController();
    vi.stubGlobal('fetch', vi.fn((url, { signal }) => new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))));
    const cancelled = apiFetch('/api/items?cancel-test', { signal: caller.signal });
    const cancelledResult = expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
    caller.abort();
    await cancelledResult;
    const deadlineCaller = new AbortController();
    const timedOut = apiFetch('/api/items?caller-deadline-test', { signal: deadlineCaller.signal });
    const timedOutResult = expect(timedOut).rejects.toMatchObject({ name: 'TimeoutError' });
    await vi.advanceTimersByTimeAsync(READ_TIMEOUT_MS);
    await timedOutResult;
    expect(deadlineCaller.signal.aborted).toBe(false);
    expect(getApiActivitySnapshot()).toBe(false);
  });

  it('keeps the same deadline attached when a native response body stalls after headers', async () => {
    vi.useFakeTimers();
    let signal;
    vi.stubGlobal('fetch', vi.fn(async (url, options) => {
      signal = options.signal;
      return { ok: true, blob: () => new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(new DOMException('Body read aborted', 'AbortError')), { once: true })) };
    }));
    const response = await apiFetch('/api/receipts/12/pdf', { signal: new AbortController().signal });
    const body = response.blob();
    const rejectedBody = expect(body).rejects.toMatchObject({ name: 'AbortError' });
    expect(signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(READ_TIMEOUT_MS);
    await rejectedBody;
    expect(signal.reason.name).toBe('TimeoutError');
  });

  it('does not add a deadline or retry to writes, including native Request inputs', async () => {
    vi.useFakeTimers();
    let finish;
    vi.stubGlobal('fetch', vi.fn(() => new Promise((resolve) => { finish = resolve; })));
    const write = apiFetch('/api/items/1', { method: 'PATCH', body: '{}' });
    expect(fetch.mock.calls[0][1]).not.toHaveProperty('signal');
    await vi.advanceTimersByTimeAsync(READ_TIMEOUT_MS * 2);
    expect(fetch).toHaveBeenCalledOnce();
    finish({ ok: true, status: 200 });
    await write;
    fetch.mockResolvedValueOnce({ ok: true, status: 200 });
    await apiFetch(new Request('http://localhost/api/items', { method: 'POST', body: '{}' }));
    expect(fetch.mock.calls[1][1]).not.toHaveProperty('signal');
  });
});
