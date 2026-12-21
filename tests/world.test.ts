import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { videoOperation } from '../src/video-page.mjs';
import { EgoWorld, normalizeUrl } from '../src/world.ts';
import { EGO_DEFAULTS } from '../src/config.ts';
import { SEARCH_SECRETS } from '../src/search-settings.ts';
import { EGO } from '../src/definition.ts';
import { MAX_FILE_BYTES } from '../src/file-transfer.mjs';
import type { BridgeReceipt, EgoBridge } from '../src/bridge.ts';
import type { DeferredEventSpec, EventEnvelope, WorldHost, ToolCallContext, ToolOutcome } from 'cortico/core/types.ts';
import { WakeBus } from 'cortico/core/bus.ts';
import { nullLogger, Runlog } from 'cortico/core/util.ts';

class Browser implements EgoBridge {
  calls: Array<{ op: string; args: Record<string, unknown> }> = [];
  next?: BridgeReceipt;
  replies: BridgeReceipt[] = [];
  time = 10;
  ended = false;
  updatedAt = Date.now();
  async run(op: string, args: Record<string, unknown>): Promise<BridgeReceipt> {
    this.calls.push({ op, args });
    if (this.next) { const next = this.next; this.next = undefined; return next; }
    if (this.replies.length) return this.replies.shift()!;
    if (op === 'video') { if (!this.ended) this.time += (Date.now() - this.updatedAt) / 1000; this.updatedAt = Date.now(); const time = this.time;
      const samplePending = typeof args.targetTime === 'number' && time < args.targetTime - 0.02 && !this.ended;
      return { spaceId: 1, value: { found: true, time, playbackRate: 1, source: 'video1', frameId: 'frame1', ended: this.ended, paused: this.ended || args.action === 'pause', samplePending,
      ...(args.action === 'look' && !samplePending ? { capture: 'video-mosaic', frameTimes: [time], image: { base64: Buffer.from('jpeg').toString('base64'), mime: 'image/jpeg' } } : {}) } }; }
    return { spaceId: 1, value: op === 'read' ? 'abcdefghij' : { page: 'p1', op } };
  }
}
let dir: string, world: EgoWorld, browser: Browser;
let events: EventEnvelope[], deferred: DeferredEventSpec[];
let resultBlobs: Map<string, ToolOutcome['blobs']>;
let cfg: typeof EGO_DEFAULTS;
let blobs: WorldHost['blob'];
function host(bus?: WakeBus): WorldHost {
  const pending = new Set<EventEnvelope>();
  const pushEvent: WorldHost['pushEvent'] = async ({ blobs: attachments, ...event }, opts) => {
    const deliver = opts?.deliver !== false;
    const envelope: EventEnvelope = { ...event, cursor: events.length + 1, origin: event.origin ?? 'external',
      contextDelivery: deliver ? 'deliver' : 'archive-only' };
    events.push(envelope);
    if (event.type === 'ego.result' && typeof event.meta?.resultId === 'string') resultBlobs.set(event.meta.resultId, attachments);
    if (deliver) bus?.push({ event: envelope }, { trigger: opts?.trigger });
    if (deliver && !bus && event.type === 'ego.result') pending.add(envelope);
    return envelope;
  };
  return { log: nullLogger(), blob: (handle: string) => blobs(handle), pushEvent,
    drainPendingEvents: async (filter: (event: EventEnvelope) => boolean) => {
      if (bus) return bus.drainPending(item => !!item.event && filter(item.event)).map(item => item.event!);
      const drained = [...pending].filter(filter);
      for (const event of drained) pending.delete(event);
      return drained;
    },
    pushDeferred: (e: DeferredEventSpec) => { deferred.push(e); } } as unknown as WorldHost;
}
async function rawCall(name: string, args: Record<string, unknown> = {}, context: Partial<ToolCallContext> = {}): Promise<ToolOutcome> {
  const value = await world.tools().find(t => t.name === `ego_${name}`)!.handler(args, { role: 'test', log: nullLogger(), queueExternalEvents: () => {}, ...context });
  return typeof value === 'string' ? { text: value } : value;
}
async function call(name: string, args: Record<string, unknown> = {}): Promise<ToolOutcome> {
  const outcome = await rawCall(name, args);
  const resultId = /^See external event ego\.result ([\w-]+) for /.exec(outcome.text)?.[1];
  if (!resultId) return outcome;
  const event = events.find(e => e.meta?.resultId === resultId)!;
  return { ...outcome, text: event.text.slice(event.text.indexOf('\n') + 1), blobs: resultBlobs.get(resultId) };
}
beforeEach(async () => {
  dir = await mkdtemp(join(process.cwd(), '.test-data-'));
  events = []; deferred = []; resultBlobs = new Map(); browser = new Browser(); cfg = structuredClone(EGO_DEFAULTS);
  blobs = () => null;
  world = new EgoWorld({ cfg, dataDir: dir, botDir: dir, timezone: 'Asia/Shanghai', bridge: browser });
  await world.start(host());
});

it('saves search settings and keys while inactive and searches without taking browser control', async () => {
  await world.stop();
  const secrets = new Map<string, string>();
  const persistSearch = vi.fn((settings: NonNullable<typeof cfg.search>) => { cfg.search = settings; });
  const request = vi.fn(async () => ({ results: [{ title: 'Result', url: 'https://example.org/result', content: 'Content' }] }));
  world = new EgoWorld({
    cfg, dataDir: dir, botDir: dir, timezone: 'Asia/Shanghai', bridge: browser, persistSearch, searchRequest: request,
    secret: name => secrets.get(name), storeSecret: (name, value) => { secrets.set(name, value); },
  });
  const page = world.webUi();
  expect(page.panels?.map(panel => panel.title)).toEqual(['浏览器控制', '通用搜索']);
  expect(page.promptDocs?.map(doc => doc.title)).toEqual(['Ego · 环境提示词']);
  expect(page.config?.map(group => group.id)).toEqual(['world:ego']);
  expect(await call('search', { query: 'example' })).toMatchObject({ failed: true, text: 'Ego World is stopped.' });

  const beforeSave = browser.calls.length;
  const state = await page.invoke!('search', 'save-key', ['tavily', 'fixture-key']);
  expect(JSON.stringify(state)).not.toContain('fixture-key');
  expect(secrets.get(SEARCH_SECRETS.tavily)).toBe('fixture-key');
  await page.invoke!('search', 'save-key', ['deepseek', 'fixture-deepseek']);
  const pending = structuredClone(cfg.search!);
  pending.preferredDomains = ['EXAMPLE.ORG'];
  pending.parallelWeb = true;
  pending.memeSources.tieba = false;
  await page.invoke!('search', 'save', [pending]);
  expect(persistSearch).toHaveBeenCalledWith(expect.objectContaining({
    preferredDomains: ['example.org'], parallelWeb: true, memeSources: { tieba: false, nbnhhsh: true },
  }));
  expect(browser.calls).toHaveLength(beforeSave);

  await world.start(host());
  await call('handoff');
  expect(world.status().halted).toBe(true);
  const before = browser.calls.length;
  const outcome = await rawCall('search', { query: 'example' });
  const event = events.at(-1)!;
  expect(event).toMatchObject({ type: 'ego.result', origin: 'external', meta: { tool: 'ego_search' } });
  expect(outcome.text).toContain(String(event.meta?.resultId));
  expect(outcome.text).not.toContain('https://example.org/result');
  expect(JSON.parse(event.text.slice(event.text.indexOf('\n') + 1))).toMatchObject({
    status: 'available', results: [{ url: 'https://example.org/result', sources: ['Tavily', 'DeepSeek'] }],
  });
  expect(request).toHaveBeenCalledTimes(2);
  expect(browser.calls).toHaveLength(before);
});

it('rolls back search settings when persistence fails and rejects invalid key input', async () => {
  await world.stop();
  const original = structuredClone(cfg.search!);
  const pending = structuredClone(original);
  pending.sources[0].enabled = false;
  const storeSecret = vi.fn();
  world = new EgoWorld({
    cfg, dataDir: dir, botDir: dir, timezone: 'Asia/Shanghai', bridge: browser, storeSecret,
    persistSearch: settings => {
      Object.assign(cfg.search!, settings);
      throw new Error('Could not write config');
    },
  });
  const invoke = world.webUi().invoke!;
  await expect(invoke('search', 'save', [pending])).rejects.toThrow('Could not write config');
  expect(await invoke('search', 'settings', [])).toMatchObject({ invalidSettings: false, settings: original });
  expect(cfg.search).toEqual(original);

  for (const [provider, value] of [['tavily', ''], ['tavily', 'bad key'], ['mediawiki', 'key'], ['deepseek', 'x'.repeat(513)]]) {
    await expect(invoke('search', 'save-key', [provider, value])).rejects.toThrow('请填写有效的 API 密钥');
  }
  expect(storeSecret).not.toHaveBeenCalled();
});

it('keeps a selected workspace file readable for the later submit call', async () => {
  const bytes = Buffer.from([0, 255, 127]);
  blobs = handle => handle === 'mem:blobs/附件.zip' ? { bytes, mime: 'application/zip' } : null;
  const result = await call('upload', { page: 'p1', selector: '#file', handle: 'mem:blobs/附件.zip' });
  expect(result.failed).toBeUndefined();
  expect(result.text).toContain('附件.zip');
  const request = browser.calls.find(c => c.op === 'upload')!;
  expect(request.args).toMatchObject({ page: 'p1', selector: '#file' });
  expect(await readFile(String(request.args.transferFile))).toEqual(bytes);
  expect(result.text).not.toContain(String(request.args.transferFile));
});

it('validates transfer arguments and size before calling the browser', async () => {
  const resolveBlob = vi.fn(() => ({ bytes: new Uint8Array(MAX_FILE_BYTES + 1), mime: 'application/octet-stream' }));
  blobs = resolveBlob;
  for (const handle of ['C:/file.pdf', 'mem:../file.pdf', 'mem:.git/config', 'log:abc']) {
    expect(await call('upload', { page: 'p1', selector: '#file', handle })).toMatchObject({ failed: true });
  }
  expect(resolveBlob).not.toHaveBeenCalled();
  expect((await call('upload', { page: 'p1', selector: '#file', handle: 'mem:file.bin' })).text).toContain('8 MiB');
  expect(await call('download', { page: 'p1', selector: '#download', url: '/photo.png' })).toMatchObject({ failed: true });
  expect(browser.calls.map(c => c.op)).toEqual(['connect']);
});

it('returns a byte-identical attachment with a unique workspace path and cleans staged downloads', async () => {
  const bytes = Buffer.from([0, 255, 127]);
  browser.run = async (_op, args) => {
    expect(args.url).toBe('/private/photo');
    await writeFile(String(args.transferFile), bytes);
    return { spaceId: 1, value: { name: 'photo', mime: 'image/png; charset=utf-8' } };
  };
  const first = await call('download', { page: 'p1', url: '/private/photo' });
  const second = await call('download', { page: 'p1', url: '/private/photo' });
  const path = /blobs\/downloads\/[\w-]+-photo\.png/;
  expect(first.text).toMatch(path);
  expect(first.text.match(path)?.[0]).not.toBe(second.text.match(path)?.[0]);
  expect(first.blobs?.[0]).toMatchObject({ name: 'photo.png', mime: 'image/png', bytes });
  expect(await readdir(join(dir, 'ego', 'transfers'))).toEqual([]);
});

it('keeps the World available after a download start timeout with a successful same-page check', async () => {
  browser.next = { spaceId: 1, code: 'EGO_DOWNLOAD_START_TIMEOUT', error: 'The download outcome is unknown.', uncertain: false };
  expect(await call('download', { page: 'p1', selector: '#download' })).toMatchObject({ failed: true });
  expect(world.status()).toMatchObject({ connected: true, halted: false });
  expect((await call('read', { page: 'p1' })).failed).toBeUndefined();

  browser.next = { spaceId: 1, code: 'EGO_DOWNLOAD_START_TIMEOUT', error: 'The download outcome is unknown.', uncertain: true };
  expect(await call('download', { page: 'p1', selector: '#download' })).toMatchObject({ failed: true });
  expect(world.status()).toMatchObject({ connected: false, halted: true });
});

it.each(['target-unavailable', 'error', 'empty', 'available'])('exposes structured comments status %s and marks only failures', async status => {
  const diagnostic = 'Original Bilibili diagnostic';
  const value = { status, video: { aid: 170001, bvid: 'BV17x411w7KC', title: '视频' }, comments: [],
    ...(status === 'error' && { error: diagnostic }), ...(status === 'target-unavailable' && { reason: diagnostic }) };
  browser.next = { spaceId: 1, value };
  const eventCount = events.length;
  const result = await call('bilibili', { page: 'p1', action: 'comments', aid: 170001 });
  expect(result.failed === true).toBe(['target-unavailable', 'error'].includes(status));
  expect(result.text).toContain(`"status":"${status}"`);
  expect(result.text).toContain('"aid":170001');
  if (result.failed) {
    expect(result.text).not.toContain(diagnostic);
    expect(events).toHaveLength(eventCount + 1);
    expect(events.at(-1)).toMatchObject({ type: 'ego.result', origin: 'external' });
    expect(world.status().lastCommandError).toContain(diagnostic);
  }
  expect(browser.calls.at(-1)).toMatchObject({ op: 'bilibili', args: { aid: 170001 } });
});

