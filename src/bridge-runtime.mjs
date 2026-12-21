/** Executed by the official ego-browser Node runtime, whose helpers are globals. */
import { videoOperation } from './video-page.mjs';
import { bilibiliDanmaku, bilibiliDanmakuRequests, decodeDanmakuSegment } from './bilibili-danmaku.mjs';
import { bilibiliComments } from './bilibili-comments.mjs';
import { douyinDanmaku } from './douyin-danmaku.mjs';
import { selectDanmaku } from './danmaku-selection.mjs';
import { downloadFile, uploadFile } from './file-transfer.mjs';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';

const PLAYBACK_IFRAME_BUDGET_MS = 2000;
const HANDOFF_CLEANUP_BUDGET_MS = 1000;

function errorCode(error) {
  for (let e = error, i = 0; e && i < 5; e = e.cause, i++) {
    if (typeof e.error_code === 'string' && e.error_code) return e.error_code;
    if (typeof e.code === 'string' && e.code) return e.code;
  }
}
function isPlaybackSpaceFailure(error) {
  return /^EGO_TASK_(SPACE_|HOST_)/.test(errorCode(error) ?? '');
}
function isBilibili(hostname) {
  return /(^|\.)bilibili\.com$/.test(hostname);
}
async function watchBilibiliDanmaku(page, action) {
  try { await page.evaluate(bilibiliDanmakuRequests, action); }
  catch (error) { if (errorCode(error)?.startsWith('EGO_TASK_') || error.mayHaveLateEffects) throw error; }
}
async function cleanupBeforeHandoff(task, pageLabel) {
  if (!pageLabel) return;
  let timer;
  try {
    const cleanup = task.page(pageLabel).cdp('Runtime.evaluate', {
      expression: `(${bilibiliDanmakuRequests})('stop')`,
      returnByValue: true,
    }, { timeout: HANDOFF_CLEANUP_BUDGET_MS });
    const deadline = new Promise(resolve => { timer = setTimeout(resolve, HANDOFF_CLEANUP_BUDGET_MS); });
    await Promise.race([cleanup, deadline]);
  } catch { /* The page-side lease expires even if cleanup fails. */ }
  finally { clearTimeout(timer); }
}
// Ego serializes native calls, including CDP on other tabs, while a navigation is pending.
async function renewWatchLease(task, pageLabel, commandTimeoutMs) {
  try {
    await task.page(pageLabel).cdp('Runtime.evaluate', {
      expression: `(${bilibiliDanmakuRequests})('renew', ${JSON.stringify(commandTimeoutMs ?? null)})`, returnByValue: true,
    }, { timeout: 1000 });
  } catch (error) {
    if (isPlaybackSpaceFailure(error)) throw error;
  }
}
export async function execute({ operation, args }) {
  if (operation === 'evaluate' && args.allowPageScripts !== true) {
    return { error: 'Page JavaScript is disabled in the Ego settings.', code: 'EGO_PAGE_SCRIPTS_DISABLED', uncertain: false };
  }
  let task;
  try {
    const checkPlayback = operation === 'tabs' && Array.isArray(args.playback);
    if (checkPlayback && (!Number.isSafeInteger(args.spaceId) || args.spaceId <= 0)) {
      throw new Error('Playback check requires an existing Space id.');
    }
    if (operation === 'control-status') {
      // Observe the same existing Space. Never claim, take over, or create one.
      if (!Number.isSafeInteger(args.spaceId) || args.spaceId <= 0) throw new Error('Control check requires an existing Space id.');
      const space = (await listTaskSpaces()).find(space => space.id === args.spaceId);
      if (!space) return { error: `task space not found: ${args.spaceId}`, code: 'EGO_TASK_SPACE_NOT_FOUND', uncertain: false };
      if (space.ownership !== 'agent') return { spaceId: space.id, value: { control: space.ownership === 'agentDelegatedToUser' ? 'user' : 'inactive' } };
      task = await taskSpace(space.id);
      await task.waitForControl({ interval: 1, timeout: 1 });
      return { spaceId: task.spaceId, value: { control: 'agent' } };
    }
    if (operation === 'resume') {
      // Only an authenticated operator panel can dispatch this operation.
      try { task = await takeOverTaskSpace(args.spaceId); }
      catch (error) {
        if (errorCode(error) !== 'EGO_TASK_SPACE_INACTIVE') throw error;
        task = await claimTaskSpace(args.spaceId);
      }
    } else {
      task = await taskSpace(args.spaceId ?? args.spaceName);
    }
    if (args.danmakuWatchPage) await renewWatchLease(task, args.danmakuWatchPage, args.danmakuWatchLeaseMs);
    let value;
    if (operation === 'connect' || operation === 'resume') value = { name: task.name, pages: await inventory(task) };
    else if (operation === 'tabs') {
      const pages = await inventory(task);
      if (checkPlayback) {
        const labels = new Set(pages.map(page => page.page));
        const playing = [];
        for (const target of args.playback) {
          try {
            const state = labels.has(target.page) && await runVideo(task, task.page(target.page), { ...target, action: 'playback-status' });
            playing.push(state?.playing === true);
          } catch (error) {
            if (isPlaybackSpaceFailure(error)) throw error;
            playing.push(null);
          }
        }
        value = { playing };
      } else value = pages;
    }
    else if (operation === 'handoff') {
      await cleanupBeforeHandoff(task, args.page);
      await task.handOff(); value = { handedOff: true };
    }
    else if (operation === 'finish') { value = await task.finish({ keep: [] }); }
    else if (operation === 'open') {
      // A New Tab URL may hide an extension target that Ego cannot attach to.
      const blank = (await task.tabs()).find(t => t.label && t.openedBy === 'agent' && t.url === 'about:blank');
      const page = blank ? task.page(blank.label) : await task.newPage();
      // The label survives failed navigation, allowing later inspection or closure.
      try {
        await page.goto(args.url, { timeout: 30000 });
        value = { page: page.label, url: await page.url(), snapshot: await page.snapshot() };
      } catch (error) {
        const code = errorCode(error);
        if (code?.startsWith('EGO_TASK_') || error?.mayHaveLateEffects) throw error;
        return { spaceId: task.spaceId, pageLabel: page.label, error: `page=${page.label}: ${error?.message ?? String(error)}`, code: code ?? 'EGO_OPERATION_FAILED' };
      }
    } else {
      const tabs = await task.tabs();
      const entry = tabs.find(t => t.label === args.page);
      if (!entry) throw new Error(`Unknown managed page ${args.page}. Use ego_tabs for current page labels.`);
      const page = task.page(args.page);
      if (args.stopWatching && isBilibili(new URL(entry.url ?? 'about:blank').hostname)) await watchBilibiliDanmaku(page, 'stop');
      switch (operation) {
        case 'read': value = await page.snapshot({ scope: args.fullPage === true ? 'full_page' : 'only_within_viewport' }); break;
        case 'navigate': await page.goto(args.url, { timeout: 30000 }); value = await page.snapshot(); break;
        case 'click': {
          const receipt = await page.click(args.selector, { label: 'operate page element' });
          value = { receipt, snapshot: await page.snapshot(), pages: await inventory(task) }; break;
        }
        case 'fill': await page.fill(args.selector, args.text); value = await page.snapshot(); break;
        case 'upload': value = await uploadFile(page, args); break;
        case 'download': value = await downloadFile(task, page, args); break;
        case 'press': await page.press(args.selector, args.key); value = await page.snapshot(); break;
        case 'scroll': await page.mouse.move(args.x ?? 500, args.y ?? 400); await page.mouse.wheel(0, args.deltaY, { label: 'scroll page content' }); value = await page.snapshot(); break;
        case 'evaluate':
          if (typeof args.expression !== 'string' || !args.expression.trim()) throw new Error('expression must be a non-empty string.');
          value = await page.evaluate(args.expression); break;
        case 'shot': {
          value = { ...(await capturePage(task, page, args)), url: await page.url() }; break;
        }
        case 'close':
          if (entry.openedBy !== 'agent') throw new Error('This page is user-owned; it cannot be closed by this World.');
          await page.close(); value = { closed: args.page }; break;
        case 'video': {
          const bilibili = isBilibili(new URL(entry.url || 'about:blank').hostname);
          const startingWatch = args.action === 'play' && args.collecting && args.resetFrames;
          if (bilibili) {
            if (args.action === 'watch-stop' || args.action === 'seek' || (args.action === 'pause' && !args.preserveFrames)) {
              await watchBilibiliDanmaku(page, 'stop');
            } else if (startingWatch || args.renewDanmakuWatch) {
              await watchBilibiliDanmaku(page, 'start');
            }
          }
          if (args.action === 'watch-stop' || args.action === 'watch-renew') break;
          value = await runVideo(task, page, args);
          if (bilibili && startingWatch && value.found) value.renewDanmakuWatch = true;
          break;
        }
        case 'bilibili': value = await page.evaluate(args.action === 'comments' ? bilibiliComments : bilibiliQuery, args); break;
        default: throw new Error(`Unsupported operation ${operation}`);
      }
    }
    if (args.danmakuWatchPage) await renewWatchLease(task, args.danmakuWatchPage).catch(() => {});
    return { spaceId: task.spaceId, value: value ?? null };
  } catch (error) {
    // Once a Space is selected, diagnostics can include page text. A generic code
    // keeps the host's legacy transport fallbacks from interpreting that text.
    const code = errorCode(error) ?? (task ? 'EGO_OPERATION_FAILED' : undefined);
    const evaluation = code === 'EGO_PAGE_EVALUATION_TIMED_OUT' ? {
      page: args.page,
      timeoutMs: Number.isFinite(error.timeoutMs) ? error.timeoutMs : undefined,
      executionStopped: typeof error.executionStopped === 'boolean' ? error.executionStopped : undefined,
      pageResponsive: typeof error.pageResponsive === 'boolean' ? error.pageResponsive : undefined,
      mayHaveLateEffects: typeof error.mayHaveLateEffects === 'boolean' ? error.mayHaveLateEffects : undefined,
    } : undefined;
    return { spaceId: task?.spaceId, error: error?.message ?? String(error), code, uncertain: !!evaluation || !!error?.mayHaveLateEffects, ...(evaluation ? { evaluation } : {}) };
  }
}
async function inventory(task) {
  return (await task.tabs()).map(({ label, url, title, active, openedBy }) => ({ page: label, url, title, active, openedBy }));
}
async function capturePage(task, page, args) {
  let restoredWindow = false;
  if (args.restoreMinimized) {
    await page.info();
    const window = await task.cdp('Browser.getWindowForTarget', { targetId: page.targetId });
    if (window.bounds.windowState === 'minimized') {
      await task.cdp('Browser.setWindowBounds', { windowId: window.windowId, bounds: { windowState: 'normal' } });
      restoredWindow = true;
    }
  }
  await page.screenshot({ path: args.screenshotFile });
  return { image: { base64: (await readFile(args.screenshotFile)).toString('base64'), mime: 'image/png' }, restoredWindow };
}
async function runVideo(task, page, args) {
  if (args.action === 'watch-enrichment') return page.evaluate(collectVideoEnrichment, args.ids);
  const checkingPlayback = args.action === 'playback-status';
  const cdp = (method, params) => page.cdp(method, params);
  let state = await scanVideo(cdp, args);
  if (!state) {
    // OOPIFs are separate targets and absent from the parent Page.getFrameTree.
    await page.info();
    const { targetInfos } = await task.cdp('Target.getTargets', { filter: [{ type: 'iframe' }, { exclude: true }] });
    const owned = new Set([page.targetId]);
    const descendants = [];
    for (let pass = 0; pass <= targetInfos.length; pass++) {
      for (const target of targetInfos) if (owned.has(target.parentId) && !owned.has(target.targetId)) { owned.add(target.targetId); descendants.push(target); }
    }
    // A previously located OOPIF can usually be addressed by its frame id.
    if (checkingPlayback && args.frameId) {
      descendants.sort((first, second) => Number(second.targetId === args.frameId) - Number(first.targetId === args.frameId));
    }
    let uncheckedFrameError;
    for (const target of descendants) {
      let sessionId;
      let canDetach = true;
      try {
        const iframeDeadline = checkingPlayback ? Date.now() + PLAYBACK_IFRAME_BUDGET_MS : Infinity;
        const attachOptions = checkingPlayback ? { timeout: PLAYBACK_IFRAME_BUDGET_MS } : undefined;
        ({ sessionId } = await page.cdp('Target.attachToTarget', { targetId: target.targetId, flatten: false }, attachOptions));
        state = await scanVideo((method, params) => childCdp(page, sessionId, method, params, iframeDeadline), args);
      } catch (error) {
        if (checkingPlayback && !isPlaybackSpaceFailure(error)) {
          uncheckedFrameError ??= error;
          continue;
        }
        canDetach = !checkingPlayback && !String(errorCode(error) ?? '').startsWith('EGO_TASK_') && !error.mayHaveLateEffects;
        throw error;
      } finally {
        if (sessionId && canDetach) {
          const detachOptions = checkingPlayback ? { timeout: PLAYBACK_IFRAME_BUDGET_MS } : undefined;
          try { await page.cdp('Target.detachFromTarget', { sessionId }, detachOptions); }
          catch (error) { if (!checkingPlayback || isPlaybackSpaceFailure(error)) throw error; }
        }
      }
      if (state) break;
    }
    if (!state && uncheckedFrameError) throw uncheckedFrameError;
  }
  if (!state) {
    if (checkingPlayback) return { found: false, playing: false };
    if (args.frameId) throw new Error('Video frame no longer exists or contains no matching video. Inspect again without frameId.');
    return { found: false, message: 'No HTML5 video found in accessible frames. The player may still be loading or use a different media surface.' };
  }
  const capturedScene = (args.action === 'look' || state.batchComplete) && !state.samplePending;
  if (capturedScene && !state.image) {
    const shot = await capturePage(task, page, args);
    state.image = shot.image; state.restoredWindow = shot.restoredWindow;
    state.capture = 'viewport-fallback';
    state.captureNote = 'Video pixels could not be read (CORS/DRM/not ready). This image is the page viewport at capture time; it may not show the video.';
  }
  const hostname = capturedScene ? new URL(await page.url()).hostname : '';
  const bilibili = isBilibili(hostname);
  const douyin = /(^|\.)douyin\.com$/.test(hostname);
  const danmakuReader = args.danmaku === false ? null : bilibili
    ? `range => (${bilibiliDanmaku})(range, ${decodeDanmakuSegment}, ${selectDanmaku}, ${bilibiliDanmakuRequests})`
    : douyin ? `range => (${douyinDanmaku})(range, ${selectDanmaku})` : null;
  if (bilibili || danmakuReader) {
    const range = { time: state.time, since: args.since <= state.time ? args.since : Math.max(0, state.time - 15) };
    if (args.smoothWatch) {
      const id = randomUUID();
      const job = JSON.stringify({ id, range });
      try {
        await page.evaluate(`(${startVideoEnrichment})(${job}, ${bilibili ? bilibiliSubtitles : 'null'}, ${danmakuReader ?? 'null'})`);
        state.enrichmentId = id;
      } catch (error) {
        if (errorCode(error)?.startsWith('EGO_TASK_') || error.mayHaveLateEffects) throw error;
        state.enrichmentIncomplete = true;
      }
    } else {
      if (bilibili) {
        try { state.bilibili = await page.evaluate(bilibiliSubtitles, range); }
        catch (error) { if (errorCode(error)?.startsWith('EGO_TASK_') || error.mayHaveLateEffects) throw error; state.subtitleError = error.message; }
      }
      if (danmakuReader) {
        try { state.danmaku = await page.evaluate(`(${danmakuReader})(${JSON.stringify(range)})`); }
        catch (error) { if (errorCode(error)?.startsWith('EGO_TASK_') || error.mayHaveLateEffects) throw error; state.danmaku = { status: 'unavailable', error: error.message }; }
      }
    }
  }
  return state;
}
// Page-scoped jobs reuse the site's session. Only scheduling and reading results occupy the CLI queue.
function startVideoEnrichment({ id, range }, readSubtitles, readDanmaku) {
  const jobs = globalThis.__corticoEgoVideoEnrichment ??= new Map();
  // The host retains at most four scenes. Reserve room for the new one before it can evict the oldest.
  if (jobs.size >= 4) jobs.delete(jobs.keys().next().value);
  const job = { url: location.href, remaining: Number(Boolean(readSubtitles)) + Number(Boolean(readDanmaku)), value: {} };
  jobs.set(id, job);
  if (readSubtitles) void readSubtitles(range).then(
    value => { job.value.bilibili = value; },
    error => { job.value.subtitleError = error.message; },
  ).finally(() => { job.remaining--; });
  if (readDanmaku) void readDanmaku(range).then(
    value => { job.value.danmaku = value; },
    error => { job.value.danmaku = { status: 'unavailable', error: error.message }; },
  ).finally(() => { job.remaining--; });
  return true;
}
function collectVideoEnrichment(ids) {
  const jobs = globalThis.__corticoEgoVideoEnrichment;
  return Object.fromEntries(ids.map(id => {
    const job = jobs?.get(id);
    if (!job || job.url !== location.href) {
      jobs?.delete(id);
      return [id, null];
    }
    if (!job.remaining) jobs.delete(id);
    return [id, { complete: !job.remaining, value: job.value }];
  }));
}
let childMessageId = 1;
async function childCdp(page, sessionId, method, params, iframeDeadline) {
  const remaining = iframeDeadline - Date.now();
  if (remaining > 0) {
    const id = childMessageId++;
    const options = Number.isFinite(remaining) ? { timeout: remaining } : undefined;
    await page.cdp('Target.sendMessageToTarget', { sessionId, message: JSON.stringify({ id, method, params }) }, options);
    const deadline = Math.min(Date.now() + 12000, iframeDeadline);
    while (Date.now() < deadline) {
      for (const event of await page.events()) {
        if (event.method !== 'Target.receivedMessageFromTarget' || event.params?.sessionId !== sessionId) continue;
        const message = JSON.parse(event.params.message);
        if (message.id !== id) continue;
        if (message.error) throw new Error(message.error.message);
        return message.result;
      }
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  }
  throw Object.assign(new Error(`Iframe CDP ${method} timed out; it may have late effects.`), { mayHaveLateEffects: true });
}
async function scanVideo(cdp, args) {
  const tree = await cdp('Page.getFrameTree');
  const frames = [];
  function visit(item) { frames.push(item.frame); for (const child of item.childFrames ?? []) visit(child); }
  visit(tree.frameTree);
  // Frame ids are returned to the caller and revalidated on each round.
  const candidates = args.frameId ? frames.filter(f => f.id === args.frameId) : frames;
  for (const frame of candidates) {
    const world = await cdp('Page.createIsolatedWorld', { frameId: frame.id, worldName: 'cortico-ego-video' });
    const expression = `(${videoOperation.toString()})(${JSON.stringify(args)})`;
    const result = await cdp('Runtime.evaluate', { expression, contextId: world.executionContextId, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    const state = result.result?.value;
    if (!state?.found) continue;
    state.frameId = frame.id;
    return state;
  }
  return null;
}
async function bilibiliSubtitles({ time, since }) {
  if (!/(^|\.)bilibili\.com$/.test(location.hostname)) return null;
  const st = window.__INITIAL_STATE__;
  const info = st?.videoData ?? st?.epInfo;
  const bvid = info?.bvid ?? st?.bvid, aid = info?.aid ?? st?.aid;
  const part = Number(new URL(location.href).searchParams.get('p') ?? 1);
  const cid = info?.pages?.[part - 1]?.cid ?? info?.cid ?? st?.cid;
  if (!cid || (!aid && !bvid)) return { subtitleStatus: 'missing-video-identifiers' };
  const key = `${aid ?? bvid}:${cid}`;
  const cache = window.__corticoEgoBiliCache ??= {};
  const getJson = async (url, credentials = 'include') => {
    const r = await fetch(url, { credentials, signal: AbortSignal.timeout(6000) });
    if (!r.ok) throw new Error(`Subtitle HTTP ${r.status}`);
    return r.json();
  };
  if (cache.key !== key || Date.now() - cache.loadedAt > 60000) {
    const request = performance.getEntriesByType('resource').map(r => r.name).reverse().find(url => {
      try { const u = new URL(url); return u.hostname === 'api.bilibili.com' && /\/x\/player\/(wbi\/)?v2$/.test(u.pathname) && u.searchParams.get('cid') === String(cid); } catch { return false; }
    });
    const meta = await getJson(request ?? `https://api.bilibili.com/x/player/v2?cid=${cid}&${aid ? `aid=${aid}` : `bvid=${bvid}`}`);
    if (meta.code !== 0) return { subtitleStatus: `Bilibili API ${meta.code}: ${meta.message}` };
    const tracks = meta.data?.subtitle?.subtitles ?? [];
    const selected = tracks.find(t => /zh|cn/i.test(t.lan)) ?? tracks[0];
    let lines = [];
    if (selected?.subtitle_url) {
      const url = new URL(selected.subtitle_url, location.href);
      if (url.protocol !== 'https:') throw new Error('Invalid subtitle URL');
      lines = (await getJson(url.href, 'omit')).body ?? [];
    }
    Object.assign(cache, { key, lines, language: selected?.lan, loadedAt: Date.now(), available: tracks.map(t => t.lan) });
  }
  return { title: info?.title, bvid, cid, language: cache.language, available: cache.available,
    subtitleStatus: cache.lines.length ? 'available' : 'no-subtitles-returned',
    subtitles: cache.lines.filter(l => l.from <= time && l.to >= since).slice(-100).map(l => ({ from: l.from, to: l.to, text: String(l.content).slice(0, 2000) })) };
}
async function bilibiliQuery(args) {
  if (!/(^|\.)bilibili\.com$/.test(location.hostname)) throw new Error('Open a Bilibili page first.');
  const st = window.__INITIAL_STATE__;
  const info = st?.videoData;
  let url;
  if (args.action === 'search') url = `https://api.bilibili.com/x/web-interface/search/type?search_type=video&keyword=${encodeURIComponent(args.query)}&page=1`;
  else if (args.action === 'related') url = `https://api.bilibili.com/x/web-interface/archive/related?bvid=${encodeURIComponent(args.bvid ?? info?.bvid ?? '')}`;
  else throw new Error('Unsupported Bilibili query action.');
  const response = await fetch(url, { credentials: 'include', signal: AbortSignal.timeout(8000) });
  if (!response.ok) throw new Error(`Bilibili HTTP ${response.status}`);
  const json = await response.json();
  if (json.code !== 0) throw new Error(`Bilibili API ${json.code}: ${json.message}`);
  const data = args.action === 'search' ? json.data?.result : json.data;
  return (data ?? []).slice(0, 10).map(i => ({ bvid: i.bvid, title: String(i.title).replace(/<[^>]*>/g, ''), author: i.author ?? i.owner?.name, url: `https://www.bilibili.com/video/${i.bvid}` }));
}
