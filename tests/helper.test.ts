import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { startHelper } from '../src/helper.ts';
import { AutoBridge, HELPER_PROTOCOL, HelperBridge, readEndpoint } from '../src/helper-bridge.ts';
import { normalizeFailure } from '../src/failures.ts';
import type { EgoBridge } from '../src/bridge.ts';
let dir: string, close: (() => Promise<void>) | undefined;
const denied = 'ego lite closed the connection because ego-browser is running as administrator. Run ego-browser from a terminal that is not elevated.';
beforeEach(async () => { dir = await mkdtemp(join(process.cwd(), '.test-data-')); close = undefined; });
afterEach(async () => { await close?.(); if (!dir.startsWith(join(process.cwd(), '.test-data-'))) throw new Error('Unsafe cleanup'); await rm(dir, { recursive: true, force: true }); });
it('classifies the exact administrator rejection as a pre-execution connection failure', () => {
  expect(normalizeFailure({ error: `UNCERTAIN: ego-browser exited 9: ${denied}`, uncertain: true })).toMatchObject({ code: 'EGO_CLIENT_ELEVATED', uncertain: false });
  expect(normalizeFailure({ error: 'ego-browser exited 9: connection lost', uncertain: true }).uncertain).toBe(true);
});
it('does not replace a real user-control stop with an administrator error quoted in diagnostics', () => {
  expect(normalizeFailure({ code: 'EGO_TASK_SPACE_USER_IN_CONTROL', error: `User control. Earlier error: ${denied}`, uncertain: true }).code).toBe('EGO_TASK_SPACE_USER_IN_CONTROL');
});
it('recognizes only a definite exact missing-Space message from older Ego clients', () => {
  expect(normalizeFailure({ error: 'task space not found: 3', uncertain: false }).code).toBe('EGO_TASK_SPACE_NOT_FOUND');
  expect(normalizeFailure({ error: 'task space not found: 3', uncertain: true }).code).toBeUndefined();
  expect(normalizeFailure({ error: 'Page says: task space not found: 3', uncertain: false }).code).toBeUndefined();
  expect(normalizeFailure({ error: 'task space not found: 3', code: 'EGO_TASK_SPACE_USER_IN_CONTROL' }).code).toBe('EGO_TASK_SPACE_USER_IN_CONTROL');
});
it('refuses to start an elevated helper before creating the endpoint', async () => {
  await expect(startHelper({ dir, checkElevated: async () => true })).rejects.toThrow('EGO_CLIENT_ELEVATED');
  await expect(readFile(join(dir, 'endpoint.json'))).rejects.toMatchObject({ code: 'ENOENT' });
});
it('authenticates local requests and rejects cross-origin requests and unknown operations', async () => {
  let called = 0;
  const helper = await startHelper({ dir, checkElevated: async () => false, bridge: { run: async () => { called++; return { value: null }; } } }); close = helper.close;
  const { port, token } = await readEndpoint(dir);
  const url = `http://127.0.0.1:${port}`;
  expect((await fetch(`${url}/health`)).status).toBe(401);
  expect((await fetch(`${url}/health`, { headers: { authorization: `Bearer ${token}`, origin: 'https://example.com' } })).status).toBe(403);
  expect((await fetch(`${url}/run`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ operation: 'node', args: {} }) })).status).toBe(400);
  expect(await new HelperBridge(dir, () => 1000).probe()).toBe(true);
  expect((await new HelperBridge(dir, () => 1000).run('tabs', {})).value).toBe(null); expect(called).toBe(1);
});
it('only forwards a page script from an authenticated host with explicit opt-in', async () => {
  const run = vi.fn(async () => ({ value: 'Fixture title' }));
  const service = await startHelper({ dir, checkElevated: async () => false, bridge: { run } });
  close = service.close;
  const url = `http://127.0.0.1:${service.port}/run`;
  const bridge = new HelperBridge(dir, () => 1000);
  const args = { page: 'p1', expression: 'document.title' };
  const enabled = { ...args, allowPageScripts: true };
  const unauthenticated = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ operation: 'evaluate', args: enabled }) });
  expect(unauthenticated.status).toBe(401);
  const { token } = await readEndpoint(dir);
  const denied = await fetch(url, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ operation: 'evaluate', args }) });
  expect(await denied.json()).toMatchObject({ code: 'EGO_PAGE_SCRIPTS_DISABLED', uncertain: false });
  expect(run).not.toHaveBeenCalled();
  expect(await bridge.run('evaluate', args, undefined, () => true)).toEqual({ value: 'Fixture title' });
  expect(run).toHaveBeenCalledWith('evaluate', enabled, undefined, expect.any(Function));
});
it('does not send a page script if permission is revoked during the helper health check', async () => {
  const health = { protocol: HELPER_PROTOCOL, elevated: false, pid: process.pid };
  await writeFile(join(dir, 'endpoint.json'), JSON.stringify({ ...health, port: 19300, token: '0'.repeat(64) }));
  let allowed = true;
  let enterHealthCheck!: () => void;
  let releaseHealthCheck!: () => void;
  const healthStarted = new Promise<void>(resolve => { enterHealthCheck = resolve; });
  const healthReady = new Promise<void>(resolve => { releaseHealthCheck = resolve; });
  const request = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
    if (String(input).endsWith('/health')) {
      enterHealthCheck();
      await healthReady;
      return Response.json(health);
    }
    return Response.json({ value: 'Fixture title' });
  });
  try {
    const bridge = new HelperBridge(dir, () => 1000);
    const args = { page: 'p1', expression: 'document.title', allowPageScripts: true };
    const pending = bridge.run('evaluate', args, undefined, () => allowed);
    await healthStarted;
    allowed = false;
    releaseHealthCheck();
    expect(await pending).toMatchObject({ code: 'EGO_PAGE_SCRIPTS_DISABLED', uncertain: false });
    expect(request).toHaveBeenCalledOnce();
    expect(request.mock.calls[0][0]).toBe('http://127.0.0.1:19300/health');
  } finally {
    request.mockRestore();
  }
});
it.each([
  { operation: 'video', args: { action: 'watch-enrichment' } },
  { operation: 'tabs', args: { playback: [{ page: 'p1' }] } },
])('cancels a disconnected $operation background read so the next browser command can run', async ({ operation, args }) => {
  let started!: () => void;
  const probeStarted = new Promise<void>(resolve => { started = resolve; });
  const service = await startHelper({ dir, checkElevated: async () => false, bridge: {
    async run(browserOperation, browserArgs, signal) {
      if (browserArgs.action === 'watch-enrichment' || browserArgs.playback) {
        expect(signal).toBeDefined();
        started();
        await new Promise<void>(resolve => signal!.addEventListener('abort', () => resolve(), { once: true }));
      } else expect(signal).toBeUndefined();
      return { value: browserOperation };
    },
  } });
  close = service.close;
  const bridge = new HelperBridge(dir, () => 1000);
  const controller = new AbortController();
  const probe = bridge.run(operation, args, controller.signal);
  await probeStarted;
  controller.abort();
  expect((await probe).uncertain).toBe(true);
  expect(await bridge.run('tabs', {}, AbortSignal.timeout(1000))).toEqual({ value: 'tabs' });
});
it('automatically uses the helper only after a definite elevated-client rejection', async () => {
  const ops: string[] = [];
  const ordinary: EgoBridge = { run: async (op) => { ops.push(op); return { value: 'ordinary' }; } };
  const elevated: EgoBridge = { run: async () => ({ error: denied, uncertain: true }) };
  const bridge = new AutoBridge(elevated, ordinary, 'auto');
  expect((await bridge.run('connect', {})).value).toBe('ordinary'); expect(bridge.selected).toBe('helper');
  expect(ops).toEqual(['connect']);
  const uncertain = new AutoBridge({ run: async () => ({ error: 'timed out', uncertain: true }) }, ordinary, 'auto');
  expect((await uncertain.run('click', {})).uncertain).toBe(true); expect(ops).toEqual(['connect']);
});
it('passes the live script permission through the fallback from direct to helper', async () => {
  let allowed = true;
  const canEvaluate = () => allowed;
  const direct = { run: vi.fn<EgoBridge['run']>(async () => {
    allowed = false;
    return { error: denied, uncertain: true };
  }) };
  const helper = { run: vi.fn<EgoBridge['run']>(async (_op, _args, _signal, authorize) => ({ value: authorize?.() })) };
  const bridge = new AutoBridge(direct, helper, 'auto', async () => false);
  const args = { page: 'p1', expression: 'document.title' };
  expect(await bridge.run('evaluate', args, undefined, canEvaluate)).toEqual({ value: false });
  expect(direct.run).toHaveBeenCalledWith('evaluate', args, undefined, canEvaluate);
  expect(helper.run).toHaveBeenCalledWith('evaluate', args, undefined, canEvaluate);
});
it('chooses the helper before launching any client when the host is elevated', async () => {
  let directCalls = 0;
  const bridge = new AutoBridge({ run: async () => { directCalls++; return { value: null }; } }, { run: async () => ({ value: 'ordinary-helper' }) }, 'auto', async () => true);
  expect((await bridge.run('connect', {})).value).toBe('ordinary-helper'); expect(directCalls).toBe(0);
});
it('keeps helper-unavailable failures retryable without dispatching a browser operation', async () => {
  const result = await new HelperBridge(dir, () => 1000).run('connect', {});
  expect(result).toMatchObject({ code: 'EGO_HELPER_UNAVAILABLE', uncertain: false });
});
it('requires the updated helper protocol instead of silently failing automatic control checks', async () => {
  await writeFile(join(dir, 'endpoint.json'), JSON.stringify({ protocol: 1, port: 1, token: '0'.repeat(64), pid: 1 }));
  expect(await new HelperBridge(dir, () => 1000).run('control-status', { spaceId: 1 })).toMatchObject({ code: 'EGO_HELPER_VERSION', uncertain: false });
});
it('supports an authenticated shutdown and removes its own endpoint', async () => {
  const service = await startHelper({ dir, checkElevated: async () => false, bridge: { run: async () => ({ value: null }) } }); close = service.close;
  const bridge = new HelperBridge(dir, () => 1000); await bridge.stop(); await service.close();
  expect(await bridge.probe()).toBe(false); await expect(readEndpoint(dir)).rejects.toMatchObject({ code: 'ENOENT' });
});