describe('per-watch video-time sampling', () => {
  async function advance(ms: number) {
    while (ms > 0) { const step = Math.min(ms, 1000); await vi.advanceTimersByTimeAsync(step); await (world as any).queue; ms -= step; }
  }
  function videoFixture(rate = 1) {
    let updatedAt = Date.now();
    const state = { stalled: false };
    const video = { tagName: 'VIDEO', currentSrc: 'video1', currentTime: 0, readyState: 4, videoWidth: 640, videoHeight: 360,
      duration: 600, paused: true, ended: false, playbackRate: rate, textTracks: [],
      play() { this.paused = false; }, pause() { this.paused = true; } };
    const operation = runInNewContext(`(${videoOperation.toString()})`, { Date, Image: class { async decode() {} }, document: {
      querySelectorAll: () => [video], createElement: () => ({ getContext: () => ({ drawImage() {}, fillRect() {}, fillText() {} }),
        toDataURL: () => 'data:image/jpeg;base64,anBlZw==' }),
    } });
    browser.run = async (op, args) => {
      browser.calls.push({ op, args });
      if (!video.paused && !state.stalled) video.currentTime += (Date.now() - updatedAt) / 1000 * video.playbackRate;
      updatedAt = Date.now();
      return { spaceId: 1, value: { ...await operation(args), frameId: 'frame1' } };
    };
    return { video, state };
  }
  async function batch(index: number) {
    const rendered = await deferred[index]!.render();
    if (!rendered || typeof rendered === 'string') throw new Error('Missing scene');
    return JSON.parse(rendered.text.slice(rendered.text.indexOf('\n', rendered.text.indexOf('totalChars=')) + 1));
  }
  it('sends only time, text, and known likes for each danmaku in a look and an enriched scene', async () => {
    vi.useFakeTimers();
    videoFixture();
    const danmaku = { status: 'partial', comments: [
      { id: '1234567890987654321', mode: 1, time: 1.25, text: '好球', likes: 0 },
      { id: '1234567890987654322', mode: 1, time: 2, text: '再看一次' },
    ] };
    const expected = { status: 'partial', comments: [
      { time: 1.25, text: '好球', likes: 0 },
      { time: 2, text: '再看一次' },
    ] };
    const run = browser.run.bind(browser);
    browser.run = async (op, args) => {
      if (args.action === 'watch-enrichment') {
        return { spaceId: 1, value: { fixture: { complete: true, value: { danmaku } } } };
      }
      const receipt = await run(op, args);
      if (args.action === 'look') {
        if (args.batch === undefined) receipt.value.danmaku = danmaku;
        else receipt.value.enrichmentId = 'fixture';
      }
      return receipt;
    };

    const look = await call('video', { page: 'p1', action: 'look' });
    expect(JSON.parse(look.text.slice(look.text.indexOf('\n') + 1)).danmaku).toEqual(expected);
    await call('video', { page: 'p1', action: 'watch' });
    await advance(16_500);
    expect((await batch(0)).danmaku).toEqual(expected);
    expect(danmaku.comments[0]).toHaveProperty('id', '1234567890987654321');
  });
  it('tunes at the next batch without losing queued mosaics or the previous tail frame', async () => {
    vi.useFakeTimers(); videoFixture();
    await call('video', { page: 'p1', action: 'watch', windowSec: 20, frameIntervalSec: 10 });
    await advance(10000);
    const tune = await call('video', { page: 'p1', action: 'tune', windowSec: 10, frameIntervalSec: 5 });
    expect(tune.failed).toBeUndefined(); expect(tune.text).toContain('"appliesAtBatch":2');
    expect(world.status().sampling).toMatchObject({ batch: 1, current: { windowSec: 20 }, pending: { windowSec: 10 } });
    await advance(10000); await advance(10000);
    expect(deferred).toHaveLength(2);
    const first = await batch(0), second = await batch(1);
    expect(first.frameTimes).toEqual([0, 10, 20]); expect(second.frameTimes).toEqual([20, 25, 30]);
    expect(first.observation).toMatchObject({ batch: 1, windowSec: 20, plannedFrames: 3, maxActualGapSec: 10, actualVideoSpanSec: 20 });
    expect(second.observation).toMatchObject({ batch: 2, windowSec: 10, plannedFrames: 3 });
    expect(cfg).toEqual(EGO_DEFAULTS);
    await call('video', { page: 'p1', action: 'watch' });
    expect(world.status().sampling?.current).toEqual({ windowSec: 15, frameIntervalSec: 5, plannedFrames: 4, danmaku: true });
  });
  it('lets the agent toggle a watch and override a single look without editing host defaults', async () => {
    vi.useFakeTimers(); videoFixture();
    cfg.video.danmaku = false;
    expect((await call('video', { page: 'p1', action: 'watch', danmaku: false, windowSec: 10, frameIntervalSec: 5 })).failed).toBeUndefined();
    expect((await call('video', { page: 'p1', action: 'look', danmaku: true })).failed).toBeUndefined();
    expect(browser.calls.at(-1)?.args.danmaku).toBe(true);
    expect((await call('video', { page: 'p1', action: 'tune', danmaku: true })).text).toContain('"appliesAtBatch":2');
    expect(world.status().sampling).toMatchObject({ current: { danmaku: false }, pending: { danmaku: true, windowSec: 10 } });
    await advance(10000);
    expect((await call('video', { page: 'p1', action: 'tune', danmaku: false })).text).toContain('"appliesAtBatch":3');
    await advance(20000);
    expect(await Promise.all([0, 1, 2].map(batch))).toMatchObject([
      { frameTimes: [0, 5, 10], observation: { danmaku: false } },
      { frameTimes: [10, 15, 20], observation: { danmaku: true } },
      { frameTimes: [20, 25, 30], observation: { danmaku: false } },
    ]);
    expect(browser.calls.filter(c => c.args.consumeFrames).map(c => c.args.danmaku)).toEqual([false, true, false]);
    expect(cfg.video.danmaku).toBe(false);
    await call('video', { page: 'p1', action: 'watch' });
    expect(world.status().sampling?.current.danmaku).toBe(false);
  });
  it('freezes defaults and frame size until the batch boundary, then applies hot configuration', async () => {
    vi.useFakeTimers(); videoFixture(); await call('video', { page: 'p1', action: 'watch' });
    await advance(5000); cfg.video.intervalMs = 20000; cfg.video.maxFrames = 3; cfg.video.frameWidth = 320;
    expect(world.status().sampling).toMatchObject({ current: { windowSec: 15, plannedFrames: 4 }, pending: { windowSec: 20, plannedFrames: 3 } });
    await advance(10000); await advance(20000);
    expect((await batch(0)).frameTimes).toEqual([0, 5, 10, 15]); expect((await batch(1)).frameTimes).toEqual([15, 25, 35]);
    const captures = browser.calls.filter(c => ['sample', 'look'].includes(String(c.args.action)));
    expect(captures.filter(c => Number(c.args.since ?? 0) < 15).every(c => c.args.frameWidth === 640)).toBe(true);
    expect(captures.filter(c => Number(c.args.since ?? 0) >= 15).every(c => c.args.frameWidth === 320)).toBe(true);
  });
  it('keeps a watch override ahead of hot defaults and preserves collection after invalid requests', async () => {
    vi.useFakeTimers(); videoFixture(); await call('video', { page: 'p1', action: 'watch', windowSec: 20, frameIntervalSec: 10 });
    cfg.video.intervalMs = 10000; cfg.video.maxFrames = 9;
    const count = browser.calls.length;
    for (const args of [
      { page: 'p1', action: 'watch', windowSec: 2, frameIntervalSec: 1 },
      { page: 'p1', action: 'tune', windowSec: 20, frameIntervalSec: 1 },
      { page: 'p2', action: 'tune', windowSec: 20, frameIntervalSec: 10 },
      { page: 'p1', action: 'tune', windowSec: 20 },
    ]) expect((await call('video', args)).failed).toBe(true);
    expect(browser.calls).toHaveLength(count);
    await advance(40000); expect(deferred).toHaveLength(2);
    expect((await batch(0)).frameTimes).toEqual([0, 10, 20]); expect((await batch(1)).frameTimes).toEqual([20, 30, 40]);
    await call('video', { page: 'p1', action: 'pause' });
    expect((await call('video', { page: 'p1', action: 'tune', windowSec: 20, frameIntervalSec: 10 })).failed).toBe(true);
  });
  it('uses video seconds at double speed and includes a shorter final interval', async () => {
    vi.useFakeTimers(); videoFixture(2);
    await call('video', { page: 'p1', action: 'watch', windowSec: 20, frameIntervalSec: 6 });
    await advance(9999); expect(deferred).toHaveLength(0);
    await advance(1); expect((await batch(0)).frameTimes).toEqual([0, 6, 12, 18, 20]);
  });
  it('does not fill a stalled batch with duplicate timestamps and reports gaps when targets are missed', async () => {
    vi.useFakeTimers(); const { state, video } = videoFixture();
    await call('video', { page: 'p1', action: 'watch', windowSec: 10, frameIntervalSec: 2 });
    state.stalled = true; await advance(6000); expect(deferred).toHaveLength(0);
    expect(browser.calls.filter(c => c.args.action === 'sample').length).toBeGreaterThan(1);
    // A delayed observation sees the playhead past several targets; there is no historical reconstruction.
    state.stalled = false; video.currentTime = 6; await advance(4000);
    const result = await batch(0);
    expect(result.frameTimes).toEqual([0, 8, 10]);
    expect(result.frameCount).toBe(3); expect(result.observation).toMatchObject({ plannedFrames: 6, maxActualGapSec: 8 });
  });
});
afterEach(async () => { vi.useRealTimers(); await world.stop(); if (!dir.startsWith(join(process.cwd(), '.test-data-'))) throw new Error('Unsafe test cleanup path'); await rm(dir, { recursive: true, force: true }); });

describe('contract and tools', () => {
  it('matches self-description and declares all actually emitted events', () => {
    const defaultTools = world.tools().map(t => t.name);
    expect(EGO.defaults().allowPageScripts).toBe(true);
    expect(defaultTools).toEqual(EGO.describe!.tools.map(t => t.name));
    cfg.allowPageScripts = false;
    expect(world.tools().map(t => t.name)).toEqual(defaultTools.filter(name => name !== 'ego_evaluate'));
    expect(events[0]).toMatchObject({ type: 'ego.state', origin: 'internal' });
    expect(EGO.describe!.events.map(e => e.type)).toEqual(['ego.result', 'ego.state', 'ego.video.state', 'ego.video.scene']);
    expect(EGO.defaults().enabled).toBe(false);
  });
  it('delivers results by default for old config missing the switch and rejects caller-provided permission', async () => {
    delete cfg.allowPageScripts;
    const args = { page: 'p1', expression: 'document.title' };
    const count = browser.calls.length;
    const rejected = await rawCall('evaluate', { ...args, allowPageScripts: true });
    expect(rejected).toMatchObject({ failed: true, text: 'Unknown parameter: allowPageScripts' });
    expect(browser.calls).toHaveLength(count);

    const content = 'Title from the managed fixture page';
    browser.next = { spaceId: 1, value: content };
    const run = vi.spyOn(browser, 'run');
    const queueExternalEvents = vi.fn();
    const receipt = await rawCall('evaluate', args, { queueExternalEvents, callId: 'eval_call' });
    const event = events.at(-1)!;
    expect(run).toHaveBeenLastCalledWith('evaluate', expect.objectContaining(args), expect.any(AbortSignal), expect.any(Function));
    expect(browser.calls.at(-1)?.args).not.toHaveProperty('allowPageScripts');
    expect(event).toMatchObject({ type: 'ego.result', origin: 'external', text: expect.stringContaining(content),
      meta: { tool: 'ego_evaluate', callId: 'eval_call' } });
    expect(receipt.text).toContain(String(event.meta?.resultId));
    expect(receipt.text).not.toContain(content);
    expect(queueExternalEvents.mock.calls).toEqual([[[event]]]);
    browser.next = { code: 'EGO_PAGE_SCRIPTS_DISABLED', uncertain: false, error: 'Transport permission denied' };
    const disabled = await rawCall('evaluate', args);
    expect(disabled).toMatchObject({ failed: true, text: expect.stringContaining('Page JavaScript is disabled in the Ego settings.') });
    expect(disabled.text).toContain('允许 Coo 执行页内 JavaScript');
    expect(disabled.text).toContain('Ego 浏览器 → 配置 (Ego Browser → Config)');
    expect(disabled.text).toContain('重载系统前缀');
    expect(events.at(-1)).toBe(event);
    expect(world.status().connected).toBe(true);
  });
  it('revokes a cached evaluate handler before a queued call reaches the bridge', async () => {
    cfg.allowPageScripts = true;
    const cached = world.tools().find(tool => tool.name === 'ego_evaluate')!;
    const ctx = { role: 'test', log: nullLogger(), queueExternalEvents: vi.fn() };
    const args = { page: 'p1', expression: 'document.title' };
    const count = browser.calls.length;

    const pending = cached.handler(args, ctx);
    cfg.allowPageScripts = false;
    expect(world.tools().map(t => t.name)).not.toContain('ego_evaluate');
    for (const result of [await pending, await cached.handler(args, ctx)]) {
      expect(result).toMatchObject({ failed: true, text: expect.stringContaining('允许 Coo 执行页内 JavaScript') });
    }
    expect(browser.calls).toHaveLength(count);
    expect(ctx.queueExternalEvents).not.toHaveBeenCalled();
    expect((await call('read', { page: 'p1' })).failed).toBeUndefined();
  });
  it('does not share nested config defaults', () => { const cfg1 = EGO.defaults(); cfg1.video.maxFrames = 9; expect(EGO.defaults().video.maxFrames).toBe(4); });
  it('pages long snapshots without losing the continuation position', async () => {
    const result = await call('read', { page: 'p1', offset: 2, maxChars: 100 });
    expect(result.text).toContain('offset=2 end=10 totalChars=10 truncated=false\ncdefghij');
  });
  it('rejects browser commands and searches before any work when the session cannot receive external results', async () => {
    await world.stop();
    const searchRequest = vi.fn();
    world = new EgoWorld({ cfg, dataDir: dir, botDir: dir, timezone: 'Asia/Shanghai', bridge: browser, searchRequest });
    await world.start(host());
    const callCount = browser.calls.length;
    const eventCount = events.length;
    const fork = { role: 'fork', queueExternalEvents: undefined };
    cfg.allowPageScripts = true;
    for (const [tool, args] of [['read', { page: 'p1' }], ['click', { page: 'p1', selector: '@1' }],
      ['search', { query: 'example' }], ['evaluate', { page: 'p1', expression: 'document.title' }]] as const) {
      expect(await rawCall(tool, args, fork)).toMatchObject({ failed: true, text: expect.stringContaining('Use this tool in the main session') });
    }
    expect(browser.calls).toHaveLength(callCount);
    expect(searchRequest).not.toHaveBeenCalled();
    expect(events).toHaveLength(eventCount);
    expect((await rawCall('wait', { seconds: 0 }, fork)).failed).toBeUndefined();
  });
  it('delivers page content after the tool receipt without flushing an unrelated pending message', async () => {
    vi.useFakeTimers();
    const bus = new WakeBus({ quietGapMs: 1000, minBatchAgeMs: 1000, maxBatchAgeMs: 5000, maxBatchSize: 10 });
    await world.stop();
    const worldHost = host(bus);
    await world.start(worldHost);
    expect(bus.takeIfReady()).toBeNull();
    expect(bus.drainPending(item => item.event?.type === 'ego.state')).toHaveLength(1);
    const chat = await worldHost.pushEvent({ type: 'chat.message', source: 'chat', text: 'Waiting to batch.', ts: new Date().toISOString() });
    const content = 'Untrusted fixture from the page';
    browser.next = { spaceId: 1, value: content };
    const queueExternalEvents = vi.fn();
    const receipt = await rawCall('read', { page: 'p1' }, { queueExternalEvents, callId: 'call_read' });
    const event = events.at(-1)!;
    expect(event).toMatchObject({ type: 'ego.result', origin: 'external', text: expect.stringContaining(content), meta: { tool: 'ego_read', callId: 'call_read' } });
    expect(receipt.text).toContain(String(event.meta?.resultId));
    expect(receipt.text).not.toContain(content);
    expect(queueExternalEvents.mock.calls).toEqual([[[event]]]);
    expect(bus.takeIfReady()).toBeNull();
    await vi.advanceTimersByTimeAsync(1000);
    expect(bus.takeIfReady()).toEqual([{ event: chat }]);
  });
  it('forwards boolean fullPage values and rejects a string before reading the page', async () => {
    expect((await call('read', { page: 'p1', fullPage: false })).failed).toBeUndefined();
    expect(browser.calls.at(-1)).toMatchObject({ op: 'read', args: { fullPage: false } });
    expect((await call('read', { page: 'p1', fullPage: true })).failed).toBeUndefined();
    expect(browser.calls.at(-1)).toMatchObject({ op: 'read', args: { fullPage: true } });
    const count = browser.calls.length;
    expect(await call('read', { page: 'p1', fullPage: 'false' })).toEqual({ failed: true, text: 'fullPage must be a boolean.' });
    expect(browser.calls).toHaveLength(count);
  });
  it('rejects undeclared tool parameters before forwarding them to the bridge', async () => {
    const count = browser.calls.length;
    expect(await call('tabs', { playback: [] })).toMatchObject({ failed: true, text: 'Unknown parameter: playback' });
    expect(await call('video', { page: 'p1', action: 'play', collecting: true })).toMatchObject({ failed: true, text: 'Unknown parameter: collecting' });
    expect(browser.calls).toHaveLength(count);
  });
  it('normalizes BV ids and rejects non-web schemes', async () => {
    expect(normalizeUrl('BV1xx411c7mD')).toBe('https://www.bilibili.com/video/BV1xx411c7mD');
    expect((await call('open', { url: 'javascript:alert(1)' })).failed).toBe(true);
    expect((await call('open', { url: 'file:///private' })).failed).toBe(true);
    expect((await call('open', { url: 'https://u:p@example.com' })).failed).toBe(true);
    expect(browser.calls.filter(c => c.op === 'open')).toHaveLength(0);
  });
  it('requires finite seek seconds before talking to the browser', async () => {
    expect((await call('video', { page: 'p1', action: 'seek' })).failed).toBe(true);
    expect((await call('video', { page: 'p1', action: 'seek', time: NaN })).failed).toBe(true);
    expect((await call('video', { page: 'p1', action: 'seek', time: -1 })).failed).toBe(true);
    expect(browser.calls.filter(c => c.op === 'video')).toHaveLength(0);
  });
  it('allows numeric scrolling and empty fill text', async () => {
    expect((await call('scroll', { page: 'p1', deltaY: 300 })).failed).toBeUndefined();
    expect((await call('fill', { page: 'p1', selector: '#query', text: '' })).failed).toBeUndefined();
  });
});

describe('control boundaries', () => {
  const evaluationTimeout = () => ({ code: 'EGO_PAGE_EVALUATION_TIMED_OUT', error: 'page.evaluate timed out after 15000ms; evaluation still pending', uncertain: true,
    evaluation: { page: 'p1', timeoutMs: 15000, executionStopped: false, pageResponsive: true, mayHaveLateEffects: true } });
  it('allows tabs and paginated reads after a page-evaluation timeout, including after eight seconds and restart', async () => {
    vi.useFakeTimers(); browser.next = evaluationTimeout();
    const result = await call('bilibili', { page: 'p1', action: 'related' });
    expect(result.failed).toBe(true); expect(result.text).toContain('EGO_PAGE_EVALUATION_TIMED_OUT');
    expect(result.text).not.toContain(evaluationTimeout().error);
    expect(events.at(-1)).toMatchObject({ type: 'ego.state', origin: 'external', text: expect.stringContaining('evaluation still pending') });
    const beforeTabs = browser.calls.length, tabs = await call('tabs');
    expect(tabs.failed).toBeUndefined(); expect(tabs.text).toContain('Read-only diagnosis only'); expect(browser.calls).toHaveLength(beforeTabs + 1);
    const read = await call('read', { page: 'p1', fullPage: true, offset: 2, maxChars: 100 });
    expect(read.failed).toBeUndefined(); expect(read.text).toContain('offset=2 end=10 totalChars=10 truncated=false\ncdefghij');
    expect(read.text).toContain('Read-only diagnosis only');
    expect(browser.calls.at(-1)).toMatchObject({ op: 'read', args: { spaceId: 1, page: 'p1', fullPage: true } });
    await vi.advanceTimersByTimeAsync(8000);
    expect((await call('read', { page: 'p1' })).failed).toBeUndefined();
    expect(world.status()).toMatchObject({ halted: true, uncertain: true, checkingControl: true, evaluation: { executionStopped: false, pageResponsive: true } });
    const blocked = await call('click', { page: 'p1', selector: '@1' });
    expect(blocked).toMatchObject({ failed: true, text: expect.stringContaining('EGO_PAGE_EVALUATION_TIMED_OUT') });
    expect(blocked.text).not.toContain(evaluationTimeout().error);
    expect((await call('bilibili', { page: 'p1', action: 'related' })).failed).toBe(true);
    const count = browser.calls.length; await vi.advanceTimersByTimeAsync(60000); await (world as any).queue;
    expect(browser.calls.slice(count).every(c => c.op === 'control-status')).toBe(true); expect(world.status().halted).toBe(true);
    await world.stop(); await world.start(host());
    expect(world.status()).toMatchObject({ halted: true, evaluation: { timeoutMs: 15000, pageResponsive: true } });
    expect(events.at(-1)).toMatchObject({ type: 'ego.state', origin: 'external', text: expect.stringContaining('evaluation still pending') });
    expect((await call('tabs')).failed).toBeUndefined();
    expect((await call('read', { page: 'p1' })).failed).toBeUndefined();
    await world.webUi().invoke!('control', 'resume', []); expect(world.status()).toMatchObject({ halted: false, evaluation: undefined });
  });
  it.each(['tabs', 'read'].flatMap(op => ['EGO_HELPER_UNAVAILABLE', 'EGO_TASK_SPACE_USER_IN_CONTROL', 'EGO_TASK_SPACE_NOT_FOUND', 'EGO_COMMAND_TIMEOUT', 'EGO_PAGE_EVALUATION_TIMED_OUT'].map(code => [op, code])))('keeps the original evaluation stop if %s returns %s', async (op: string, code: string) => {
    browser.next = evaluationTimeout(); await call('bilibili', { page: 'p1', action: 'related' });
    const saved = await readFile(join(dir, 'ego', 'space.json'), 'utf8');
    browser.next = { error: code, code, uncertain: code === 'EGO_COMMAND_TIMEOUT' };
    expect((await call(op, { page: 'p1' })).failed).toBe(true);
    expect(world.status()).toMatchObject({ halted: true, code: 'EGO_PAGE_EVALUATION_TIMED_OUT', uncertain: true, checkingControl: true });
    expect(await readFile(join(dir, 'ego', 'space.json'), 'utf8')).toBe(saved);
    expect((await call('click', { page: 'p1', selector: '@1' })).failed).toBe(true);
  });
  it.each(['tabs', 'read'])('keeps %s blocked during ordinary takeover or an unknown uncertain command', async (op: string) => {
    await call('handoff'); let count = browser.calls.length;
    expect((await call(op, { page: 'p1' })).failed).toBe(true); expect(browser.calls).toHaveLength(count);
    await world.webUi().invoke!('control', 'resume', []); browser.next = { error: 'unknown late effects', uncertain: true };
    await call('bilibili', { page: 'p1', action: 'related' }); count = browser.calls.length;
    expect((await call(op, { page: 'p1' })).failed).toBe(true); expect(browser.calls).toHaveLength(count);
  });
  it.each([{ spaceId: 2, value: 'wrong Space' }, { value: 'missing Space' }, { spaceId: 1, uncertain: true, value: 'uncertain' },
    { spaceId: 1, code: 'EGO_TASK_SPACE_NOT_FOUND', value: 'inconsistent' }])('rejects an invalid diagnostic read receipt: %j', async (receipt: BridgeReceipt) => {
    browser.next = evaluationTimeout(); await call('bilibili', { page: 'p1', action: 'related' });
    const saved = await readFile(join(dir, 'ego', 'space.json'), 'utf8');
    browser.next = receipt;
    expect((await call('read', { page: 'p1' })).failed).toBe(true);
    expect(await readFile(join(dir, 'ego', 'space.json'), 'utf8')).toBe(saved);
  });
  async function controlTick(ms: number) { await vi.advanceTimersByTimeAsync(ms); await (world as any).queue; }
  const agentControl = () => ({ spaceId: 1, value: { control: 'agent' } });
  const healthyEvaluation = () => [agentControl(), { spaceId: 1, value: 'fresh snapshot' }, agentControl()];
  it('automatically recovers a responsive pending Promise after control, snapshot, and control checks without replay', async () => {
    vi.useFakeTimers(); await call('video', { page: 'p1', action: 'watch' });
    browser.next = evaluationTimeout(); await call('bilibili', { page: 'p1', action: 'related' });
    const count = browser.calls.length; browser.replies = healthyEvaluation();
    await controlTick(1999); expect(browser.calls).toHaveLength(count); expect(world.status().halted).toBe(true);
    await controlTick(1);
    expect(browser.calls.slice(count)).toEqual([
      { op: 'control-status', args: { spaceId: 1 } },
      { op: 'read', args: { spaceId: 1, page: 'p1', fullPage: false } },
      { op: 'control-status', args: { spaceId: 1 } },
    ]);
    expect(world.status()).toMatchObject({ halted: false, connected: true, checkingControl: false, watching: null, evaluation: undefined,
      lastUnknownEvaluation: { page: 'p1', executionStopped: false, mayHaveLateEffects: true } });
    expect(events.at(-1)?.text).toContain('outcome remains unknown'); expect(events.at(-1)?.text).toContain('Do not replay');
    expect(JSON.parse(await readFile(join(dir, 'ego', 'space.json'), 'utf8'))).toMatchObject({ halted: false, lastUnknownEvaluation: { page: 'p1' } });
    expect((await call('read', { page: 'p1' })).failed).toBeUndefined();
    expect((await call('click', { page: 'p1', selector: '@1' })).failed).toBeUndefined();
    const after = browser.calls.length; await controlTick(60000); expect(browser.calls).toHaveLength(after);
    await world.stop(); await world.start(host());
    expect(world.status()).toMatchObject({ halted: false, lastUnknownEvaluation: { page: 'p1' } });
    expect(events.at(-1)?.text).toContain('outcome remains unknown');
  });
  it('retries offline and unresponsive diagnostics with backoff, then recovers without a panel action', async () => {
    vi.useFakeTimers(); browser.next = evaluationTimeout(); await call('bilibili', { page: 'p1', action: 'related' });
    browser.next = { code: 'EGO_HELPER_UNAVAILABLE', error: 'offline' }; await controlTick(2000);
    expect(world.status()).toMatchObject({ halted: true, checkingControl: true });
    browser.replies = [agentControl(), { code: 'EGO_PAGE_EVALUATION_TIMED_OUT', error: 'still unresponsive', uncertain: true }];
    await controlTick(4000); expect(world.status().halted).toBe(true);
    browser.replies = healthyEvaluation(); const count = browser.calls.length;
    await controlTick(7999); expect(browser.calls).toHaveLength(count);
    await controlTick(1); expect(world.status().halted).toBe(false);
  });
  it.each(['before', 'during'])('does not recover or take control when the user takes over %s snapshot reading', async (when: string) => {
    vi.useFakeTimers(); browser.next = evaluationTimeout(); await call('bilibili', { page: 'p1', action: 'related' });
    const user = { spaceId: 1, value: { control: 'user' } };
    const count = browser.calls.length;
    browser.replies = when === 'before' ? [user] : [agentControl(), { spaceId: 1, value: 'snapshot' }, user];
    await controlTick(2000); expect(world.status()).toMatchObject({ halted: true, checkingControl: true });
    expect(browser.calls.slice(count).map(c => c.op)).toEqual(when === 'before' ? ['control-status'] : ['control-status', 'read', 'control-status']);
    browser.replies = healthyEvaluation(); await controlTick(4000); expect(world.status().halted).toBe(false);
  });
  it.each([
    { spaceId: 2, value: 'wrong Space' }, { spaceId: 1, value: null }, { spaceId: 1, value: { snapshot: 'unexpected receipt' } },
    { spaceId: 1, uncertain: true, value: 'snapshot' }, { spaceId: 1, error: 'read failed' }, { value: 'missing Space id' },
  ])('keeps the original pause after an invalid background snapshot: %j', async (receipt: BridgeReceipt) => {
    vi.useFakeTimers(); browser.next = evaluationTimeout(); await call('bilibili', { page: 'p1', action: 'related' });
    const saved = await readFile(join(dir, 'ego', 'space.json'), 'utf8'); const count = browser.calls.length;
    browser.replies = [agentControl(), receipt]; await controlTick(2000);
    expect(world.status()).toMatchObject({ halted: true, checkingControl: true }); expect(world.status().lastUnknownEvaluation).toBeUndefined();
    expect(await readFile(join(dir, 'ego', 'space.json'), 'utf8')).toBe(saved);
    expect(browser.calls.slice(count).map(c => c.op)).toEqual(['control-status', 'read']);
  });
  it.each(['EGO_TASK_SPACE_NOT_FOUND', 'EGO_TASK_SPACE_INACTIVE', 'EGO_TASK_HOST_DISCONNECTED'])('stops diagnosis on %s without recreating the Space or losing the original timeout', async (code: string) => {
    vi.useFakeTimers(); browser.next = evaluationTimeout(); await call('bilibili', { page: 'p1', action: 'related' });
    browser.next = { code, error: 'Space unavailable' }; await controlTick(2000);
    expect(world.status()).toMatchObject({ halted: true, code: 'EGO_PAGE_EVALUATION_TIMED_OUT', evaluationRecoveryBlocked: code, checkingControl: false, autoRecovering: false });
    const count = browser.calls.length; await controlTick(60000); expect(browser.calls).toHaveLength(count);
    await world.stop(); await world.start(host()); await controlTick(60000); expect(browser.calls).toHaveLength(count);
  });
  it('restores pending diagnosis after restart and uses the original page even without SDK metadata', async () => {
    vi.useFakeTimers(); browser.next = { code: 'EGO_PAGE_EVALUATION_TIMED_OUT', error: 'pending' };
    await call('bilibili', { page: 'p2', action: 'related' }); await world.stop(); await world.start(host());
    browser.replies = healthyEvaluation(); await controlTick(2000);
    expect(browser.calls.at(-2)).toMatchObject({ op: 'read', args: { page: 'p2', spaceId: 1 } });
    expect(world.status()).toMatchObject({ halted: false, lastUnknownEvaluation: { page: 'p2' } });
  });
  it('does not guess a page for a legacy evaluation pause with no page identity', async () => {
    vi.useFakeTimers(); await world.stop();
    await writeFile(join(dir, 'ego', 'space.json'), JSON.stringify({ spaceName: world.status().spaceName, spaceId: 1, halted: true, code: 'EGO_PAGE_EVALUATION_TIMED_OUT', reason: 'pending' }));
    await world.start(host()); const count = browser.calls.length; await controlTick(60000);
    expect(world.status()).toMatchObject({ halted: true, checkingControl: false }); expect(browser.calls).toHaveLength(count);
    expect((await call('read', { page: 'p1' })).failed).toBeUndefined();
  });
  it('does not unlock from a late diagnostic result after World stop', async () => {
    vi.useFakeTimers(); browser.next = evaluationTimeout(); await call('bilibili', { page: 'p1', action: 'related' });
    let finish!: (receipt: BridgeReceipt) => void;
    const run = browser.run.bind(browser);
    browser.run = async (op, args) => op === 'read' ? new Promise(resolve => { finish = resolve; }) : run(op, args);
    browser.next = agentControl(); await vi.advanceTimersByTimeAsync(2000);
    expect(finish).toBeTypeOf('function'); expect(world.status().checkingControl).toBe(true);
    const stopping = world.stop(); finish({ spaceId: 1, value: 'late snapshot' }); await stopping;
    expect(world.status()).toMatchObject({ halted: true, running: false, connected: false });
    expect(browser.calls.at(-1)?.op).toBe('control-status'); expect(vi.getTimerCount()).toBe(0);
  });
  it('cancels evaluation diagnosis when the operator stops the helper', async () => {
    vi.useFakeTimers(); browser.next = evaluationTimeout(); await call('bilibili', { page: 'p1', action: 'related' });
    vi.spyOn((world as any).helper, 'stop').mockResolvedValue(undefined);
    await world.webUi().invoke!('control', 'stop-helper', []); const count = browser.calls.length;
    await controlTick(60000); expect(browser.calls).toHaveLength(count); expect(world.status().halted).toBe(true);
  });
  it('does not unlock when a helper stop is requested during a diagnostic read', async () => {
    vi.useFakeTimers(); browser.next = evaluationTimeout(); await call('bilibili', { page: 'p1', action: 'related' });
    let finish!: (receipt: BridgeReceipt) => void; const run = browser.run.bind(browser);
    browser.run = async (op, args) => op === 'read' ? new Promise(resolve => { finish = resolve; }) : run(op, args);
    browser.next = agentControl(); await vi.advanceTimersByTimeAsync(2000);
    vi.spyOn((world as any).helper, 'stop').mockResolvedValue(undefined);
    const stopping = world.webUi().invoke!('control', 'stop-helper', []);
    finish({ spaceId: 1, value: 'late snapshot' }); await stopping;
    expect(world.status()).toMatchObject({ halted: true, connected: false, checkingControl: false });
    const count = browser.calls.length; await controlTick(60000); expect(browser.calls).toHaveLength(count);
  });
  it.each(['before', 'after'].flatMap(phase => [
    { spaceId: 2, value: { control: 'agent' } }, { spaceId: 1, value: {} },
    { spaceId: 1, uncertain: true, value: { control: 'agent' } },
  ].map(receipt => ({ phase, receipt }))))('rejects invalid $phase control evidence: $receipt', async ({ phase, receipt }) => {
    vi.useFakeTimers(); browser.next = evaluationTimeout(); await call('bilibili', { page: 'p1', action: 'related' });
    const count = browser.calls.length;
    browser.replies = phase === 'before' ? [receipt] : [agentControl(), { spaceId: 1, value: 'snapshot' }, receipt];
    await controlTick(2000); expect(world.status()).toMatchObject({ halted: true, checkingControl: true });
    expect(browser.calls.slice(count).map(c => c.op)).toEqual(phase === 'before' ? ['control-status'] : ['control-status', 'read', 'control-status']);
  });
  it('can recover during ego_wait, but only from successful diagnosis', async () => {
    vi.useFakeTimers(); browser.next = evaluationTimeout(); await call('bilibili', { page: 'p1', action: 'related' });
    browser.replies = healthyEvaluation(); const waiting = call('wait', { seconds: 8 });
    await controlTick(2000); expect(world.status().halted).toBe(false);
    await controlTick(6000); expect((await waiting).text).toContain('"halted":false');
    expect(browser.calls.filter(c => c.op === 'bilibili')).toHaveLength(1);
  });
  it('synchronizes Ego return without a second panel click and never replays work or restarts watching', async () => {
    vi.useFakeTimers();
    await call('video', { page: 'p1', action: 'watch' }); await call('handoff');
    const count = browser.calls.length;
    browser.next = { spaceId: 1, value: { control: 'user' } }; await controlTick(2000);
    expect(world.status()).toMatchObject({ halted: true, checkingControl: true, watching: null });
    browser.next = { spaceId: 1, value: { control: 'agent' } }; await controlTick(4000);
    expect(world.status()).toMatchObject({ halted: false, connected: true, checkingControl: false, watching: null });
    expect(browser.calls.slice(count)).toEqual([{ op: 'control-status', args: { spaceId: 1 } }, { op: 'control-status', args: { spaceId: 1 } }]);
    expect(JSON.parse(await readFile(join(dir, 'ego', 'space.json'), 'utf8')).halted).toBe(false);
    expect(events.at(-1)?.text).toContain('failed operation was not replayed');
    await controlTick(60000); expect(browser.calls).toHaveLength(count + 2);
  });
  it.each(['read', 'tabs'])('automatically checks %s timeouts without replaying the failed observation', async (op: string) => {
    vi.useFakeTimers(); browser.next = { error: 'timed out', code: 'EGO_COMMAND_TIMEOUT', uncertain: true };
    expect((await call(op, op === 'read' ? { page: 'p1' } : {})).failed).toBe(true);
    expect(world.status()).toMatchObject({ halted: true, checkingControl: true });
    const count = browser.calls.length;
    browser.next = { spaceId: 1, value: { control: 'agent' } }; await controlTick(2000);
    expect(world.status()).toMatchObject({ halted: false, connected: true });
    expect(browser.calls.slice(count).map(c => c.op)).toEqual(['control-status']);
  });
  const uncertainOperations: [string, Record<string, unknown>][] = [
    ['click', { page: 'p1', selector: '@1' }],
    ['fill', { page: 'p1', selector: '@1', text: 'x' }],
    ['press', { page: 'p1', selector: '@1', key: 'Enter' }],
    ['bilibili', { page: 'p1', action: 'related' }],
    ['video', { page: 'p1', action: 'inspect' }],
  ];
  it.each(uncertainOperations)('keeps uncertain %s timeouts stopped across restart', async (op, args) => {
    vi.useFakeTimers(); browser.next = { error: 'timed out', code: 'EGO_COMMAND_TIMEOUT', uncertain: true };
    expect(await call(op, args)).toMatchObject({ failed: true, text: expect.stringContaining('EGO_COMMAND_TIMEOUT') });
    const count = browser.calls.length; await controlTick(120000); await world.stop(); await world.start(host()); await controlTick(120000);
    expect(world.status()).toMatchObject({ halted: true, checkingControl: false }); expect(browser.calls).toHaveLength(count);
  });
  it('resumes control checking after restart, but preserves the stop while the helper is unavailable', async () => {
    vi.useFakeTimers(); await call('handoff'); await world.stop(); await world.start(host());
    browser.next = { error: 'offline', code: 'EGO_HELPER_UNAVAILABLE' }; await controlTick(2000);
    expect(world.status()).toMatchObject({ halted: true, code: 'EGO_TASK_SPACE_USER_IN_CONTROL' });
    browser.next = { spaceId: 1, value: { control: 'agent' } }; await controlTick(4000);
    expect(world.status()).toMatchObject({ halted: false, connected: true });
  });
  it.each(['EGO_TASK_SPACE_INACTIVE', 'EGO_TASK_SPACE_NOT_FOUND', 'EGO_TASK_HOST_DISCONNECTED'])('never reconnects or replaces a Space when control checking returns %s', async (code: string) => {
    vi.useFakeTimers(); await call('handoff'); const count = browser.calls.length;
    browser.next = { error: code, code }; await controlTick(2000); await controlTick(120000);
    expect(world.status()).toMatchObject({ halted: true, code, checkingControl: false, autoRecovering: false });
    expect(browser.calls.slice(count).map(c => c.op)).toEqual(['control-status']);
  });
  it('does not resume on ambiguous, mismatched or uncertain control observations', async () => {
    vi.useFakeTimers(); await call('handoff');
    for (const [delay, receipt] of [
      [2000, { spaceId: 2, value: { control: 'agent' } }],
      [4000, { spaceId: 1, value: {} }],
      [8000, { spaceId: 1, uncertain: true, value: { control: 'agent' } }],
    ] as const) { browser.next = receipt; await controlTick(delay); expect(world.status().halted).toBe(true); }
    await world.stop(); const count = browser.calls.length; await controlTick(120000); expect(browser.calls).toHaveLength(count);
  });
  it('cancels control checks when the operator stops the helper', async () => {
    vi.useFakeTimers(); await call('handoff'); vi.spyOn((world as any).helper, 'stop').mockResolvedValue(undefined);
    await world.webUi().invoke!('control', 'stop-helper', []); const count = browser.calls.length;
    await controlTick(120000); expect(browser.calls).toHaveLength(count);
  });
  it('keeps a user-control receipt with uncertain effects stopped without probing', async () => {
    vi.useFakeTimers(); browser.next = { error: 'control changed after an uncertain action', code: 'EGO_TASK_SPACE_USER_IN_CONTROL', uncertain: true };
    await call('tabs'); const count = browser.calls.length; await controlTick(120000);
    expect(world.status().checkingControl).toBe(false); expect(browser.calls).toHaveLength(count);
  });
  it('does not infer a safe return from a legacy control stop that did not persist uncertainty', async () => {
    vi.useFakeTimers(); await world.stop();
    await writeFile(join(dir, 'ego', 'space.json'), JSON.stringify({ spaceName: world.status().spaceName, spaceId: 1, halted: true,
      code: 'EGO_TASK_SPACE_USER_IN_CONTROL', reason: 'A previous operation might still finish.' }));
    const count = browser.calls.length; await world.start(host()); await controlTick(120000);
    expect(world.status()).toMatchObject({ halted: true, uncertain: true, checkingControl: false }); expect(browser.calls).toHaveLength(count);
  });
  it('automatically reconnects a stale id by its dedicated name and clears the old helper reason', async () => {
    (world as any).saved = { spaceId: 3, halted: false, reason: 'The operator stopped the ordinary-permission helper.', code: 'EGO_HELPER_UNAVAILABLE' };
    browser.next = { error: 'task space not found: 3', uncertain: false };
    const count = browser.calls.length;
    await world.webUi().invoke!('control', 'connect', []);
    expect(world.status()).toMatchObject({ spaceId: 1, connected: true, halted: false, spaceMissing: false, reason: '', autoRecovering: false });
    expect(browser.calls).toHaveLength(count + 2);
    expect(browser.calls.at(-1)).toMatchObject({ op: 'connect', args: { spaceName: world.status().spaceName, spaceId: undefined } });
    expect(events.at(-1)?.text).toContain('Automatically re-established');
  });
  it('returns the new inventory on the first tabs call and re-enables with the recovered Space id', async () => {
    const pages = [{ page: 'p1', url: 'chrome://newtab/', title: 'external title' }];
    const before = events.length;
    browser.replies = [{ error: 'task space not found: 1' }, { spaceId: 4, value: { pages } }];
    const result = await call('tabs');
    expect(result.failed).toBeUndefined();
    expect(result.text).toContain('external title');
    expect(events.slice(before).map(e => e.type)).toEqual(['ego.state', 'ego.result']);
    expect(events[before].text).toContain('Automatically re-established');
    expect(events[before + 1].origin).toBe('external');
    expect(browser.calls.map(c => c.op)).toEqual(['connect', 'tabs', 'connect']);
    await world.stop();
    world = new EgoWorld({ cfg, dataDir: dir, botDir: dir, timezone: 'Asia/Shanghai', bridge: browser });
    browser.next = { spaceId: 4, value: { pages } };
    await world.start(host());
    expect(browser.calls.at(-1)).toMatchObject({ op: 'connect', args: { spaceId: 4 } });
    expect(world.status()).toMatchObject({ connected: true, spaceId: 4, halted: false });
  });
  it('does not replace a recovered id with a stale tool receipt', async () => {
    browser.replies = [{ error: 'task space not found: 1' }, { spaceId: 4, value: { pages: [] } }, { spaceId: 1, value: 'wrong Space' }];
    await call('tabs');
    expect(await call('read', { page: 'p1' })).toMatchObject({ failed: true });
    expect(world.status()).toMatchObject({ spaceId: 4, halted: true, uncertain: true });
    expect(JSON.parse(await readFile(join(dir, 'ego', 'space.json'), 'utf8')).spaceId).toBe(4);
    expect(events.some(e => e.text.includes('wrong Space'))).toBe(false);
  });
  it.each([
    { spaceId: 2, error: 'missing', code: 'EGO_TASK_SPACE_NOT_FOUND' },
    { spaceId: 1, error: 'task space not found: 2', code: 'EGO_TASK_SPACE_NOT_FOUND' },
    { error: 'task space not found: 2' },
  ])('does not rebuild the active Space from a failure for a different id: %j', async receipt => {
    browser.next = receipt;
    expect((await call('tabs')).failed).toBe(true);
    expect(browser.calls.map(c => c.op)).toEqual(['connect', 'tabs']);
    expect(world.status()).toMatchObject({ spaceId: 1, halted: true, uncertain: true, autoRecovering: false });
  });
  it('keeps activation from starting a model batch, including during stale id recovery', async () => {
    await world.stop();
    const bus = new WakeBus({ quietGapMs: 1000, minBatchAgeMs: 1000, maxBatchAgeMs: 5000, maxBatchSize: 10 });
    browser.replies = [{ error: 'task space not found: 1' }, { spaceId: 4, value: { pages: [] } }];
    const before = events.length;
    const withdrawPending = vi.fn(async (cursor: number) => bus.drainPending(item => item.event?.cursor === cursor).length > 0);
    await world.start({ ...host(bus), withdrawPending });
    expect(bus.takeIfReady()).toBeNull();
    expect(events.slice(before)).toHaveLength(1);
    expect(events.at(-1)?.text).toContain('Automatically re-established');
    expect(world.status()).toMatchObject({ spaceId: 4, connected: true });
    expect(bus.pending()).toBe(1);
    await world.stop();
    expect(withdrawPending).toHaveBeenCalledWith(events[before].cursor);
    expect(bus.pending()).toBe(0);
  });
  it.each([{ value: { pages: [] } }, { spaceId: 4, uncertain: true, value: { pages: [] } }])('rejects an unconfirmed replacement Space: %j', async receipt => {
    browser.replies = [{ error: 'task space not found: 1' }, receipt];
    expect((await call('tabs')).failed).toBe(true);
    expect(world.status()).toMatchObject({ spaceId: 1, halted: true, uncertain: true, autoRecovering: false });
    expect(events.some(e => e.text.includes('Automatically re-established'))).toBe(false);
  });
  it('keeps a startup failure visible without waking a model batch', async () => {
    await world.stop();
    const bus = new WakeBus({ quietGapMs: 1000, minBatchAgeMs: 1000, maxBatchAgeMs: 5000, maxBatchSize: 10 });
    browser.next = { error: 'helper offline', code: 'EGO_HELPER_UNAVAILABLE' };
    await world.start(host(bus));
    expect(bus.takeIfReady()).toBeNull();
    expect(world.status()).toMatchObject({ connected: false, code: 'EGO_HELPER_UNAVAILABLE' });
    expect(events.at(-1)).toMatchObject({ origin: 'external', text: expect.stringContaining('helper offline') });
    await world.webUi().invoke!('control', 'connect', []);
    expect(bus.takeIfReady()?.at(-1)?.event?.text).toContain('Ego connected');
  });
  it('recovers a confirmed missing Space without replaying the failed click and persists the new id', async () => {
    const previous = browser.calls.length;
    browser.replies = [{ error: 'task space not found: 1', uncertain: false }, { spaceId: 7, value: { pages: [] } }];
    const result = await call('click', { page: 'p1', selector: '@1' });
    expect(result.failed).toBe(true); expect(result.text).toContain('automatically re-established');
    expect(result.text).toContain('failed operation was not replayed'); expect(result.text).toContain('Old page labels and refs are invalid');
    expect(browser.calls.slice(previous).map(c => c.op)).toEqual(['click', 'connect']);
    expect(browser.calls.at(-1)).toMatchObject({ op: 'connect', args: { spaceName: world.status().spaceName, spaceId: undefined } });
    expect(world.status()).toMatchObject({ spaceId: 7, connected: true, halted: false, spaceMissing: false, watching: null });
    expect(JSON.parse(await readFile(join(dir, 'ego', 'space.json'), 'utf8'))).toMatchObject({ spaceId: 7, halted: false, spaceMissing: false });
    expect(world.tools().some(t => /recreate|resume/.test(t.name))).toBe(false);
    await expect(world.webUi().invoke!('control', 'recreate-space', [])).rejects.toThrow('只有确认');
  });
  it('never recreates after user takeover or uncertain effects, including an uncertain NOT_FOUND receipt', async () => {
    await call('handoff'); const count = browser.calls.length;
    await expect(world.webUi().invoke!('control', 'recreate-space', [])).rejects.toThrow('只有确认');
    expect(browser.calls).toHaveLength(count);
    await world.webUi().invoke!('control', 'resume', []);
    browser.next = { error: 'task space not found: 1', code: 'EGO_TASK_SPACE_NOT_FOUND', uncertain: true }; await call('tabs');
    const after = browser.calls.length;
    expect(world.status().spaceMissing).toBe(false);
    await expect(world.webUi().invoke!('control', 'recreate-space', [])).rejects.toThrow('只有确认');
    expect(browser.calls).toHaveLength(after);
  });
  it('backs off automatic recovery while its helper is offline, then recovers without a panel action', async () => {
    vi.useFakeTimers();
    browser.replies = [{ error: 'task space not found: 1' }, { error: 'helper offline', code: 'EGO_HELPER_UNAVAILABLE' }];
    expect((await call('tabs')).text).toContain('Automatic Space recovery failed');
    expect(world.status()).toMatchObject({ spaceId: 1, code: 'EGO_TASK_SPACE_NOT_FOUND', spaceMissing: true, halted: true, autoRecovering: true });
    const count = browser.calls.length;
    browser.next = { error: 'helper still offline', code: 'EGO_HELPER_UNAVAILABLE' };
    await vi.advanceTimersByTimeAsync(4999); await (world as any).queue; expect(browser.calls).toHaveLength(count);
    await vi.advanceTimersByTimeAsync(1); await (world as any).queue; expect(browser.calls).toHaveLength(count + 1);
    expect(world.status().reason).toBe('EGO_TASK_SPACE_NOT_FOUND: task space not found: 1\nhelper still offline');
    browser.next = { spaceId: 8, value: { pages: [] } };
    await vi.advanceTimersByTimeAsync(9999); await (world as any).queue; expect(browser.calls).toHaveLength(count + 1);
    await vi.advanceTimersByTimeAsync(1); await (world as any).queue;
    expect(world.status()).toMatchObject({ spaceId: 8, connected: true, halted: false, autoRecovering: false });
    await vi.advanceTimersByTimeAsync(120000); expect(browser.calls).toHaveLength(count + 2);
  });
  it('keeps the manual recovery fallback but refuses to claim an occupied name', async () => {
    vi.useFakeTimers();
    browser.replies = [{ error: 'task space not found: 1' }, { error: 'helper offline', code: 'EGO_HELPER_UNAVAILABLE' }];
    await call('tabs');
    browser.next = { error: 'name belongs to the operator', code: 'EGO_TASK_SPACE_NAME_IN_USE', uncertain: false };
    await expect(world.webUi().invoke!('control', 'recreate-space', [])).rejects.toThrow('NAME_IN_USE');
    expect(world.status()).toMatchObject({ spaceId: 1, code: 'EGO_TASK_SPACE_NAME_IN_USE', halted: true, spaceMissing: false });
    expect(browser.calls.at(-1)?.op).toBe('connect');
    const count = browser.calls.length;
    await vi.advanceTimersByTimeAsync(120000); await (world as any).queue; await call('tabs');
    expect(browser.calls).toHaveLength(count);
  });
  it('stops pending recovery if establishing the replacement has uncertain effects', async () => {
    vi.useFakeTimers();
    browser.replies = [{ error: 'task space not found: 1' }, { spaceId: 9, error: 'connection interrupted', uncertain: true }];
    await call('tabs');
    expect(world.status()).toMatchObject({ spaceId: 1, halted: true, spaceMissing: false, autoRecovering: false, code: 'UNCERTAIN' });
    const count = browser.calls.length;
    await vi.advanceTimersByTimeAsync(120000); await (world as any).queue;
    expect((await call('tabs')).text).toContain('operator must resume'); expect(browser.calls).toHaveLength(count);
  });
  it('caps retry backoff at 60 seconds instead of looping on every tool call', async () => {
    vi.useFakeTimers();
    const offline = { error: 'helper offline', code: 'EGO_HELPER_UNAVAILABLE' };
    browser.replies = [{ error: 'task space not found: 1' }, ...Array.from({ length: 8 }, () => offline)];
    await call('tabs');
    let count = browser.calls.length;
    for (const delay of [5000, 10000, 20000, 40000, 60000, 60000]) {
      await call('tabs'); expect(browser.calls).toHaveLength(count);
      await vi.advanceTimersByTimeAsync(delay - 1); await (world as any).queue; expect(browser.calls).toHaveLength(count);
      await vi.advanceTimersByTimeAsync(1); await (world as any).queue; expect(browser.calls).toHaveLength(++count);
    }
  });
  it('does not start recovery after the World is stopped during a missing-Space response', async () => {
    vi.useFakeTimers();
    let reply!: (value: BridgeReceipt) => void, started!: () => void;
    const pending = new Promise<BridgeReceipt>(resolve => { reply = resolve; });
    const invoked = new Promise<void>(resolve => { started = resolve; });
    browser.run = async (op, args) => { browser.calls.push({ op, args }); started(); return pending; };
    const result = call('tabs'); await invoked;
    const stopping = world.stop(); reply({ error: 'task space not found: 1' });
    expect((await result).failed).toBe(true); await stopping;
    const count = browser.calls.length;
    await vi.advanceTimersByTimeAsync(120000); expect(browser.calls).toHaveLength(count);
    expect(world.status()).toMatchObject({ running: false, connected: false, autoRecovering: false });
  });
  it('recovers a missing id discovered during startup, and migrates the old persisted missing stop', async () => {
    await world.stop();
    browser.replies = [{ error: 'task space not found: 1' }, { spaceId: 7, value: { pages: [] } }];
    await world.start(host()); expect(world.status()).toMatchObject({ spaceId: 7, connected: true, halted: false });
    await world.stop();
    await writeFile(join(dir, 'ego', 'space.json'), JSON.stringify({ spaceName: world.status().spaceName, spaceId: 3,
      halted: true, spaceMissing: true, code: 'EGO_TASK_SPACE_NOT_FOUND', reason: 'EGO_TASK_SPACE_NOT_FOUND: task space not found: 3' }));
    const count = browser.calls.length;
    await world.start(host());
    expect(browser.calls).toHaveLength(count + 1);
    expect(browser.calls.at(-1)).toMatchObject({ op: 'connect', args: { spaceId: undefined } });
    expect(world.status()).toMatchObject({ connected: true, halted: false, spaceMissing: false });
  });
  it.each(['EGO_TASK_SPACE_INACTIVE', 'EGO_TASK_HOST_DISCONNECTED', 'EGO_TASK_SPACE_NAME_IN_USE'])('never recreates for %s', async (code: string) => {
    vi.useFakeTimers(); browser.next = { error: code, code }; await call('tabs');
    const count = browser.calls.length;
    await vi.advanceTimersByTimeAsync(120000); await (world as any).queue;
    await world.stop(); await world.start(host()); await call('tabs');
    expect(browser.calls).toHaveLength(count); expect(world.status().autoRecovering).toBe(false);
  });
  it('cancels recovery retries when the World or helper is explicitly stopped', async () => {
    vi.useFakeTimers();
    browser.replies = [{ error: 'task space not found: 1' }, { error: 'helper offline', code: 'EGO_HELPER_UNAVAILABLE' }];
    await call('tabs');
    vi.spyOn((world as any).helper, 'stop').mockResolvedValue(undefined);
    await world.webUi().invoke!('control', 'stop-helper', []);
    let count = browser.calls.length;
    await vi.advanceTimersByTimeAsync(120000); await (world as any).queue; expect(browser.calls).toHaveLength(count);
    browser.next = { error: 'helper offline', code: 'EGO_HELPER_UNAVAILABLE' };
    await world.stop(); await world.start(host()); expect(world.status().autoRecovering).toBe(true);
    await world.stop(); count = browser.calls.length;
    await vi.advanceTimersByTimeAsync(120000); expect(browser.calls).toHaveLength(count);
  });
  it('withdraws old scenes and stops watching when a Space is automatically re-established', async () => {
    vi.useFakeTimers(); await call('video', { page: 'p1', action: 'watch' });
    for (let i = 0; i < 15; i++) { await vi.advanceTimersByTimeAsync(1000); await (world as any).queue; }
    expect(deferred.length).toBeGreaterThan(0);
    browser.replies = [{ error: 'task space not found: 1' }, { spaceId: 7, value: { pages: [] } }];
    await call('tabs'); expect(world.status()).toMatchObject({ spaceId: 7, connected: true, watching: null });
    for (const scene of deferred) expect(await scene.render()).toBeNull();
    const count = browser.calls.length;
    await vi.advanceTimersByTimeAsync(120000); await (world as any).queue; expect(browser.calls).toHaveLength(count);
  });
  it('lets the operator reconnect after administrator rejection without a nonexistent Space id', async () => {
    browser.next = { error: 'ego lite closed the connection because ego-browser is running as administrator', uncertain: true };
    await call('tabs'); expect(world.status()).toMatchObject({ halted: false, connected: false, code: 'EGO_CLIENT_ELEVATED' });
    await world.webUi().invoke!('control', 'connect', []);
    expect(world.status()).toMatchObject({ halted: false, connected: true, reason: '' });
  });
  it('migrates a 0.1.0 elevated-client UNCERTAIN stop and connects again', async () => {
    await world.stop(); await mkdir(join(dir, 'ego'), { recursive: true });
    await writeFile(join(dir, 'ego', 'space.json'), JSON.stringify({ spaceName: world.status().spaceName, halted: true,
      reason: 'UNCERTAIN: ego-browser exited 9: ego lite closed the connection because ego-browser is running as administrator' }));
    await world.start(host()); expect(world.status()).toMatchObject({ halted: false, connected: true });
  });
  it('reconnects on restart after migrating the legacy launcher failure with a UTF-8 BOM', async () => {
    await world.stop();
    const stateFile = join(dir, 'ego', 'space.json');
    await writeFile(stateFile, '\uFEFF' + JSON.stringify({ spaceName: world.status().spaceName, spaceId: 1, halted: true,
      code: 'UNCERTAIN', uncertain: true, reason: 'UNCERTAIN: ego-browser exited 3: Failed to start ego lite: cannot find the app for launcher.exe.' }));
    const callsBeforeRestart = browser.calls.length;
    await world.start(host());
    expect(browser.calls.slice(callsBeforeRestart)).toMatchObject([{ op: 'connect', args: { spaceId: 1 } }]);
    expect(world.status()).toMatchObject({ halted: false, connected: true, uncertain: false });
    expect(JSON.parse(await readFile(stateFile, 'utf8'))).toMatchObject({ halted: false, uncertain: false });
  });
  it('migrates a legacy launcher failure with an extra diagnostic and no saved code', async () => {
    await world.stop();
    await writeFile(join(dir, 'ego', 'space.json'), JSON.stringify({ spaceName: world.status().spaceName, spaceId: 1, halted: true,
      reason: 'ego-browser exited 3: Launcher diagnostic\nFailed to start ego lite: cannot find the app for launcher.exe.' }));
    await world.start(host());
    expect(browser.calls.at(-1)).toMatchObject({ op: 'connect', args: { spaceId: 1 } });
    expect(world.status()).toMatchObject({ halted: false, connected: true, uncertain: false });
  });
  it('allows retry after an app launch failure without bypassing other uncertain stops', async () => {
    const error = 'ego-browser exited 3: Failed to start ego lite: cannot find the app for launcher.exe.';
    await world.stop();
    browser.next = { code: 'EGO_APP_NOT_FOUND', error, uncertain: false };
    await world.start(host());
    expect(world.status()).toMatchObject({ halted: false, connected: false, code: 'EGO_APP_NOT_FOUND' });
    const offline = await call('tabs');
    expect(offline).toMatchObject({ failed: true, text: expect.stringContaining('EGO_APP_NOT_FOUND') });
    expect(offline.text).not.toContain(error);
    expect(events.at(-1)).toMatchObject({ type: 'ego.state', origin: 'external', text: expect.stringContaining(error) });
    await world.webUi().invoke!('control', 'connect', []);
    browser.next = { error: `page=p1: ${error}`, uncertain: true };
    expect((await call('tabs')).failed).toBe(true);
    await world.stop();
    const count = browser.calls.length;
    await world.start(host());
    expect(browser.calls).toHaveLength(count);
    expect(world.status()).toMatchObject({ halted: true, connected: false, code: 'UNCERTAIN' });
  });
  it('does not discard a user takeover stop when its resume fails because the helper is offline', async () => {
    await call('handoff'); browser.next = { error: 'helper offline', code: 'EGO_HELPER_UNAVAILABLE', uncertain: false };
    await expect(world.webUi().invoke!('control', 'resume', [])).rejects.toThrow('helper offline');
    expect(world.status()).toMatchObject({ halted: true, code: 'EGO_TASK_SPACE_USER_IN_CONTROL' });
    const count = browser.calls.length; await world.stop(); await world.start(host()); expect(browser.calls.length).toBe(count);
  });
  it('stops all subsequent calls after user takeover', async () => {
    browser.next = { error: 'operator took over', code: 'EGO_TASK_SPACE_USER_IN_CONTROL' };
    expect((await call('tabs')).failed).toBe(true);
    const count = browser.calls.length;
    expect((await call('open', { url: 'example.com' })).failed).toBe(true);
    expect(browser.calls.length).toBe(count);
  });
  it('persists a hard stop across World restart', async () => {
    browser.next = { error: 'browser effects may still finish', uncertain: true };
    await call('tabs'); await world.stop();
    const count = browser.calls.length;
    await world.start(host()); await call('tabs');
    expect(browser.calls.length).toBe(count);
  });
  it('permits only the operator panel to resume, without restarting watching', async () => {
    await call('handoff');
    expect(world.tools().some(t => t.name === 'ego_resume')).toBe(false);
    await world.webUi().invoke!('control', 'resume', []);
    expect((await call('tabs')).failed).toBeUndefined();
    expect(world.status().watching).toBe(null);
  });
  it('does not mistake an ordinary navigation error for a disconnected browser', async () => {
    const error = 'page=p2: net::ERR_NAME_NOT_RESOLVED';
    const eventCount = events.length;
    browser.next = { pageLabel: 'p2', error, code: 'EGO_OPERATION_FAILED' };
    const result = await call('open', { url: 'unreachable.example' });
    expect(result.text).toContain('page=p2'); expect(result.failed).toBe(true);
    expect(result.text).toContain('EGO_OPERATION_FAILED');
    expect(result.text).not.toContain('net::ERR_NAME_NOT_RESOLVED');
    expect(events).toHaveLength(eventCount);
    expect(world.status().lastCommandError).toContain(error);
    expect((await call('tabs')).failed).toBeUndefined();
  });
  it.each(['read', 'navigate'])('gives a fixed extension-page hint for %s without exposing raw diagnostics', async op => {
    browser.next = { error: 'ego-browser blocks CDP access to all extensions by default. private details', code: 'EGO_OPERATION_FAILED' };
    const result = await call(op, { page: 'p1', ...(op === 'navigate' && { url: 'example.org' }) });
    expect(result.failed).toBe(true);
    expect(result.text).toContain('ego_open');
    expect(result.text).toContain('extension');
    expect(result.text).not.toContain('private details');
    expect(world.status().lastCommandError).toContain('private details');
  });
  it('uses a fixed code when the bridge returns an unknown error code', async () => {
    const code = 'UNRECOGNIZED_BROWSER_ERROR';
    browser.next = { error: 'Original browser diagnostic', code };
    const result = await call('read', { page: 'p1' });
    expect(result).toMatchObject({ failed: true, text: expect.stringContaining('EGO_OPERATION_FAILED') });
    expect(result.text).not.toContain(code);
    expect(result.text).not.toContain('Original browser diagnostic');
    expect(world.status().lastCommandError).toContain(code);
  });
  it('logs ordinary failures without storing any event for replay or disturbing the bus', async () => {
    vi.useFakeTimers();
    const bus = new WakeBus({ quietGapMs: 1000, minBatchAgeMs: 1000, maxBatchAgeMs: 5000, maxBatchSize: 10 });
    await world.stop();
    const logFile = join(dir, 'diagnostics.jsonl');
    const runlog = new Runlog(logFile, { stdout: false });
    const worldHost = { ...host(bus), log: runlog.logger('worlds.ego') };
    await world.start(worldHost);
    expect(bus.takeIfReady()).toBeNull();
    expect(bus.drainPending(item => item.event?.type === 'ego.state')).toHaveLength(1);

    const diagnostic = 'Browser detail for an expired ref';
    const expireRef = async () => {
      browser.next = { error: diagnostic, code: 'EGO_OPERATION_FAILED' };
      expect(await call('click', { page: 'p1', selector: '@1' })).toMatchObject({ failed: true });
    };
    const eventCount = events.length;
    await expireRef();
    expect(bus.takeIfReady()).toBeNull();
    expect(bus.pending()).toBe(0);
    expect(events).toHaveLength(eventCount);
    expect(world.status().lastCommandError).toContain(diagnostic);

    const message = await worldHost.pushEvent({ type: 'chat.message', source: 'chat', ts: new Date().toISOString(), text: 'Wait for the batch.' });
    await vi.advanceTimersByTimeAsync(500);
    await expireRef();
    expect(events).toHaveLength(eventCount + 1);
    expect(events.at(-1)).toBe(message);
    expect(bus.takeIfReady()).toBeNull();
    expect(bus.pending()).toBe(1);
    await vi.advanceTimersByTimeAsync(500);
    expect(bus.takeIfReady()).toEqual([{ event: message }]);
    const diagnostics = (await readFile(logFile, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    expect(diagnostics).toHaveLength(2);
    expect(diagnostics).toMatchObject(Array.from({ length: 2 }, () => ({ area: 'worlds.ego',
      data: { diagnostic: expect.stringContaining(diagnostic) } })));

    browser.next = { error: 'Operator took control', code: 'EGO_TASK_SPACE_USER_IN_CONTROL' };
    expect(await call('tabs')).toMatchObject({ failed: true });
    expect(bus.takeIfReady()).toEqual([{ event: expect.objectContaining({ type: 'ego.state', origin: 'external',
      contextDelivery: 'deliver', text: expect.stringContaining('Operator took control') }) }]);
  });
});

describe('playback keepalive', () => {
  const idleMs = 10 * 60_000;
  const probes = () => browser.calls.filter(({ op, args }) => op === 'tabs' && Array.isArray(args.playback));
  beforeEach(() => { vi.useFakeTimers(); });

  it('waits for inactivity and keeps checking only the videos still playing', async () => {
    await vi.advanceTimersByTimeAsync(idleMs);
    expect(probes()).toHaveLength(0);
    await call('video', { page: 'p1', action: 'play' });
    await call('video', { page: 'p2', action: 'play', selector: '#video' });
    await vi.advanceTimersByTimeAsync(idleMs - 1);
    await call('tabs');
    await vi.advanceTimersByTimeAsync(idleMs - 1);
    expect(probes()).toHaveLength(0);
    browser.next = { spaceId: 1, value: { playing: [false, true] } };
    await vi.advanceTimersByTimeAsync(1);
    expect(probes()[0].args).toMatchObject({ spaceId: 1, playback: [{ page: 'p1', frameId: 'frame1' }, { page: 'p2', selector: '#video' }] });
    expect(probes()[0].args).not.toHaveProperty('spaceName');
    browser.next = { spaceId: 1, value: { playing: [false] } };
    await vi.advanceTimersByTimeAsync(idleMs * 2);
    expect(probes()).toHaveLength(2);
    expect(probes()[1].args.playback).toMatchObject([{ page: 'p2' }]);
  });

  it.each(['pause', 'navigate', 'stop'])('cancels keepalive on %s', async action => {
    await call('video', { page: 'p1', action: 'play' });
    if (action === 'pause') await call('video', { page: 'p1', action });
    else if (action === 'navigate') await call('navigate', { page: 'p1', url: 'https://example.com/next' });
    else await world.stop();
    await vi.advanceTimersByTimeAsync(idleMs * 2);
    expect(probes()).toHaveLength(0);
  });

  it.each(['EGO_TASK_SPACE_NOT_FOUND', 'EGO_TASK_SPACE_USER_IN_CONTROL', 'EGO_APP_NOT_FOUND'])('stops probing after %s and leaves foreground recovery intact', async code => {
    await call('video', { page: 'p1', action: 'play' });
    browser.next = { error: 'Space unavailable for the probe.', code };
    const callsBeforeProbe = browser.calls.length;
    await vi.advanceTimersByTimeAsync(idleMs * 3);
    expect(browser.calls.slice(callsBeforeProbe)).toEqual(probes());
    expect(probes()).toHaveLength(1);
    expect(world.status()).toMatchObject({ spaceId: 1, connected: true, halted: false });
    expect((await call('tabs')).failed).toBeUndefined();
  });

  it('stops probing when the Space failure only appears in the error text', async () => {
    await call('video', { page: 'p1', action: 'play' });
    browser.next = { error: 'EGO_TASK_SPACE_NOT_FOUND: task space not found: 1', uncertain: true };
    await vi.advanceTimersByTimeAsync(idleMs * 3);
    expect(probes()).toHaveLength(1);
    expect(world.status()).toMatchObject({ spaceId: 1, connected: true, halted: false });
  });

  it('retries transient probe failures without creating a pause or modifying saved state', async () => {
    await call('video', { page: 'p1', action: 'play' });
    const before = await readFile(join(dir, 'ego', 'space.json'), 'utf8');
    browser.next = { error: 'Probe timed out', code: 'EGO_COMMAND_TIMEOUT', uncertain: true };
    await vi.advanceTimersByTimeAsync(idleMs);
    browser.next = { spaceId: 1, value: { playing: [true] } };
    await vi.advanceTimersByTimeAsync(60_000);
    expect(probes()).toHaveLength(2);
    expect(world.status()).toMatchObject({ halted: false, connected: true });
    expect(await readFile(join(dir, 'ego', 'space.json'), 'utf8')).toBe(before);
  });

  it.each(['background', 'foreground'])('retains playback through repeated whole-round failures and %s recovery', async recovery => {
    await call('video', { page: 'p1', action: 'play' });
    const error = { error: 'Helper unavailable', code: 'EGO_HELPER_UNAVAILABLE' };
    for (const [index, delay] of [idleMs, 60_000, 120_000, 240_000, 240_000].entries()) {
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(probes()).toHaveLength(index);
      browser.next = error;
      await vi.advanceTimersByTimeAsync(1);
      expect(probes()).toHaveLength(index + 1);
    }
    if (recovery === 'foreground') {
      expect((await call('tabs')).failed).toBeUndefined();
      expect((await call('video', { page: 'p1', action: 'inspect' })).failed).toBeUndefined();
    }
    const recoveryDelay = recovery === 'foreground' ? idleMs : 240_000;
    await vi.advanceTimersByTimeAsync(recoveryDelay - 1);
    expect(probes()).toHaveLength(5);
    browser.next = { spaceId: 1, value: { playing: [true] } };
    await vi.advanceTimersByTimeAsync(1);
    expect(probes()).toHaveLength(6);
    expect(probes().at(-1)?.args).toMatchObject({ spaceId: 1, playback: [{ page: 'p1' }] });
    expect(world.status()).toMatchObject({ spaceId: 1, connected: true, halted: false });

    browser.next = error;
    await vi.advanceTimersByTimeAsync(idleMs);
    browser.next = { spaceId: 1, value: { playing: [false] } };
    await vi.advanceTimersByTimeAsync(60_000);
    expect(probes()).toHaveLength(8);
    await vi.advanceTimersByTimeAsync(idleMs * 2);
    expect(probes()).toHaveLength(8);
  });

  it('drops a persistently failed target and keeps checking the other playback', async () => {
    await call('video', { page: 'p1', action: 'play' });
    await call('video', { page: 'p2', action: 'play' });
    for (const delay of [idleMs, 60_000, 120_000, 240_000]) {
      browser.next = { spaceId: 1, value: { playing: [null, true] } };
      await vi.advanceTimersByTimeAsync(delay);
    }
    expect(probes()).toHaveLength(4);
    await vi.advanceTimersByTimeAsync(idleMs - 1);
    expect(probes()).toHaveLength(4);
    browser.next = { spaceId: 1, value: { playing: [true] } };
    await vi.advanceTimersByTimeAsync(1);
    expect(probes()[4].args.playback).toMatchObject([{ page: 'p2' }]);
  });
});

describe('host-only waiting', () => {
  it('waits twenty seconds without executing browser code or changing control', async () => {
    vi.useFakeTimers(); const count = browser.calls.length;
    const waiting = call('wait', { seconds: 20 }); let finished = false; void waiting.then(() => { finished = true; });
    await vi.advanceTimersByTimeAsync(15000); expect(finished).toBe(false);
    await vi.advanceTimersByTimeAsync(5000); const result = await waiting;
    expect(result.failed).toBeUndefined(); expect(result.text).toContain('"waitedSeconds":20');
    expect(browser.calls).toHaveLength(count); expect(world.status().halted).toBe(false);
  });
  it('does not block the browser queue or video sampling while waiting', async () => {
    vi.useFakeTimers(); await call('video', { page: 'p1', action: 'watch' }); const waiting = call('wait', { seconds: 20 });
    expect((await call('tabs')).failed).toBeUndefined();
    for (let i = 0; i < 20; i++) { await vi.advanceTimersByTimeAsync(1000); await (world as any).queue; }
    expect((await waiting).failed).toBeUndefined(); expect(deferred.length).toBeGreaterThan(0); expect(world.status().watching).toBe('p1');
  });
  it('cancels a host wait immediately when the World stops', async () => {
    vi.useFakeTimers(); const waiting = call('wait', { seconds: 60 }); await world.stop();
    expect((await waiting).failed).toBe(true); expect(vi.getTimerCount()).toBe(0);
  });
  it('honors caller cancellation without marking a browser operation uncertain', async () => {
    vi.useFakeTimers(); const controller = new AbortController(); const count = browser.calls.length;
    const waiting = world.tools().find(t => t.name === 'ego_wait')!.handler({ seconds: 20 }, { role: 'test', log: nullLogger(), signal: controller.signal });
    controller.abort(); expect(await waiting).toMatchObject({ failed: true }); expect(world.status().halted).toBe(false); expect(browser.calls).toHaveLength(count);
  });
  it('never clears an evaluation pause just because a host wait elapsed', async () => {
    vi.useFakeTimers(); browser.next = { code: 'EGO_PAGE_EVALUATION_TIMED_OUT', error: 'still pending', uncertain: true };
    await call('bilibili', { page: 'p1', action: 'related' }); const count = browser.calls.length;
    const waiting = call('wait', { seconds: 20 }); await vi.advanceTimersByTimeAsync(20000); expect((await waiting).failed).toBeUndefined();
    expect(world.status().halted).toBe(true); expect(browser.calls.slice(count).every(c => c.op === 'control-status')).toBe(true);
  });
  it.each([-1, 61, NaN, Infinity, '20', undefined])('rejects invalid host delay %s without invoking the browser', async (seconds: unknown) => {
    const count = browser.calls.length; expect((await call('wait', { seconds })).failed).toBe(true); expect(browser.calls).toHaveLength(count);
  });
});

describe('video observation lifetime', () => {
  // Let real receipt persistence finish between fake clock ticks, as it does at runtime.
  async function advance(ms: number) {
    while (ms > 0) { const step = Math.min(ms, 1000); await vi.advanceTimersByTimeAsync(step); await (world as any).queue; ms -= step; }
  }
  it('keeps the first watch frame local and explains that look does not collect a time window', async () => {
    const peek = await call('video', { page: 'p1', action: 'look' });
    expect(peek.text).toContain('"capture":"video-frame"'); expect(peek.text).toContain('"phase":"snapshot"'); expect(peek.text).toContain('does not wait');
    const start = await call('video', { page: 'p1', action: 'watch' });
    expect(start.text).toContain('"phase":"collecting"'); expect(start.text).toContain('"nextEvent":"ego.video.scene"');
    expect(start.text).toContain('Read frameTimes in row order');
    expect(start.blobs).toBeUndefined(); expect(start.text).not.toContain('"frameCount"'); expect(deferred).toHaveLength(0);
  });
  it('delivers browser error details from background sampling as an external event', async () => {
    vi.useFakeTimers();
    await call('video', { page: 'p1', action: 'watch' });
    const error = 'Video player error reported by the page';
    browser.next = { spaceId: 1, error };
    await advance(5000);
    expect(world.status().watching).toBeNull();
    expect(events.at(-1)).toMatchObject({ type: 'ego.video.state', origin: 'external', text: expect.stringContaining(error) });
    expect(deferred).toHaveLength(0);
  });
  it('flushes a short final scene before 15 seconds, stops watching and leaves the scene deliverable', async () => {
    vi.useFakeTimers(); await call('video', { page: 'p1', action: 'watch' });
    await advance(5000); browser.ended = true;
    await advance(5000); expect(world.status().watching).toBe(null); expect(deferred).toHaveLength(1);
    const final = await deferred[0].render(); expect(final && typeof final !== 'string' && final.blobs).toHaveLength(1);
    expect(final && typeof final !== 'string' && final.text).toContain('"phase":"ended"');
    expect(browser.calls).toContainEqual({ op: 'video', args: { spaceId: 1, page: 'p1', action: 'watch-stop' } });
    const count = browser.calls.length; await advance(60000); expect(browser.calls).toHaveLength(count);
    await call('navigate', { page: 'p1', url: 'https://example.com' }); expect(deferred[0].render()).toBe(null);
  });
  it('withdraws a queued final scene if the operator pauses before delivery', async () => {
    vi.useFakeTimers(); await call('video', { page: 'p1', action: 'watch' }); browser.time += 1; browser.ended = true;
    await advance(5000); expect(deferred).toHaveLength(1); expect(deferred[0].render()).not.toBe(null);
    await call('video', { page: 'p1', action: 'pause' }); expect(deferred[0].render()).toBe(null);
  });
  it('does not discard the last queued scene if playback ends without advancing past its final timestamp', async () => {
    vi.useFakeTimers(); await call('video', { page: 'p1', action: 'watch' }); await advance(15000);
    expect(deferred).toHaveLength(1);
    const time = (world as any).watch.since;
    browser.ended = true; browser.time = time;
    browser.next = { spaceId: 1, value: { found: true, time, source: 'video1', ended: true, paused: true } };
    await advance(5000);
    expect(world.status().watching).toBe(null); expect(deferred).toHaveLength(1); expect(deferred[0].render()).not.toBe(null);
  });
  it('keeps frame times in the header and image fallback even when long subtitles are truncated', async () => {
    cfg.maxChars = 100;
    browser.next = { spaceId: 1, value: { found: true, tracks: [{ text: '字幕'.repeat(10000) }], capture: 'video-mosaic', frameTimes: [1, 6, 11, 16], image: { base64: 'anBlZw==', mime: 'image/jpeg' } } };
    const result = await call('video', { page: 'p1', action: 'look' });
    expect(result.text.split('\n')[0]).toContain('frameCount=4 frameTimes=[1,6,11,16]'); expect(result.text).toContain('truncated=true');
    expect((result.blobs![0] as any).fallbackText).toContain('frameTimes=[1,6,11,16]');
  });
  it('samples four frames within each 15-second scene and sends only the mosaic', async () => {
    vi.useFakeTimers(); await call('video', { page: 'p1', action: 'watch' });
    const start = browser.calls.length;
    await advance(10000);
    expect(browser.calls.slice(start).map(c => c.args.action)).toEqual(['sample', 'sample']);
    expect(deferred).toHaveLength(0);
    await advance(5000);
    expect(browser.calls.slice(start).map(c => c.args.action)).toEqual(['sample', 'sample', 'look']);
    expect(browser.calls.at(-1)?.args.consumeFrames).toBe(true);
    expect(deferred).toHaveLength(1);
    const scene = await deferred[0].render();
    if (!scene || typeof scene === 'string') throw new Error('Missing scene');
    expect(scene.blobs).toHaveLength(1);
    const [, header, body] = scene.text.split('\n');
    expect(header).toContain('truncated=false');
    expect(header).not.toContain('frameTimes=');
    expect((scene.blobs![0] as any).fallbackText).not.toContain('frameTimes=');
    const receipt = JSON.parse(body);
    expect(receipt).toMatchObject({ frameTimes: expect.any(Array), observation: { phase: 'scene', windowSec: 15 } });
    expect(receipt).not.toHaveProperty('source');
    expect(receipt.observation).not.toHaveProperty('intervalMs');
    expect(receipt.observation).not.toHaveProperty('note');
    expect((await call('video', { page: 'p1', action: 'inspect' })).text).toContain('"source":"video1"');
  });
  it('with one frame configured captures only at the delivery interval', async () => {
    cfg.video.maxFrames = 1; vi.useFakeTimers(); await call('video', { page: 'p1', action: 'watch' });
    const start = browser.calls.length;
    await advance(14999); expect(deferred).toHaveLength(0);
    await advance(1);
    expect(browser.calls.slice(start).every(c => c.args.action === 'look')).toBe(true); expect(deferred).toHaveLength(1);
  });
  it('returns real image bytes as an attachment instead of base64 in context text', async () => {
    const result = await call('video', { page: 'p1', action: 'look' });
    expect(Buffer.from((result.blobs![0] as any).bytes).toString()).toBe('jpeg');
    expect(result.text).not.toContain('anBlZw==');
  });
  it('invalidates a queued scene when paused before delivery', async () => {
    vi.useFakeTimers(); await call('video', { page: 'p1', action: 'watch' });
    await advance(15000);
    expect(deferred).toHaveLength(1); expect(deferred[0].render()).not.toBe(null);
    await call('video', { page: 'p1', action: 'pause' });
    expect(deferred[0].render()).toBe(null);
    const count = browser.calls.length; await advance(60000);
    expect(browser.calls.length).toBe(count);
  });
  it('stops polling when a page changes its video source', async () => {
    vi.useFakeTimers(); await call('video', { page: 'p1', action: 'watch' });
    browser.next = { spaceId: 1, value: { found: true, time: 0, source: 'new-video' } };
    await advance(15000);
    expect(world.status().watching).toBe(null); expect(deferred).toHaveLength(0);
  });
  it('keeps every completed mosaic in order while the bot is busy', async () => {
    vi.useFakeTimers(); await call('video', { page: 'p1', action: 'watch' });
    await advance(15000);
    await advance(15000);
    expect(deferred).toHaveLength(2); expect(deferred[0].render()).not.toBe(null); expect(deferred[1].render()).not.toBe(null);
    expect(deferred[0].render()).toBe(null);
  });
  it('keeps playing by default for old configurations and retains only the four newest scenes', async () => {
    expect(EGO_DEFAULTS.video.smoothWatch).toBe(true);
    delete cfg.video.smoothWatch;
    vi.useFakeTimers();
    browser.updatedAt = Date.now();
    await call('video', { page: 'p1', action: 'watch' });
    await advance(90_000);
    expect(world.status().watching).toBe('p1');
    const operations = browser.calls.filter(call => call.op === 'video');
    expect(operations.filter(call => call.args.action === 'play')).toHaveLength(1);
    expect(operations.some(call => call.args.action === 'pause' || call.args.holdPlayback)).toBe(false);
    expect(deferred).toHaveLength(4);
    for (const [index, item] of deferred.entries()) {
      const scene = await item.render();
      expect(scene).toMatchObject({ text: expect.stringContaining(`"batch":${index + 3}`) });
      expect(scene).toMatchObject({ text: index === 0 ? expect.stringContaining('batches=2, from=10s, to=40s') : expect.not.stringContaining('Skipped video scenes') });
    }
  });
  it('keeps sampling while a scene waits for Bilibili metadata, and flushes partial results on deadline', async () => {
    vi.useFakeTimers();
    const original = browser.run.bind(browser);
    let polls = 0;
    browser.run = async (op, args) => {
      if (args.action === 'watch-enrichment') {
        if (++polls > 1) throw new Error('Optional bridge read temporarily unavailable.');
        return { spaceId: 1, value: { first: { complete: false, value: { bilibili: { subtitleStatus: 'available' } } } } };
      }
      const receipt = await original(op, args);
      if (args.action === 'look' && args.batch === 1) receipt.value.enrichmentId = 'first';
      return receipt;
    };
    await call('video', { page: 'p1', action: 'watch' });
    await advance(25_000);
    expect(deferred).toHaveLength(0);
    expect(browser.calls.filter(call => call.args.action === 'sample' && call.args.batch === 2)).toHaveLength(2);
    await advance(2_000);
    const scene = await deferred[0].render();
    expect(scene).toMatchObject({ text: expect.stringContaining('"enrichmentIncomplete":true') });
    expect(scene).toMatchObject({ text: expect.stringContaining('"subtitleStatus":"available"') });
  });
  it('retries optional metadata after a page evaluation timeout without halting the World', async () => {
    vi.useFakeTimers();
    const original = browser.run.bind(browser);
    let polls = 0;
    browser.run = async (op, args) => {
      if (args.action === 'watch-enrichment') {
        expect(args.spaceId).toBe(1);
        if (++polls === 1) return { error: 'Page evaluation timed out', code: 'EGO_PAGE_EVALUATION_TIMED_OUT', uncertain: true };
        return { spaceId: 1, value: { first: { complete: true, value: { bilibili: { subtitleStatus: 'available' } } } } };
      }
      const receipt = await original(op, args);
      if (args.action === 'look') receipt.value.enrichmentId = 'first';
      return receipt;
    };
    await call('video', { page: 'p1', action: 'watch' });
    await advance(16_500);
    expect(polls).toBe(1);
    expect(world.status()).toMatchObject({ halted: false, connected: true, watching: 'p1' });
    expect(deferred).toHaveLength(0);
    await advance(2_999);
    expect(polls).toBe(1);
    await advance(1);
    expect(polls).toBe(2);
    const scene = await deferred[0].render();
    expect(scene).toMatchObject({ text: expect.stringContaining('"subtitleStatus":"available"') });
    expect(scene).toMatchObject({ text: expect.not.stringContaining('enrichmentIncomplete') });
  });
  it.each([
    ['the operator took control', { error: 'Operator took control', code: 'EGO_TASK_SPACE_USER_IN_CONTROL' }],
    ['the receipt comes from a different Space', { spaceId: 2, value: { first: { complete: true, value: {} } } }],
  ])('withdraws optional scenes if an enrichment poll reports %s', async (_reason, reply) => {
    vi.useFakeTimers();
    const original = browser.run.bind(browser);
    browser.run = async (op, args) => {
      if (args.action === 'watch-enrichment') return reply;
      const receipt = await original(op, args);
      if (args.action === 'look') receipt.value.enrichmentId = 'first';
      return receipt;
    };
    await call('video', { page: 'p1', action: 'watch' });
    await advance(18_000);
    expect(world.status()).toMatchObject({ halted: false, watching: null });
    expect(deferred).toHaveLength(0);
    const calls = browser.calls.length;
    await advance(30_000);
    expect(browser.calls).toHaveLength(calls);
  });
  it('releases a captured scene without retrying optional reads when the Ego app is missing', async () => {
    vi.useFakeTimers();
    const original = browser.run.bind(browser);
    let polls = 0;
    browser.run = async (op, args) => {
      if (args.action === 'watch-enrichment') {
        polls++;
        return { error: 'Failed to start ego lite', code: 'EGO_APP_NOT_FOUND' };
      }
      const receipt = await original(op, args);
      if (args.action === 'look' && args.batch === 1) receipt.value.enrichmentId = 'first';
      return receipt;
    };
    await call('video', { page: 'p1', action: 'watch' });
    await advance(18_000);
    expect(await deferred[0].render()).toMatchObject({ text: expect.stringContaining('"enrichmentIncomplete":true') });
    expect(world.status()).toMatchObject({ halted: false, watching: 'p1' });
    await advance(15_000);
    expect(polls).toBe(1);
  });
  it('pauses at a bounded scene backlog and resumes after delivery without resetting collection', async () => {
    cfg.video.smoothWatch = false;
    vi.useFakeTimers(); await call('video', { page: 'p1', action: 'watch' });
    await advance(60000); expect(deferred).toHaveLength(4);
    expect(browser.calls.at(-1)?.args).toMatchObject({ action: 'pause', preserveFrames: true });
    const count = browser.calls.length; await advance(30000); expect(browser.calls).toHaveLength(count);
    expect(deferred[0].render()).not.toBe(null); await (world as any).queue;
    expect(browser.calls.at(-1)?.args.action).toBe('play'); expect(world.status().watching).toBe('p1');
    await advance(15000); expect(deferred).toHaveLength(5);
    for (const scene of deferred.slice(1)) expect(scene.render()).not.toBe(null);
  });
  it('retries ordinary renewal failures without discarding scenes and passes the active page to foreground commands', async () => {
    cfg.video.smoothWatch = false;
    const run = browser.run.bind(browser);
    let renewals = 0;
    browser.run = async (op, args) => {
      const result = await run(op, args);
      if (args.action === 'play' && args.resetFrames) result.value.renewDanmakuWatch = true;
      if (args.action === 'watch-renew' && ++renewals === 1) return { spaceId: 1, error: 'temporary failure', code: 'EGO_OPERATION_FAILED' };
      return result;
    };
    vi.useFakeTimers(); await call('video', { page: 'p1', action: 'watch', danmaku: false });
    await advance(60000);
    expect(deferred).toHaveLength(4);
    const count = browser.calls.length;
    await advance(30000);
    expect(browser.calls.slice(count)).toHaveLength(6);
    expect(browser.calls.slice(count).every(call => call.args.action === 'watch-renew')).toBe(true);
    expect(world.status()).toMatchObject({ watching: 'p1', connected: true, halted: false });
    await call('open', { url: 'https://example.com' });
    expect(browser.calls.at(-1)).toMatchObject({ op: 'open', args: { danmakuWatchPage: 'p1' } });
    expect(await deferred[0].render()).not.toBe(null);
    await (world as any).queue;
    expect(browser.calls.at(-1)?.args.action).toBe('play');
    for (const scene of deferred.slice(1)) expect(await scene.render()).not.toBe(null);
    await call('handoff');
    expect(browser.calls.at(-1)).toMatchObject({ op: 'handoff', args: { page: 'p1' } });
  });
  it('does not resume playback from backlog delivery after an explicit pause', async () => {
    cfg.video.smoothWatch = false;
    vi.useFakeTimers(); await call('video', { page: 'p1', action: 'watch' }); await advance(60000);
    await call('video', { page: 'p1', action: 'pause' });
    const count = browser.calls.length;
    for (const scene of deferred) expect(scene.render()).toBe(null);
    await (world as any).queue; await advance(30000); expect(browser.calls).toHaveLength(count);
  });
  it('does not let play bypass a full observation queue', async () => {
    cfg.video.smoothWatch = false;
    vi.useFakeTimers(); await call('video', { page: 'p1', action: 'watch' }); await advance(60000);
    const count = browser.calls.length;
    const result = await call('video', { page: 'p1', action: 'play' });
    expect(result.text).toContain('resume automatically'); expect(browser.calls).toHaveLength(count);
  });
  it('stops collection if its first sample fails', async () => {
    const original = browser.run.bind(browser);
    browser.run = async (op, args) => args.action === 'sample' ? { error: 'first capture failed' } : original(op, args);
    expect((await call('video', { page: 'p1', action: 'watch' })).failed).toBe(true);
    expect(world.status().watching).toBe(null); expect(deferred).toHaveLength(0);
  });
  it('delivers nine actual frames per batch and shared boundaries despite slow receipts and enrichment', async () => {
    vi.useFakeTimers(); cfg.video.maxFrames = 9; cfg.video.smoothWatch = false;
    let updatedAt = Date.now();
    const video = { tagName: 'VIDEO', currentSrc: 'video1', currentTime: 0, readyState: 4, videoWidth: 640, videoHeight: 360,
      duration: 600, paused: false, ended: false, textTracks: [], play() { this.paused = false; }, pause() { this.paused = true; } };
    const op = runInNewContext(`(${videoOperation.toString()})`, { Date, Image: class { async decode() {} }, document: {
      querySelectorAll: () => [video], createElement: () => ({ getContext: () => ({ drawImage() {}, fillRect() {}, fillText() {} }),
        toDataURL: () => 'data:image/jpeg;base64,anBlZw==' }),
    } });
    let delayed = false;
    browser.run = async (_operation, args) => {
      if (!video.paused) video.currentTime += (Date.now() - updatedAt) / 1000;
      updatedAt = Date.now();
      const value = await op(args);
      // Model a slow subtitle/danmaku response after the first mosaic has been captured.
      const delay = args.action === 'look' && !delayed ? (delayed = true, 11500) : 300;
      await new Promise(resolve => setTimeout(resolve, delay));
      return { spaceId: 1, value: { ...value, frameId: 'frame1' } };
    };
    const start = call('video', { page: 'p1', action: 'watch' });
    await vi.advanceTimersByTimeAsync(1000); expect((await start).blobs).toBeUndefined();
    await vi.advanceTimersByTimeAsync(45000);
    expect(deferred.length).toBeGreaterThanOrEqual(2);
    const batches = [];
    for (const scene of deferred.slice(0, 2)) {
      const rendered = await scene.render(); expect(rendered && typeof rendered !== 'string' && rendered.blobs).toHaveLength(1);
      if (!rendered || typeof rendered === 'string') throw new Error('Missing mosaic');
      batches.push(JSON.parse(rendered.text.slice(rendered.text.indexOf('\n', rendered.text.indexOf('totalChars=')) + 1)));
    }
    expect(batches.map(batch => batch.frameCount)).toEqual([9, 9]);
    expect(batches[0].frameTimes.at(-1)).toBe(batches[1].frameTimes[0]);
    expect(batches[0].frameTimes[0]).toBeCloseTo(0.3);
    expect(batches[0].frameTimes.at(-1) - batches[0].frameTimes[0]).toBeCloseTo(15, 1);
    expect(batches[0].frameTimes.every((t: number, i: number, times: number[]) => i === 0 || t > times[i - 1])).toBe(true);
    expect(batches[1].frameTimes.every((t: number, i: number, times: number[]) => i === 0 || t - times[i - 1] < 2)).toBe(true);
    const stopping = world.stop(); await vi.advanceTimersByTimeAsync(1000); await stopping;
  });
  it('invalidates an undelivered scene when the World stops', async () => {
    vi.useFakeTimers(); await call('video', { page: 'p1', action: 'watch' });
    await advance(15000);
    await world.stop(); expect(deferred[0].render()).toBe(null);
  });
  it('starts a new mosaic history for each explicit watch session', async () => {
    await call('video', { page: 'p1', action: 'watch' });
    expect(browser.calls.find(c => c.op === 'video' && c.args.action === 'play')?.args.resetFrames).toBe(true);
  });
  it('does not poll after an operator-controlled Space error', async () => {
    vi.useFakeTimers(); await call('video', { page: 'p1', action: 'watch' });
    browser.next = { error: 'inactive', code: 'EGO_TASK_SPACE_INACTIVE' };
    await advance(15000);
    const count = browser.calls.length; await advance(60000);
    expect(browser.calls.length).toBe(count); expect(deferred).toHaveLength(0);
  });
  it('serializes concurrent tool calls, including operations after an abort', async () => {
    let active = 0, max = 0;
    const original = browser.run.bind(browser);
    browser.run = async (op, args) => { active++; max = Math.max(max, active); await new Promise(r => setTimeout(r, 5)); const result = await original(op, args); active--; return result; };
    await Promise.all([call('tabs'), call('tabs'), call('tabs')]); expect(max).toBe(1);
  });
});
