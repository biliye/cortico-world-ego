import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import type { EventOrigin, ToolCallContext, ToolDef, ToolOutcome, World, WorldHost, WorldWebUiDecl } from 'cortico/core/types.ts';
import { mimeOfHandle } from 'cortico/core/blobs.ts';
import { nowIso } from 'cortico/core/util.ts';
import { CliBridge, type EgoBridge, type BridgeReceipt, type EvaluationTimeout } from './bridge.ts';
import { EGO_DEFAULTS, bounded, egoConfigGroup, type EgoConfigSection } from './config.ts';
import { EGO_TOOL_DECLS } from './tools.ts';
import { AutoBridge, HelperBridge, type HelperStatus } from './helper-bridge.ts';
import { prepareHelperLauncher } from './helper-launcher.ts';
import { isConnectionFailure, missingSpaceId, normalizeFailure, normalizeSavedFailure, PAGE_SCRIPTS_DISABLED } from './failures.ts';
import { MAX_FILE_BYTES, safeFilename } from './file-transfer.mjs';
import { captureOptions, samplingOverride, samplingPlan, samplingSummary, targetOffset, type SamplingOverride, type SamplingPlan } from './sampling.ts';
import { EgoSearch } from './search.ts';
import type { SearchRequest } from './search-http.ts';
import { SEARCH_SECRETS, isWebSearchProvider, validateSearchSettings, type SearchSettings } from './search-settings.ts';
const ENV_PROMPT_FILE = fileURLToPath(new URL('./ENV_PROMPT.md', import.meta.url));
const RESULT_SESSION_REQUIRED = 'This session cannot receive Ego result events. Use this tool in the main session.';
const PAGE_SCRIPTS_HELP = 'Page JavaScript is disabled in the Ego settings. If the task needs it, ask the operator to enable and save “允许 Coo 执行页内 JavaScript” (“Allow Coo to run JavaScript in pages”) in Ego 浏览器 → 配置 (Ego Browser → Config), then click “重载系统前缀” (Reload system prefix) on the Prompts page.';
const UPLOAD_RETENTION_MS = 24 * 60 * 60 * 1000;
const DOWNLOAD_EXTENSIONS: Readonly<Record<string, string>> = {
  'image/jpeg': '.jpg', 'image/png': '.png', 'image/gif': '.gif', 'image/webp': '.webp',
  'image/bmp': '.bmp', 'image/avif': '.avif', 'image/svg+xml': '.svg',
  'application/pdf': '.pdf', 'application/zip': '.zip',
};
const STOP_CODES = /EGO_TASK_SPACE_(USER_IN_CONTROL|INACTIVE|NAME_IN_USE|NOT_FOUND|NOT_SELECTED|UNAVAILABLE)|EGO_TASK_HOST_DISCONNECTED/;
const PLAYBACK_KEEPALIVE_MS = 10 * 60_000;
const PLAYBACK_RETRY_DELAYS_MS = [60_000, 120_000, 240_000];
interface PlaybackTarget { page: string; frameId?: string; selector?: string; index?: number }
interface WatchOptions { sampling?: SamplingOverride; danmaku?: boolean }
interface Watch {
  page: string; frameId?: string; selector?: string; index?: number; since: number; source?: string; generation: number;
  nextSampleAt: number; batch: number; targetIndex: number; lastTime: number; playbackRate: number;
  plan: SamplingPlan; override: WatchOptions; pendingOverride?: WatchOptions;
  smoothWatch: boolean; deferredScenes: number; skipped?: { batches: number; from: number; to: number };
  completed?: boolean; backpressured?: boolean; renewDanmakuWatch?: boolean;
}
interface PendingScene {
  page: string; from: number; to: number;
  value?: Record<string, unknown>; outcome?: ToolOutcome;
  enrichment?: { id: string; expiresAt: number };
}
const MAX_PENDING_SCENES = 4;
const VIDEO_ENRICHMENT_POLL_MS = 1500;
const VIDEO_ENRICHMENT_RETRY_MS = 3000;
const VIDEO_ENRICHMENT_PROBE_MS = 2000;
const VIDEO_ENRICHMENT_TIMEOUT_MS = 12_000;
const HELD_DANMAKU_RENEW_MS = 5000;
type VideoEnrichmentResults = Record<string, { complete: boolean; value: Record<string, unknown> } | null>;
const SPACE_RESET_HINT = 'Old page labels and refs are invalid; use ego_tabs and reopen needed pages. Video watching has not resumed. The failed operation was not replayed.';
interface SavedState { spaceId?: number; halted: boolean; reason: string; code?: string; spaceMissing?: boolean; uncertain?: boolean; observationTimeout?: boolean; evaluation?: EvaluationTimeout; evaluationRecoveryBlocked?: string; lastUnknownEvaluation?: EvaluationTimeout }
const UNKNOWN_EVALUATION_HINT = 'The timed-out script outcome remains unknown and it may still have late effects. Do not replay it automatically; inspect the current page and reconcile any submission before continuing. Video watching has not resumed.';
class BrowserCommandError extends Error {
  constructor(diagnostic: string, readonly toolText: string, readonly reported = false) { super(diagnostic); }
}
function publicFailureCode(code?: string, fallback = 'EGO_OPERATION_FAILED'): string {
  if (typeof code === 'string' && (isConnectionFailure(code) || STOP_CODES.exec(code)?.[0] === code
    || ['EGO_OPERATION_FAILED', 'EGO_COMMAND_TIMEOUT', 'EGO_DOWNLOAD_START_TIMEOUT', 'EGO_PAGE_EVALUATION_TIMED_OUT', 'UNCERTAIN'].includes(code))) return code;
  return fallback;
}
export interface EgoWorldOptions {
  cfg: EgoConfigSection; timezone: string; dataDir: string; botDir: string; bridge?: EgoBridge;
  secret?: (name: string) => string | undefined;
  storeSecret?: (name: string, value: string) => void;
  persistSearch?: (search: SearchSettings) => void;
  searchRequest?: SearchRequest;
}
export class EgoWorld implements World {
  readonly id = 'ego';
  private readonly bridge: EgoBridge;
  private readonly search: EgoSearch;
  private readonly spaceName: string;
  private readonly stateFile: string;
  private readonly helper: HelperBridge;
  private readonly helperDir: string;
  private readonly transport?: AutoBridge;
  private helperStatus: HelperStatus = 'offline';
  private launcherFile = '';
  private saved: SavedState = { halted: false, reason: '' };
  private lastCommandError?: string;
  private host?: WorldHost;
  private running = false;
  private starting = false;
  private readonly startupEvents: number[] = [];
  private connected = false;
  private queue: Promise<unknown> = Promise.resolve();
  private lifetime = new AbortController();
  private timer?: ReturnType<typeof setTimeout>;
  private enrichmentTimer?: ReturnType<typeof setTimeout>;
  private readonly playing = new Map<string, { target: PlaybackTarget; failures: number }>();
  private playbackTimer?: ReturnType<typeof setTimeout>;
  private playbackProbe?: AbortController;
  private playbackRoundRetry = 0;
  private recoveryTimer?: ReturnType<typeof setTimeout>;
  private recoveryDelay = 5000;
  private recoveringSpace = false;
  private controlTimer?: ReturnType<typeof setTimeout>;
  private controlDelay = 2000;
  private controlGeneration = 0;
  private checkingControl = false;
  private watch?: Watch;
  private generation = 0;
  private readonly pendingScenes = new Set<PendingScene>();
  constructor(private readonly options: EgoWorldOptions) {
    this.search = new EgoSearch({ settings: () => options.cfg.search, secret: options.secret, request: options.searchRequest });
    this.spaceName = options.cfg.spaceName || `Cortico-${createHash('sha256').update(options.botDir).digest('hex').slice(0, 12)}`;
    this.stateFile = join(options.dataDir, 'ego', 'space.json');
    const timeoutMs = () => bounded(options.cfg.requestTimeoutMs, 5000, 120000, 45000);
    this.helperDir = options.cfg.helperDir || join(options.dataDir, 'ego', 'helper');
    this.helper = new HelperBridge(this.helperDir, timeoutMs);
    if (options.bridge) this.bridge = options.bridge;
    else {
      this.transport = new AutoBridge(new CliBridge({ cliFile: options.cfg.cliFile, dataDir: options.dataDir, timeoutMs }), this.helper, options.cfg.connectionMode || 'auto');
      this.bridge = this.transport;
    }
  }
  envPromptVars(): Record<string, string> { return { 'ego.spaceName': this.spaceName }; }
  private pageScriptsEnabled(): boolean {
    const { allowPageScripts = EGO_DEFAULTS.allowPageScripts } = this.options.cfg;
    return allowPageScripts === true;
  }
  tools(): ToolDef[] {
    const specs = this.pageScriptsEnabled()
      ? EGO_TOOL_DECLS : EGO_TOOL_DECLS.filter(spec => spec.name !== 'ego_evaluate');
    return specs.map(spec => {
      if (spec.name === 'ego_search') return { ...spec, interruptible: true, handler: (args, ctx) => this.searchPublic(args, ctx) };
      if (spec.name === 'ego_wait') return { ...spec, handler: (args, ctx) => this.wait(args, ctx.signal) };
      return { ...spec, handler: (args, ctx) => this.serial(async () => {
        if (!this.running) return { text: 'Ego World is stopped.', failed: true };
        const hasExternalResult = spec.name !== 'ego_handoff' && !(spec.name === 'ego_video' && args.action === 'tune');
        if (hasExternalResult && !this.canDeliverResult(ctx)) return { text: RESULT_SESSION_REQUIRED, failed: true };
        const diagnostic = this.isEvaluationDiagnostic(spec.name.slice(4));
        if (this.saved.halted && !diagnostic) return { text: this.pausedToolMessage(), failed: true };
        if (!this.connected && !diagnostic) return { text: this.disconnectedToolMessage(), failed: true };
        ctx.signal?.throwIfAborted();
        try {
          const outcome = await this.invokeTool(spec.name.slice(4), args, ctx.signal);
          return hasExternalResult ? await this.externalOutcome(spec.name, outcome, ctx) : outcome;
        }
        catch (error) {
          if (error instanceof BrowserCommandError) {
            if (!error.reported) this.reportCommandError(error.message);
            return { text: error.toolText, failed: true };
          }
          return { text: error instanceof Error ? error.message : String(error), failed: true };
        }
      }) };
    });
  }
  private async searchPublic(args: Record<string, unknown>, ctx: ToolCallContext): Promise<ToolOutcome> {
    try {
      if (!this.running) throw new Error('Ego World is stopped.');
      if (!this.canDeliverResult(ctx)) return { text: RESULT_SESSION_REQUIRED, failed: true };
      const combined = ctx.signal ? AbortSignal.any([ctx.signal, this.lifetime.signal]) : this.lifetime.signal;
      const result = await this.search.search(validate('search', args), combined);
      combined.throwIfAborted();
      return await this.externalOutcome('ego_search', { text: JSON.stringify(result), ...(result.status === 'unavailable' && { failed: true }) }, ctx);
    } catch (error) {
      return { text: error instanceof Error ? error.message : String(error), failed: true };
    }
  }
  private canDeliverResult(ctx: ToolCallContext): boolean {
    return typeof ctx.queueExternalEvents === 'function' && typeof this.host?.drainPendingEvents === 'function';
  }
  private async externalOutcome(tool: string, outcome: ToolOutcome, ctx: ToolCallContext): Promise<ToolOutcome> {
    const host = this.host;
    if (!host) return { text: 'Ego result could not be delivered because the World is stopped.', failed: true };
    const queue = ctx.queueExternalEvents;
    if (!queue || typeof host.drainPendingEvents !== 'function') return { text: RESULT_SESSION_REQUIRED, failed: true };
    const resultId = randomUUID();
    try {
      const event = await host.pushEvent({ type: 'ego.result', source: this.id, senderKey: this.id,
        ts: nowIso(this.options.timezone), origin: 'external',
        text: `${tool} result ${resultId}\n${outcome.text}`, blobs: outcome.blobs,
        meta: { tool, resultId, callId: ctx.callId } }, { trigger: 'piggyback' });
      if (event.contextDelivery === 'archive-only') return { text: 'Ego result was archived. Enable Ego events to receive results.', failed: true };
      // Only move this result into the current tool round. Leave unrelated batches on the bus.
      queue(await host.drainPendingEvents(pending => pending.cursor === event.cursor));
      return { text: `See external event ego.result ${resultId} for ${tool}.`, ...(outcome.failed && { failed: true }) };
    } catch (error) {
      this.reportCommandError(`Could not deliver ${tool} result: ${String(error)}`);
      return { text: 'Ego completed the command but could not deliver its result. Check the World panel before retrying.', failed: true };
    }
  }
  private async wait(args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolOutcome> {
    try {
      if (!this.running) throw new Error('Ego World is stopped.');
      args = validate('wait', args);
      if (typeof args.seconds !== 'number' || !Number.isFinite(args.seconds) || args.seconds < 0 || args.seconds > 60) throw new Error('seconds must be a finite number from 0 to 60.');
      const combined = signal ? AbortSignal.any([signal, this.lifetime.signal]) : this.lifetime.signal;
      combined.throwIfAborted();
      const delayMs = args.seconds * 1000;
      // Host-only waiting stays outside the browser queue so video sampling continues.
      await new Promise<void>((done, fail) => {
        const finish = () => { combined.removeEventListener('abort', abort); done(); };
        const timer = setTimeout(finish, delayMs);
        const abort = () => { clearTimeout(timer); combined.removeEventListener('abort', abort); fail(new Error('Ego host wait cancelled.')); };
        combined.addEventListener('abort', abort, { once: true });
        if (combined.aborted) abort();
      });
      return this.outcome({ waitedSeconds: args.seconds, browserScriptExecuted: false, halted: this.saved.halted,
        note: 'Waiting is not evidence that a browser operation finished. Background diagnosis may independently restore browser availability; the timed-out script outcome remains unknown.' });
    } catch (error) { return { text: error instanceof Error ? error.message : String(error), failed: true }; }
  }
  private canDiagnoseEvaluation(): boolean {
    return this.saved.halted && this.saved.code === 'EGO_PAGE_EVALUATION_TIMED_OUT' && Number.isSafeInteger(this.saved.spaceId) && this.saved.spaceId! > 0;
  }
  private isEvaluationDiagnostic(operation: string): boolean {
    return (operation === 'tabs' || operation === 'read') && this.canDiagnoseEvaluation();
  }
  private canCheckEvaluation(): boolean {
    return this.canDiagnoseEvaluation() && /^p[1-9][0-9]*$/.test(this.saved.evaluation?.page ?? '') && !this.saved.evaluationRecoveryBlocked;
  }
  private pausedToolMessage(): string {
    let hint = 'Check the browser. The operator must resume in the World panel.';
    if (this.canRecoverMissingSpace() && (this.recoveryTimer || this.recoveringSpace)) {
      hint = 'Automatic Space recovery is pending. Keep Ego and its helper available; do not repeat browser operations.';
    } else if (this.canCheckEvaluation() && (this.controlTimer || this.checkingControl)) {
      hint = 'Automatic recovery is checking agent control and the timed-out page snapshot. No panel resume is needed when diagnosis succeeds.';
    } else if (this.canCheckControl() && (this.controlTimer || this.checkingControl)) {
      hint = 'Control is checked automatically. Return control in Ego after a handoff, or wait for the control check. The World panel is an alternative.';
    }
    if (this.canDiagnoseEvaluation()) {
      hint += '\nUse ego_tabs or ego_read for read-only diagnosis. Use ego_wait for simple delays; elapsed time alone does not clear this pause.';
    }
    return `Ego paused (${publicFailureCode(this.saved.code, 'UNCERTAIN')}). ${hint} Do not replay the failed operation.`;
  }
  private disconnectedToolMessage(): string {
    return `Ego is not connected (${publicFailureCode(this.saved.code, 'EGO_BROWSER_UNAVAILABLE')}). Check the connection in the World panel and reconnect.`;
  }
  webUi(language = 'zh'): WorldWebUiDecl {
    const zh = language.startsWith('zh');
    return {
      label: zh ? 'Ego 浏览器' : 'Ego Browser',
      lamps: [{ label: 'Ego', state: !this.running ? 'offline' : this.saved.halted || this.saved.reason ? 'error' : this.connected ? 'online' : 'loading', hint: this.saved.reason || this.spaceName }],
      badges: [{ label: 'Space', value: this.saved.spaceId ?? '—' }, { label: zh ? '观看' : 'Watching', value: this.watch?.page ?? '—' }],
      config: [egoConfigGroup(language)], panels: [
        { id: 'control', title: zh ? '浏览器控制' : 'Browser control' },
        { id: 'search', title: zh ? '通用搜索' : 'General search' },
      ],
      promptDocs: [{ key: 'worlds.ego.envPrompt', title: zh ? 'Ego · 环境提示词' : 'Ego · Environment prompt', description: zh ? '浏览器使用时机与观看范围。' : 'Browser usage and video observation scope.', path: ENV_PROMPT_FILE,
        role: 'envPrompt', vars: [{ name: 'ego.spaceName', description: zh ? '本部署的 Space 名称' : 'This deployment’s Space name' }] }],
      invoke: async (panel, method, args) => {
        if (panel === 'search') return this.invokeSearchPanel(method, args, zh);
        if (panel !== 'control') throw new Error('Unknown panel');
        if (method === 'status') return this.helper.status().then(status => { this.helperStatus = status; return this.status(); });
        // Invalidate queued/in-flight probes before waiting for the serial command queue.
        if (method === 'stop-helper') {
          this.clearSpaceRecovery(); this.clearControlCheck();
          if (this.transport?.selected === 'helper') this.clearPlaybackKeepalive();
        }
        return this.serial(async () => {
          if (!this.running) throw new Error(zh ? '请先启用 World' : 'Enable the World first');
          if (method === 'prepare-helper') {
            const result = await prepareHelperLauncher(this.helperDir, this.options.cfg.cliFile);
            this.launcherFile = result.launcherFile;
          } else if (method === 'stop-helper') {
            this.clearSpaceRecovery();
            this.clearControlCheck();
            if (this.transport?.selected === 'helper') {
              this.clearPlaybackKeepalive();
              await this.releaseWatchObservation(this.cancelWatch());
            }
            await this.helper.stop(); this.helperStatus = 'offline';
            if (this.transport?.selected === 'helper') {
              this.connected = false;
              if (!this.saved.halted) { this.saved.code = 'EGO_HELPER_UNAVAILABLE'; this.saved.reason = 'The operator stopped the ordinary-permission helper.'; await this.save(); }
            }
            await this.event('state', 'The operator stopped the ordinary-permission helper.', 'internal');
          } else if (method === 'open-helper-folder') {
            if (!this.launcherFile || process.platform !== 'win32') throw new Error(zh ? '请先生成启动脚本' : 'Generate the launcher first');
            await new Promise<void>((done, fail) => {
              const child = spawn('explorer.exe', [this.helperDir], { windowsHide: true, stdio: 'ignore' });
              child.once('spawn', done); child.once('error', fail);
            });
          } else if (method === 'resume') {
            if (!this.saved.halted) throw new Error(zh ? '当前无需交还控制；连接失败请点重试连接。' : 'No control handoff to resume; retry the connection instead.');
            // No model tool reaches the takeover operation.
            await this.command(this.saved.spaceId ? 'resume' : 'connect', {}, undefined, true);
            this.saved.halted = false; this.saved.reason = ''; this.saved.code = undefined; this.saved.spaceMissing = false; this.saved.uncertain = false; this.saved.observationTimeout = false; this.saved.evaluation = undefined; this.saved.evaluationRecoveryBlocked = undefined; this.connected = true;
            this.clearControlCheck();
            await this.save(); await this.event('state', 'The operator resumed this Ego Space.', 'internal');
          } else if (method === 'connect') {
            if (this.saved.halted) throw new Error(this.saved.reason);
            await this.connect();
          } else if (method === 'recreate-space') {
            if (!this.saved.halted || !this.saved.spaceMissing || this.saved.code !== 'EGO_TASK_SPACE_NOT_FOUND' || !this.saved.spaceId) throw new Error(zh ? '只有确认旧浏览空间不存在时才能重新建立。' : 'Recreation requires a confirmed missing Space.');
            // Manual fallback. Do not forget the old id until Ego returns a new one.
            await this.connect(true);
          } else if (method === 'handoff') {
            if (!this.connected || this.saved.halted) throw new Error(zh ? '连接后才能接管浏览器' : 'Connect before taking control');
            await this.handoff();
          }
          else if (method === 'pause') {
            const watch = this.watch; this.cancelWatch();
            if (watch && !this.saved.halted) await this.command('video', { ...watch, action: 'pause' });
          } else throw new Error('Unknown method');
          return this.status();
        });
      },
    };
  }
  private invokeSearchPanel(method: string, args: unknown[], zh: boolean) {
    if (method === 'settings') return this.search.panelState();
    if (method === 'save') {
      if (!this.options.persistSearch) throw new Error(zh ? '宿主未提供配置保存接口。' : 'The host cannot save search settings.');
      const next = validateSearchSettings(args[0]);
      const previous = structuredClone(this.options.cfg.search);
      try { this.options.persistSearch(next); }
      catch (error) { this.options.cfg.search = previous; throw error; }
      return this.search.panelState();
    }
    if (method === 'save-key') {
      const [provider, input] = args;
      const key = typeof input === 'string' ? input.trim() : '';
      if (!isWebSearchProvider(provider) || !key || key.length > 512 || /\s/.test(key)) {
        throw new Error(zh ? '请填写有效的 API 密钥。' : 'Enter a valid API key.');
      }
      try {
        if (!this.options.storeSecret) throw new Error('No secret store.');
        this.options.storeSecret(SEARCH_SECRETS[provider], key);
      } catch {
        throw new Error(zh ? 'API 密钥保存失败。' : 'Could not save the API key.');
      }
      return this.search.panelState();
    }
    throw new Error('Unknown search panel method.');
  }
  status() { return { running: this.running, connected: this.connected, ...this.saved, spaceName: this.spaceName, watching: this.watch?.page ?? null,
    lastCommandError: this.lastCommandError,
    autoRecovering: this.running && this.canRecoverMissingSpace() && (!!this.recoveryTimer || this.recoveringSpace),
    checkingControl: this.running && this.canCheckControl() && (!!this.controlTimer || this.checkingControl),
    sampling: this.watch ? this.samplingStatus(this.watch) : null,
    connectionMode: this.options.cfg.connectionMode || 'auto', transport: this.transport?.selected ?? 'direct',
    helperOnline: this.helperStatus === 'ready', helperOutdated: this.helperStatus === 'incompatible',
    helperDir: this.helperDir, launcherFile: this.launcherFile, canPrepareHelper: process.platform === 'win32' }; }
  async start(host: WorldHost): Promise<void> {
    this.host = host; this.running = true; this.lifetime = new AbortController();
    this.lastCommandError = undefined;
    try {
      const saved = JSON.parse((await readFile(this.stateFile, 'utf8')).replace(/^\uFEFF/, ''));
      if (saved.spaceName === this.spaceName) {
        const previous = normalizeSavedFailure({ error: String(saved.reason ?? ''), code: saved.code, uncertain: !!saved.halted });
        const retryable = isConnectionFailure(previous.code);
        this.saved = { spaceId: saved.spaceId, halted: !retryable && !!saved.halted, reason: String(saved.reason ?? ''), code: previous.code,
          spaceMissing: saved.spaceMissing === true && previous.code === 'EGO_TASK_SPACE_NOT_FOUND',
          uncertain: !retryable && (saved.uncertain === true || (saved.uncertain !== false && previous.code === 'EGO_TASK_SPACE_USER_IN_CONTROL' && saved.reason !== 'Control was handed to the operator.')),
          observationTimeout: saved.observationTimeout === true && previous.code === 'EGO_COMMAND_TIMEOUT',
          evaluation: previous.code === 'EGO_PAGE_EVALUATION_TIMED_OUT' && saved.evaluation && typeof saved.evaluation === 'object' ? saved.evaluation : undefined,
          evaluationRecoveryBlocked: typeof saved.evaluationRecoveryBlocked === 'string' ? saved.evaluationRecoveryBlocked : undefined,
          lastUnknownEvaluation: saved.lastUnknownEvaluation && typeof saved.lastUnknownEvaluation === 'object' ? saved.lastUnknownEvaluation : undefined };
      }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') { this.saved = { halted: true, reason: `Cannot read Ego state: ${String(error)}` }; } }
    await this.serial(async () => {
      this.starting = true;
      try {
        const missing = this.canRecoverMissingSpace();
        if (this.saved.halted && !missing) {
          this.scheduleControlCheck();
          await this.event('state', `Ego paused: ${this.saved.reason}`, 'external');
          return;
        }
        await this.connect(missing, missing);
      } catch (error) {
        this.connected = false;
        await this.event('state', `Ego connection failed: ${String(error)}`, 'external');
      } finally { this.starting = false; }
    });
  }
  async stop(): Promise<void> {
    const watch = this.watch; this.running = false; this.cancelWatch(); this.clearPlaybackKeepalive(); this.clearSpaceRecovery(); this.clearControlCheck(); this.lifetime.abort();
    await this.queue.catch(() => {});
    // An undelivered startup notice must not describe a previous activation as current.
    for (const cursor of this.startupEvents.splice(0)) {
      await this.host?.withdrawPending?.(cursor).catch(() => {});
    }
    // Do not touch a Space after user takeover or an uncertain command outcome.
    if (watch && !this.saved.halted && this.connected) {
      try { await this.bridge.run('video', { spaceId: this.saved.spaceId, ...watch, action: 'pause' }); }
      catch { /* Space remains externally visible; status does not claim successful pause. */ }
    }
    this.connected = false; this.host = undefined;
  }
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.queue.then(fn, fn); this.queue = result.catch(() => {}); return result;
  }
  private async save(): Promise<void> {
    await mkdir(join(this.options.dataDir, 'ego'), { recursive: true });
    await writeFile(this.stateFile, JSON.stringify({ ...this.saved, spaceName: this.spaceName }), { mode: 0o600 });
  }
  private clearPlaybackKeepalive(): void {
    clearTimeout(this.playbackTimer);
    this.playbackTimer = undefined;
    this.playing.clear();
    this.playbackProbe?.abort();
    this.playbackRoundRetry = 0;
  }
  private schedulePlaybackKeepalive(delay = PLAYBACK_KEEPALIVE_MS): void {
    clearTimeout(this.playbackTimer);
    this.playbackTimer = undefined;
    const spaceId = this.saved.spaceId;
    if (!this.running || !this.connected || this.saved.halted || !this.playing.size || !spaceId) return;
    const timer = setTimeout(() => {
      void this.serial(async () => {
        if (this.playbackTimer !== timer) return;
        this.playbackTimer = undefined;
        const probe = this.playbackProbe = new AbortController();
        const entries = [...this.playing];
        let playing: (boolean | null)[] | undefined;
        try {
          const signal = AbortSignal.any([probe.signal, AbortSignal.timeout(15_000)]);
          // Bypass command(): a background read cannot change control or rebuild a Space.
          const receipt = normalizeFailure(await this.bridge.run('tabs', { spaceId, playback: entries.map(([, item]) => item.target) }, signal));
          if (probe.signal.aborted) return;
          if (STOP_CODES.test(receipt.code ?? receipt.error ?? '') || receipt.code === 'EGO_APP_NOT_FOUND') {
            this.clearPlaybackKeepalive();
            return;
          }
          if (!receipt.error && !receipt.code && !receipt.uncertain) {
            playing = receipt.value?.playing;
            if (receipt.spaceId !== spaceId || !Array.isArray(playing) || playing.length !== entries.length) {
              this.clearPlaybackKeepalive();
              return;
            }
          }
        } catch {
          // A failed round leaves playback status unknown for every target.
        } finally { this.playbackProbe = undefined; }
        if (probe.signal.aborted) return;

        if (!playing) {
          const retryDelay = PLAYBACK_RETRY_DELAYS_MS[this.playbackRoundRetry];
          this.playbackRoundRetry = Math.min(this.playbackRoundRetry + 1, PLAYBACK_RETRY_DELAYS_MS.length - 1);
          this.schedulePlaybackKeepalive(retryDelay);
          return;
        }
        this.playbackRoundRetry = 0;
        let nextDelay = PLAYBACK_KEEPALIVE_MS;
        for (const [index, [key, item]] of entries.entries()) {
          const state = playing[index];
          if (state === true) { item.failures = 0; continue; }
          const retryDelay = state === false ? undefined : PLAYBACK_RETRY_DELAYS_MS[item.failures++];
          if (retryDelay === undefined) this.playing.delete(key);
          else nextDelay = Math.min(nextDelay, retryDelay);
        }
        this.schedulePlaybackKeepalive(nextDelay);
      });
    }, delay);
    this.playbackTimer = timer;
    timer.unref?.();
  }
  private canCheckControl(): boolean {
    return this.saved.halted && Number.isSafeInteger(this.saved.spaceId) && this.saved.spaceId! > 0
      && ((this.saved.code === 'EGO_TASK_SPACE_USER_IN_CONTROL' && !this.saved.uncertain)
        || (this.saved.code === 'EGO_COMMAND_TIMEOUT' && this.saved.observationTimeout === true)
        || this.canCheckEvaluation());
  }
  private clearControlCheck(): void {
    this.controlGeneration++;
    if (this.controlTimer) clearTimeout(this.controlTimer);
    this.controlTimer = undefined; this.controlDelay = 2000;
  }
  private scheduleControlCheck(): void {
    if (!this.running || this.lifetime.signal.aborted || !this.canCheckControl() || this.controlTimer) return;
    const signal = this.lifetime.signal;
    const generation = this.controlGeneration;
    this.controlTimer = setTimeout(() => {
      this.controlTimer = undefined;
      void this.serial(async () => {
        if (!this.running || signal.aborted || generation !== this.controlGeneration || !this.canCheckControl()) return;
        this.checkingControl = true;
        try {
          const id = this.saved.spaceId;
          if (this.canCheckEvaluation()) {
            await this.checkEvaluationRecovery(id!, signal, generation);
            return;
          }
          const receipt = normalizeFailure(await this.bridge.run('control-status', { spaceId: id }, signal));
          if (!this.running || signal.aborted) return;
          if (!receipt.error && !receipt.uncertain && receipt.spaceId === id && receipt.value?.control === 'agent') {
            this.saved.halted = false; this.saved.reason = ''; this.saved.code = undefined; this.saved.uncertain = false; this.saved.observationTimeout = false;
            this.connected = true; this.clearControlCheck();
            await this.save(); await this.event('state', 'Ego confirmed agent control of the same Space. Browser operations are available again. The failed operation was not replayed; video watching has not resumed. Refresh the page snapshot before using refs.', 'internal');
            return;
          }
          if (receipt.value?.control === 'inactive' || /EGO_TASK_SPACE_(INACTIVE|NOT_FOUND|NOT_SELECTED|NAME_IN_USE|UNAVAILABLE)|EGO_TASK_HOST_DISCONNECTED/.test(receipt.code ?? '')) {
            // A control check must never trigger the separate missing-Space recreation path.
            this.saved.code = receipt.code ?? 'EGO_TASK_SPACE_INACTIVE'; this.saved.reason = receipt.error ?? 'This Space is no longer assigned to the agent.';
            this.saved.observationTimeout = false; this.saved.spaceMissing = false; this.clearControlCheck(); await this.save();
            await this.event('state', `Ego remains paused: ${this.saved.code}: ${this.saved.reason}`, 'external'); return;
          }
        } catch { /* Preserve the original stop. A failed observation cannot authorize resuming. */ }
        finally {
          this.checkingControl = false;
          if (generation === this.controlGeneration) this.scheduleControlCheck();
        }
      });
    }, this.controlDelay);
    this.controlTimer.unref?.(); this.controlDelay = Math.min(this.controlDelay * 2, 10000);
  }
  private async checkEvaluationRecovery(id: number, signal: AbortSignal, generation: number): Promise<void> {
    const active = () => this.running && !signal.aborted && generation === this.controlGeneration && this.canCheckEvaluation();
    const valid = (receipt: BridgeReceipt) => !receipt.error && !receipt.code && !receipt.uncertain && receipt.spaceId === id;
    const checkControl = async (): Promise<boolean> => {
      const receipt = normalizeFailure(await this.bridge.run('control-status', { spaceId: id }, signal));
      if (!active()) return false;
      if (receipt.value?.control === 'inactive' || /EGO_TASK_SPACE_(INACTIVE|NOT_FOUND|NOT_SELECTED|NAME_IN_USE|UNAVAILABLE)|EGO_TASK_HOST_DISCONNECTED/.test(receipt.code ?? '')) {
        // Keep the original timeout; never route an uncertain script into Space recreation.
        this.saved.evaluationRecoveryBlocked = receipt.code ?? 'EGO_TASK_SPACE_INACTIVE';
        this.clearControlCheck(); await this.save();
        await this.event('state', `Ego evaluation recovery remains paused: ${this.saved.evaluationRecoveryBlocked}. The original script outcome is still unknown.`, 'external');
        return false;
      }
      return valid(receipt) && receipt.value?.control === 'agent';
    };
    if (!await checkControl()) return;
    const receipt = normalizeFailure(await this.bridge.run('read', { spaceId: id, page: this.saved.evaluation!.page, fullPage: false }, signal));
    if (!active() || !valid(receipt) || typeof receipt.value !== 'string') return;
    // A snapshot alone cannot establish ownership if the operator took over during the read.
    if (!await checkControl() || !active()) return;
    const previous = { ...this.saved };
    this.saved.lastUnknownEvaluation = { ...this.saved.evaluation };
    this.saved.halted = false; this.saved.reason = ''; this.saved.code = undefined; this.saved.uncertain = false;
    this.saved.observationTimeout = false; this.saved.spaceMissing = false; this.saved.evaluation = undefined;
    this.saved.evaluationRecoveryBlocked = undefined;
    try { await this.save(); }
    catch (error) { this.saved = previous; throw error; }
    if (!this.running || signal.aborted || generation !== this.controlGeneration) {
      this.saved = previous; await this.save(); return;
    }
    this.connected = true; this.clearControlCheck();
    await this.event('state', `Ego automatically restored browser operations after confirming agent control of the same Space and reading page ${this.saved.lastUnknownEvaluation.page}. ${UNKNOWN_EVALUATION_HINT} Refresh the snapshot before using refs.`, 'internal');
  }
  private canRecoverMissingSpace(): boolean {
    return this.saved.halted && this.saved.spaceMissing === true && this.saved.code === 'EGO_TASK_SPACE_NOT_FOUND'
      && typeof this.saved.spaceId === 'number' && Number.isSafeInteger(this.saved.spaceId) && this.saved.spaceId > 0;
  }
  private clearSpaceRecovery(): void {
    if (this.recoveryTimer) clearTimeout(this.recoveryTimer);
    this.recoveryTimer = undefined; this.recoveryDelay = 5000;
  }
  private scheduleSpaceRecovery(): void {
    if (!this.running || this.lifetime.signal.aborted || !this.canRecoverMissingSpace() || this.recoveryTimer) return;
    const signal = this.lifetime.signal;
    this.recoveryTimer = setTimeout(() => {
      this.recoveryTimer = undefined;
      void this.serial(async () => {
        if (signal.aborted || !this.running || !this.canRecoverMissingSpace()) return;
        try { await this.connect(true, true); }
        catch { /* connect retains the failure and schedules the next bounded retry. */ }
      });
    }, this.recoveryDelay);
    this.recoveryTimer.unref?.();
    this.recoveryDelay = Math.min(this.recoveryDelay * 2, 60000);
  }
  private async connect(byName = false, automatic = false, signal?: AbortSignal): Promise<unknown[] | undefined> {
    if (automatic) this.recoveringSpace = true;
    try {
      const inventory = await this.command('connect', {}, signal, byName, byName);
      this.lifetime.signal.throwIfAborted(); signal?.throwIfAborted();
      this.connected = true; this.saved.halted = false; this.saved.reason = ''; this.saved.code = undefined; this.saved.spaceMissing = false; this.saved.uncertain = false; this.saved.observationTimeout = false; this.saved.evaluation = undefined; this.saved.evaluationRecoveryBlocked = undefined;
      this.clearControlCheck();
      this.clearSpaceRecovery();
      await this.save(); await this.event('state', `Ego connected. Space ${this.saved.spaceId} (${this.spaceName}).${byName ? ` ${automatic ? 'Automatically' : 'The operator'} re-established the missing Space by its dedicated name. ${SPACE_RESET_HINT}` : ''}${this.saved.lastUnknownEvaluation ? ` ${UNKNOWN_EVALUATION_HINT}` : ''}`, 'internal');
      return Array.isArray(inventory?.pages) ? inventory.pages : undefined;
    } catch (error) {
      if (!byName && this.canRecoverMissingSpace() && this.running && !this.lifetime.signal.aborted && !signal?.aborted) {
        return await this.connect(true, true, signal);
      }
      if (automatic && !signal?.aborted) this.scheduleSpaceRecovery();
      throw error;
    } finally { if (automatic) this.recoveringSpace = false; }
  }
  private async command(operation: string, args: Record<string, unknown>, signal?: AbortSignal, operatorResume = false, byName = false): Promise<any> {
    const canEvaluate = operation === 'evaluate' ? () => this.pageScriptsEnabled() : undefined;
    // The session can keep a stale handler, including while a command is queued.
    if (canEvaluate && !canEvaluate()) {
      throw new BrowserCommandError(PAGE_SCRIPTS_DISABLED.error, PAGE_SCRIPTS_HELP, true);
    }
    const diagnostic = this.isEvaluationDiagnostic(operation);
    if (this.saved.halted && !operatorResume && !diagnostic) throw new BrowserCommandError(`Ego paused: ${this.saved.reason}`, this.pausedToolMessage(), true);
    signal?.throwIfAborted();
    const combined = signal ? AbortSignal.any([signal, this.lifetime.signal]) : this.lifetime.signal;
    const expectedId = byName ? undefined : this.saved.spaceId;
    let receipt: BridgeReceipt;
    try {
      const watch = this.watch;
      const watchedPage = operation === 'video' ? args.danmakuWatchPage : watch?.renewDanmakuWatch ? watch.page : undefined;
      receipt = normalizeFailure(await this.bridge.run(operation, {
        ...args, restoreMinimized: this.options.cfg.restoreMinimized,
        spaceId: expectedId, spaceName: this.spaceName,
        ...(typeof watchedPage === 'string' && { danmakuWatchPage: watchedPage, danmakuWatchLeaseMs: bounded(this.options.cfg.requestTimeoutMs, 5000, 120000, 45000) }),
      }, combined, canEvaluate));
    } catch (error) {
      throw new BrowserCommandError(String(error), 'Ego command failed (EGO_OPERATION_FAILED). Check the browser and the World panel before retrying.');
    }
    if (receipt.code === PAGE_SCRIPTS_DISABLED.code) {
      throw new BrowserCommandError(PAGE_SCRIPTS_DISABLED.error, PAGE_SCRIPTS_HELP, true);
    }
    // A failed diagnostic cannot erase, weaken or replace the original uncertain stop.
    if (diagnostic && (receipt.error || receipt.code || receipt.uncertain || receipt.spaceId !== this.saved.spaceId)) {
      throw new BrowserCommandError(`Ego diagnostic failed: ${receipt.code ?? ''}: ${receipt.error ?? 'Uncertain or mismatched Space receipt'}`,
        `Ego diagnostic failed (${publicFailureCode(receipt.code)}). The evaluation pause remains in effect. Do not replay the timed-out script.`);
    }
    // Only a name-based connection can bind a new id. Never persist a stale tool result.
    const validId = typeof receipt.spaceId === 'number' && Number.isSafeInteger(receipt.spaceId) && receipt.spaceId > 0;
    const missingId = receipt.code === 'EGO_TASK_SPACE_NOT_FOUND' ? missingSpaceId(receipt.error ?? '') : undefined;
    const mismatched = expectedId !== undefined && (
      (receipt.spaceId !== undefined && receipt.spaceId !== expectedId) || (missingId !== undefined && missingId !== expectedId)
    );
    if (mismatched || (!receipt.error && (receipt.uncertain || receipt.code || !validId))) {
      receipt = { error: 'Invalid Ego receipt or unexpected Space id. Check the Space before resuming.', uncertain: true };
    }
    if (!receipt.error && operation === 'connect' && receipt.spaceId !== this.saved.spaceId) {
      this.clearPlaybackKeepalive();
      this.saved.spaceId = receipt.spaceId;
    }
    if (receipt.error) {
      if (isConnectionFailure(receipt.code)) {
        this.clearPlaybackKeepalive();
        if (operatorResume && this.saved.halted) {
          this.saved.reason = `${this.saved.reason.split('\n')[0]}\n${receipt.error}`; this.connected = false; await this.save();
          throw new Error(`${receipt.code}: ${receipt.error}`);
        }
        this.saved.halted = false; this.saved.reason = receipt.error; this.saved.code = receipt.code; this.cancelWatch(); this.connected = false;
        await this.save(); await this.event('state', `Ego connection unavailable: ${receipt.code}: ${receipt.error}`, 'external');
        throw new BrowserCommandError(`${receipt.code}: ${receipt.error}`, this.disconnectedToolMessage(), true);
      } else if (receipt.uncertain || receipt.code === 'EGO_PAGE_EVALUATION_TIMED_OUT' || STOP_CODES.test(receipt.code ?? receipt.error)) {
        this.clearPlaybackKeepalive();
        this.saved.halted = true; this.saved.reason = `${receipt.code ?? 'UNCERTAIN'}: ${receipt.error}`; this.saved.code = receipt.code ?? 'UNCERTAIN';
        this.saved.uncertain = receipt.uncertain === true || receipt.code === 'EGO_PAGE_EVALUATION_TIMED_OUT';
        this.saved.evaluation = receipt.code === 'EGO_PAGE_EVALUATION_TIMED_OUT' ? { ...receipt.evaluation, page: typeof args.page === 'string' ? args.page : receipt.evaluation?.page } : undefined;
        this.saved.evaluationRecoveryBlocked = receipt.code === 'EGO_PAGE_EVALUATION_TIMED_OUT' && combined.aborted ? 'The timed-out operation was cancelled.' : undefined;
        this.saved.observationTimeout = receipt.code === 'EGO_COMMAND_TIMEOUT' && ['tabs', 'read'].includes(operation) && !combined.aborted;
        this.clearControlCheck(); this.scheduleControlCheck();
        this.saved.spaceMissing = receipt.code === 'EGO_TASK_SPACE_NOT_FOUND' && !receipt.uncertain; this.cancelWatch(); this.connected = false;
        if (!this.saved.spaceMissing) this.clearSpaceRecovery();
        await this.save();
        // A confirmed missing id is recoverable. Report the final outcome, not a transient stop.
        if (!this.canRecoverMissingSpace() || operatorResume || combined.aborted) {
          await this.event('state', `Ego stopped: ${this.saved.reason}`, 'external');
        }
        if (this.canRecoverMissingSpace() && this.running && !combined.aborted) {
          this.scheduleSpaceRecovery();
          if (!byName && !operatorResume && operation !== 'connect') {
            try {
              const pages = await this.connect(true, true, signal);
              // connect already listed the new Space. Never replay an operation against new labels.
              if (operation === 'tabs' && pages) return pages;
            } catch (error) {
              throw new BrowserCommandError(`Automatic Space recovery failed: ${String(error)}`,
                `Automatic Space recovery failed. ${this.pausedToolMessage()}`);
            }
            throw new BrowserCommandError(`${receipt.code}: ${receipt.error}`,
              `Ego command failed (EGO_TASK_SPACE_NOT_FOUND). The missing Space was automatically re-established. ${SPACE_RESET_HINT}`, true);
          }
        }
        throw new BrowserCommandError(this.saved.reason, this.pausedToolMessage(), true);
      }
      const page = operation === 'open' && typeof receipt.pageLabel === 'string' && /^p[1-9][0-9]*$/.test(receipt.pageLabel) ? receipt.pageLabel : undefined;
      let hint = 'Check the browser and the World panel before retrying. Use ego_tabs for current page labels.';
      if (page) hint = `Use ego_read or ego_close with page=${page}, or list current pages with ego_tabs.`;
      if (/^(?:page=p\d+: )?ego-browser blocks CDP access to all extensions by default\./i.test(receipt.error)) {
        hint = 'Ego cannot access an extension-controlled page. Use ego_open with the intended HTTP(S) URL and use the returned page label.';
      }
      if (receipt.code === 'EGO_DOWNLOAD_START_TIMEOUT') {
        hint = 'The download outcome is unknown. Check ego_read or ego_tabs. If you find the intended file URL, use ego_download with url. Do not repeat the click blindly.';
      }
      throw new BrowserCommandError(`${receipt.code ? `${receipt.code}: ` : ''}${receipt.error}`,
        `Ego command failed (${publicFailureCode(receipt.code)}). ${hint}`);
    }
    if (this.transport?.selected === 'helper') this.helperStatus = 'ready';
    this.playbackRoundRetry = 0;
    this.schedulePlaybackKeepalive();
    return receipt.value;
  }
  private async handoff(): Promise<ToolOutcome> {
    const watch = this.watch;
    this.cancelWatch();
    await this.command('handoff', watch?.renewDanmakuWatch ? { page: watch.page } : {});
    this.clearPlaybackKeepalive();
    this.saved.halted = true; this.saved.reason = 'Control was handed to the operator.'; this.saved.code = 'EGO_TASK_SPACE_USER_IN_CONTROL'; this.connected = false;
    this.saved.uncertain = false; this.saved.observationTimeout = false; this.clearControlCheck(); this.scheduleControlCheck();
    await this.save(); await this.event('state', this.saved.reason, 'internal');
    return { text: this.saved.reason };
  }
  private cancelWatch(): string | undefined {
    const page = this.watch?.page;
    this.generation++; if (this.timer) clearTimeout(this.timer); this.timer = undefined; this.watch = undefined;
    clearTimeout(this.enrichmentTimer); this.enrichmentTimer = undefined;
    this.pendingScenes.clear();
    return page;
  }
  private async releaseWatchObservation(page: string | undefined): Promise<void> {
    const spaceId = this.saved.spaceId;
    if (!page || !spaceId || !this.connected || this.saved.halted) return;
    await this.bridge.run('video', { spaceId, page, action: 'watch-stop' }, AbortSignal.timeout(VIDEO_ENRICHMENT_PROBE_MS)).catch(() => {});
  }
  private async invokeTool(operation: string, input: Record<string, unknown>, signal?: AbortSignal): Promise<ToolOutcome> {
    const args = validate(operation, input);
    if (operation === 'handoff') return this.handoff();
    if (operation === 'upload' || operation === 'download') return this.transferFile(operation, args, signal);
    if (operation !== 'video') {
      if ((operation === 'close' || operation === 'navigate') &&
          (this.watch?.page === args.page || [...this.pendingScenes].some(scene => scene.page === args.page))) {
        if (this.cancelWatch()) args.stopWatching = true;
      }
      const diagnostic = this.isEvaluationDiagnostic(operation);
      const value = await this.command(operation, args, signal);
      if (operation === 'close' || operation === 'navigate') {
        for (const [key, { target }] of this.playing) if (target.page === args.page) this.playing.delete(key);
        this.schedulePlaybackKeepalive();
      }
      if (operation === 'bilibili' && args.action === 'comments' && ['target-unavailable', 'error'].includes(value?.status)) {
        const { reason, error, ...details } = value;
        this.reportCommandError(`Bilibili comments: ${String(error ?? reason ?? value.status)}`);
        const hint = value.status === 'target-unavailable' ? { reason: 'Check the video or provide a matching aid or bvid.' }
          : { error: 'Check the Bilibili tab and the World panel before retrying.' };
        return { ...this.outcome({ ...details, ...hint }), failed: true };
      }
      const result = this.outcome(value, operation === 'read' ? Number(args.offset ?? 0) : 0, Number(args.maxChars ?? this.options.cfg.maxChars));
      if (diagnostic) result.text += '\nRead-only diagnosis only. The page-evaluation pause remains; pending JavaScript may still produce late effects. Do not repeat the timed-out script. Background diagnosis restores operations only after control and page checks pass; reading alone does not clear this pause.';
      return result;
    }
    const action = String(args.action);
    // Resolve and validate before cancelling a previous watch or causing playback effects.
    const sampling = samplingOverride(args);
    const danmaku = args.danmaku as boolean | undefined;
    const override: WatchOptions = { ...(sampling && { sampling }), ...(danmaku !== undefined && { danmaku }) };
    if (action === 'tune') {
      const watch = this.watch;
      if (!watch || watch.page !== args.page) throw new Error('tune requires an active watch on the same page.');
      if (['frameId', 'selector', 'index'].some(key => args[key] !== undefined && args[key] !== watch[key as 'frameId' | 'selector' | 'index'])) throw new Error('tune cannot change the watched video; omit the video selector or start a new watch.');
      watch.pendingOverride = { ...watch.override, ...watch.pendingOverride, ...override };
      const observation = { phase: 'tuning', watching: true, ...this.samplingStatus(watch), appliesAtBatch: watch.batch + 1,
        note: 'Accepted for the next batch. The current batch and queued scenes are retained; the last frame becomes the next batch boundary.' };
      await this.event('video.state', JSON.stringify({ page: watch.page, action, observation }), 'internal');
      return this.outcome({ observation });
    }
    if (action === 'play' && this.watch?.backpressured && this.watch.page === args.page) {
      return { text: 'Playback is waiting for queued mosaics to be delivered. It will resume automatically after delivery.' };
    }
    if (['pause', 'seek', 'exit', 'watch'].includes(action)) {
      const previous = this.cancelWatch();
      if (previous && previous !== args.page) await this.releaseWatchObservation(previous);
    }
    const watchOnPage = this.watch && this.watch.page === args.page ? this.watch : undefined;
    const plan = watchOnPage?.plan ?? samplingPlan(this.options.cfg, sampling, danmaku);
    const videoArgs = { ...args, ...captureOptions(plan), danmaku: danmaku ?? plan.danmaku,
      ...(this.watch?.renewDanmakuWatch && { danmakuWatchPage: this.watch.page }),
      collecting: action === 'watch' || this.watch?.page === args.page,
      snapshotOnly: action === 'look' && this.watch?.page === args.page };
    const startingWatch = action === 'watch';
    let value;
    try {
      value = await this.command('video', { ...videoArgs, resetFrames: startingWatch || action === 'exit', action: startingWatch ? 'play' : action === 'exit' ? 'pause' : action }, signal);
    } catch (error) {
      if (startingWatch) await this.releaseWatchObservation(String(args.page));
      throw error;
    }
    if (!value.found) {
      if (startingWatch) await this.releaseWatchObservation(String(args.page));
      return { text: `offset=0\n${JSON.stringify(value)}`, ...(action === 'inspect' ? {} : { failed: true as const }) };
    }
    if (['play', 'pause', 'exit', 'watch'].includes(action)) {
      const target: PlaybackTarget = { page: String(args.page), frameId: value.frameId, selector: args.selector as string | undefined, index: args.index as number | undefined };
      const key = JSON.stringify([target.page, target.frameId, target.selector ?? target.index ?? 0]);
      if (action === 'play' && this.running && this.connected && value.paused === false && value.ended === false) this.playing.set(key, { target, failures: 0 });
      else this.playing.delete(key);
      this.schedulePlaybackKeepalive();
    }
    if (!['inspect', 'look'].includes(action)) await this.event('video.state', JSON.stringify({ page: args.page, action,
      time: Number.isFinite(value.time) ? value.time : undefined, paused: typeof value.paused === 'boolean' ? value.paused : undefined }), 'internal');
    if (action !== 'watch') {
      if (action === 'look') value.observation = { phase: 'snapshot', watching: this.watch?.page === args.page, danmaku: videoArgs.danmaku,
        note: 'look captures now; it does not wait to collect a time window. For several frames within 15 seconds, call watch once and wait for ego.video.scene. Repeated watch restarts sampling.' };
      if (action === 'inspect' && watchOnPage && this.watch === watchOnPage) value.observation = { watching: true, ...this.samplingStatus(watchOnPage) };
      return this.videoOutcome(value);
    }
    const startedAt = Date.now();
    const watch: Watch = { page: String(args.page), frameId: value.frameId, selector: args.selector as string | undefined, index: args.index as number | undefined,
      since: value.time, source: value.source, generation: this.generation, nextSampleAt: startedAt, batch: 1, targetIndex: 1,
      lastTime: value.time, playbackRate: 1, plan, override, smoothWatch: this.options.cfg.video.smoothWatch !== false, deferredScenes: 0,
      renewDanmakuWatch: value.renewDanmakuWatch === true };
    this.watch = watch;
    let scene;
    try { scene = await this.command('video', { ...videoArgs, action: 'sample', frameId: value.frameId, renewDanmakuWatch: watch.renewDanmakuWatch }, signal); }
    catch (error) { await this.releaseWatchObservation(this.cancelWatch()); throw error; }
    if (!this.running || this.watch !== watch || this.generation !== watch.generation) return { text: 'Video collection stopped before the first frame was ready.' };
    if (!scene.found || scene.paused || scene.ended || scene.source !== watch.source) {
      await this.releaseWatchObservation(this.cancelWatch());
      scene.observation = { phase: scene.ended ? 'ended' : 'stopped', watching: false, note: 'Playback stopped before the first collection window. Only the actually captured frames are returned.' };
      return this.videoOutcome(scene);
    }
    watch.since = scene.time;
    this.updateTiming(watch, scene, startedAt);
    scene.observation = { phase: 'collecting', watching: true, intervalMs: plan.windowSec * 1000, ...samplingSummary(plan), batch: watch.batch,
      nextEvent: 'ego.video.scene', note: 'Wait for each scene without restarting watch. Read frameTimes in row order; there may be fewer frames than planned.' };
    delete scene.image; delete scene.capture; delete scene.frameTimes; delete scene.frameCount;
    this.schedule(watch);
    return this.videoOutcome(scene);
  }
  private async transferFile(operation: 'upload' | 'download', args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolOutcome> {
    const transferTimeoutMs = bounded(this.options.cfg.requestTimeoutMs, 5000, 120000, 45000) - 1500;
    if (operation === 'upload') {
      const handle = String(args.handle);
      const source = this.host?.blob(handle);
      if (!source) throw new Error('Workspace file unavailable. Use a valid mem: handle.');
      if (source.bytes.byteLength > MAX_FILE_BYTES) throw new Error('File exceeds the 8 MiB transfer limit.');
      const name = safeFilename(basename(handle.slice(4)));
      const dir = resolve(this.options.dataDir, 'ego', 'uploads');
      await mkdir(dir, { recursive: true });
      // A selected file is read from disk again when the page later submits it.
      const cutoff = Date.now() - UPLOAD_RETENTION_MS;
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        if (!entry.isDirectory() || !/^file-[a-z0-9]{6}$/i.test(entry.name)) continue;
        const old = join(dir, entry.name);
        const info = await stat(old).catch(() => undefined);
        if (info && info.mtimeMs < cutoff) await rm(old, { recursive: true, force: true }).catch(() => {});
      }
      const stage = await mkdtemp(join(dir, 'file-'));
      const transferFile = join(stage, name);
      try { await writeFile(transferFile, source.bytes, { flag: 'wx', mode: 0o600 }); }
      catch (error) { await rm(stage, { recursive: true, force: true }); throw error; }
      const receipt = await this.command(operation, { page: args.page, selector: args.selector, chooser: args.chooser, transferFile, transferTimeoutMs }, signal);
      return this.outcome({ name, bytes: source.bytes.byteLength, selected: true, dialog: receipt?.dialog }, 0, this.options.cfg.maxChars);
    }

    const dir = resolve(this.options.dataDir, 'ego', 'transfers');
    await mkdir(dir, { recursive: true });
    const stage = await mkdtemp(join(dir, 'file-'));
    try {
      const transferFile = join(stage, 'download');
      const result = await this.command(operation, { page: args.page, selector: args.selector, url: args.url, transferFile, transferTimeoutMs }, signal);
      signal?.throwIfAborted();
      this.lifetime.signal.throwIfAborted();
      if ((await stat(transferFile)).size > MAX_FILE_BYTES) throw new Error('File exceeds the 8 MiB transfer limit.');
      const bytes = await readFile(transferFile);
      let filename = safeFilename(result?.name);
      const contentType = typeof result?.mime === 'string' ? result.mime.split(';', 1)[0].trim().toLowerCase() : '';
      const filenameMime = /\.jpeg$/i.test(filename) ? 'image/jpeg' : mimeOfHandle(filename);
      const mime = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(contentType) && contentType !== 'application/octet-stream'
        ? contentType : filenameMime;
      const extension = DOWNLOAD_EXTENSIONS[mime];
      if (extension && filenameMime !== mime && !filename.toLowerCase().endsWith(extension)) filename += extension;
      const path = `blobs/downloads/${randomUUID()}-${filename}`;
      return { text: `Downloaded ${JSON.stringify(filename)} (${bytes.byteLength} bytes). Use save_blob with the log: handle below and path ${path} to keep it in the workspace.`,
        blobs: [{ bytes, mime, name: filename, fallbackText: 'Ego downloaded file.' }] };
    } finally {
      await rm(stage, { recursive: true, force: true, maxRetries: 3 });
    }
  }
  private samplingStatus(watch: Watch) {
    const nextOverride = watch.pendingOverride ?? watch.override;
    const next = samplingPlan(this.options.cfg, nextOverride.sampling, nextOverride.danmaku);
    return { batch: watch.batch, current: samplingSummary(watch.plan),
      pending: JSON.stringify(next) !== JSON.stringify(watch.plan) ? samplingSummary(next) : null };
  }
  private updateTiming(watch: Watch, value: any, startedAt: number): void {
    watch.lastTime = value.time;
    watch.playbackRate = typeof value.playbackRate === 'number' && value.playbackRate > 0 ? value.playbackRate : 1;
    const target = watch.since + targetOffset(watch.plan, watch.targetIndex);
    // Poll state during long gaps so a short tail/end or changed playback speed is noticed.
    // The page refuses to capture before targetTime; these checks do not add image frames.
    watch.nextSampleAt = startedAt + Math.min(5000, Math.max(100, (target - watch.lastTime) / watch.playbackRate * 1000));
  }
  private publishScene(watch: Watch, value: any, final = false): void {
    const times: number[] = value.frameTimes ?? [];
    value.observation = { phase: final ? 'ended' : 'scene', ...(final ? { watching: false } : {}), final,
      ...samplingSummary(watch.plan), batch: watch.batch, actualVideoSpanSec: times.length ? times[times.length - 1]! - times[0]! : 0,
      maxActualGapSec: times.length > 1 ? Math.max(...times.slice(1).map((time, i) => time - times[i]!)) : 0 };
    if (watch.smoothWatch && this.pendingScenes.size >= MAX_PENDING_SCENES) {
      const oldest = this.pendingScenes.values().next().value!;
      this.pendingScenes.delete(oldest);
      watch.skipped = { batches: (watch.skipped?.batches ?? 0) + 1, from: watch.skipped?.from ?? oldest.from, to: oldest.to };
    }
    const { enrichmentId, source, ...scene } = value;
    this.pendingScenes.add({ page: watch.page, from: watch.since, to: value.time, value: scene,
      ...(typeof enrichmentId === 'string' && { enrichment: { id: enrichmentId, expiresAt: Date.now() + VIDEO_ENRICHMENT_TIMEOUT_MS } }) });
    this.flushVideoScenes(watch);
  }
  private canDeliverVideo(watch: Watch): boolean {
    return this.running && !this.saved.halted && this.generation === watch.generation
      && (this.watch === watch || (watch.completed === true && this.watch === undefined));
  }
  private flushVideoScenes(watch: Watch, pollDelay?: number): void {
    let ready = 0;
    for (const scene of this.pendingScenes) {
      if (scene.enrichment) { this.scheduleVideoEnrichment(watch, pollDelay); break; }
      if (scene.value) {
        scene.outcome = this.videoOutcome(scene.value);
        scene.value = undefined;
      }
      ready++;
    }
    // A queued callback takes the oldest ready scene at delivery, so replacing a scene does not grow Core's queue.
    for (let remaining = ready - watch.deferredScenes; remaining > 0; remaining--) {
      let rendered = false;
      watch.deferredScenes++;
      this.host?.pushDeferred({ type: 'ego.video.scene', origin: 'external', senderKey: this.id,
        render: () => {
          if (rendered || !this.canDeliverVideo(watch)) return null;
          rendered = true;
          watch.deferredScenes--;
          const scene = this.pendingScenes.values().next().value;
          if (!scene?.outcome) return null;
          const outcome = scene.outcome; this.pendingScenes.delete(scene);
          const skipped = watch.skipped;
          watch.skipped = undefined;
          if (watch.backpressured) void this.serial(() => this.resumeAfterDelivery(watch));
          const gap = skipped ? `\nSkipped video scenes while delivery was backed up: batches=${skipped.batches}, from=${skipped.from}s, to=${skipped.to}s.` : '';
          return { text: `page=${watch.page}${gap}\n${outcome.text}`, blobs: outcome.blobs };
        },
      }, { trigger: 'debounce' });
    }
  }
  private scheduleVideoEnrichment(watch: Watch, delay = VIDEO_ENRICHMENT_POLL_MS): void {
    if (this.enrichmentTimer) return;
    const deadline = Math.min(...[...this.pendingScenes].map(scene => scene.enrichment?.expiresAt ?? Infinity));
    const timer = setTimeout(() => {
      void this.serial(async () => {
        if (this.enrichmentTimer !== timer || !this.canDeliverVideo(watch)) return;
        this.enrichmentTimer = undefined;
        const now = Date.now();
        const waiting = [...this.pendingScenes].flatMap(scene => scene.enrichment && scene.enrichment.expiresAt > now ? [scene.enrichment.id] : []);
        const spaceId = this.saved.spaceId;
        let results: VideoEnrichmentResults | undefined;
        let appMissing = false;
        if (spaceId && waiting.length) {
          const signal = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(VIDEO_ENRICHMENT_PROBE_MS)]);
          // Polling reads optional data. Leave World recovery to foreground operations and sampling.
          const receipt = await this.bridge.run('video', { spaceId, page: watch.page, action: 'watch-enrichment', ids: waiting }, signal)
            .then(normalizeFailure, () => undefined);
          if (!this.canDeliverVideo(watch)) return;
          if (receipt && (STOP_CODES.test(receipt.code ?? receipt.error ?? '') || (receipt.spaceId && receipt.spaceId !== spaceId))) {
            this.cancelWatch();
            await this.event('video.state', 'Video observation stopped: the original Space is unavailable or no longer under agent control.', 'internal');
            return;
          }
          appMissing = receipt?.code === 'EGO_APP_NOT_FOUND';
          if (receipt?.spaceId === spaceId && !receipt.error && !receipt.code && !receipt.uncertain) results = receipt.value;
        }
        for (const scene of this.pendingScenes) {
          if (!scene.enrichment || !scene.value) continue;
          const result = results?.[scene.enrichment.id];
          Object.assign(scene.value, result?.value);
          if (!appMissing && result !== null && !result?.complete && Date.now() < scene.enrichment.expiresAt) continue;
          if (!result?.complete) scene.value.enrichmentIncomplete = true;
          scene.enrichment = undefined;
        }
        this.flushVideoScenes(watch, waiting.length && !results ? VIDEO_ENRICHMENT_RETRY_MS : VIDEO_ENRICHMENT_POLL_MS);
      });
    }, Math.min(delay, Math.max(0, deadline - Date.now())));
    this.enrichmentTimer = timer;
    timer.unref?.();
  }
  private async resumeAfterDelivery(watch: Watch): Promise<void> {
    if (!this.running || this.saved.halted || this.watch !== watch || !watch.backpressured || this.pendingScenes.size >= MAX_PENDING_SCENES) return;
    try {
      const value = await this.command('video', { ...watch, action: 'play' });
      if (!value.found || value.ended || value.paused || value.source !== watch.source) { await this.releaseWatchObservation(this.cancelWatch()); return; }
      watch.backpressured = false; this.updateTiming(watch, value, Date.now()); this.schedule(watch);
      await this.event('video.state', 'Scene delivery caught up; playback and observation resumed.', 'internal');
    } catch (error) { await this.releaseWatchObservation(this.cancelWatch()); await this.event('video.state', `Video observation stopped: ${String(error)}`, 'external'); }
  }
  private schedule(watch: Watch): void {
    if (!this.running || this.saved.halted || this.watch !== watch || (watch.backpressured && !watch.renewDanmakuWatch)) return;
    clearTimeout(this.timer);
    const timer = setTimeout(() => {
      void this.serial(async () => {
        if (this.timer !== timer || !this.running || this.watch !== watch || this.generation !== watch.generation || this.saved.halted) return;
        this.timer = undefined;
        try {
          if (watch.backpressured) {
            try { await this.command('video', { page: watch.page, action: 'watch-renew', renewDanmakuWatch: true }); }
            catch {
              // command() already applies confirmed loss of control or connection.
              // An ordinary renewal failure should leave completed scenes available.
            }
            this.schedule(watch);
            return;
          }
          const observe = watch.targetIndex >= Math.max(1, watch.plan.plannedFrames - 1);
          const startedAt = Date.now();
          let value = await this.command('video', { ...watch, ...captureOptions(watch.plan), collecting: true,
            targetTime: watch.since + targetOffset(watch.plan, watch.targetIndex), batchEndTime: watch.since + watch.plan.windowSec,
            action: observe ? 'look' : 'sample', consumeFrames: observe, holdPlayback: observe && !watch.smoothWatch });
          if (!this.running || this.watch !== watch || this.generation !== watch.generation) return;
          if (!value.found || (!value.ended && value.paused) || value.source !== watch.source || value.time < watch.lastTime - 0.02) {
            await this.releaseWatchObservation(this.cancelWatch());
            await this.event('video.state', `Watching stopped: ${JSON.stringify({ page: watch.page, found: value.found, paused: value.paused, ended: value.ended, sourceChanged: value.source !== watch.source })}`, 'internal'); return;
          }
          if (value.samplePending) { this.updateTiming(watch, value, startedAt); this.schedule(watch); return; }
          if (value.ended) {
            if (!observe && !value.batchComplete) value = await this.command('video', { ...watch, ...captureOptions(watch.plan), collecting: true, action: 'look', consumeFrames: true });
            if (!this.running || this.watch !== watch || this.generation !== watch.generation) return;
            if (!value.found || !value.ended || value.source !== watch.source) { await this.releaseWatchObservation(this.cancelWatch()); return; }
            // Natural completion keeps its last scene deliverable. Explicit cancellation still invalidates it.
            watch.completed = true; this.watch = undefined; this.timer = undefined;
            if (value.time !== watch.since) this.publishScene(watch, value, true);
            await this.releaseWatchObservation(watch.page);
            await this.event('video.state', `Playback ended; final observation generated for page=${watch.page}.`, 'internal');
            return;
          }
          const completed = observe || value.batchComplete;
          if (completed && value.time !== watch.since) {
            this.publishScene(watch, value);
          }
          if (completed) {
            watch.since = value.time; watch.batch++; watch.targetIndex = 1;
            if (watch.pendingOverride) { watch.override = watch.pendingOverride; watch.pendingOverride = undefined; }
            watch.plan = samplingPlan(this.options.cfg, watch.override.sampling, watch.override.danmaku);
          } else {
            watch.targetIndex++;
            // Skip targets already passed; never pretend catch-up frames reconstruct the past.
            while (watch.targetIndex < watch.plan.plannedFrames - 1 && watch.since + targetOffset(watch.plan, watch.targetIndex) <= value.time + 0.02) watch.targetIndex++;
          }
          this.updateTiming(watch, value, startedAt);
          if (completed && !watch.smoothWatch && this.pendingScenes.size >= MAX_PENDING_SCENES) {
            watch.backpressured = true;
            if (!value.playbackHeld) await this.command('video', { ...watch, action: 'pause', preserveFrames: true });
            await this.event('video.state', 'Playback paused while completed mosaics wait for delivery. Observation resumes automatically after delivery; queued scenes are retained.', 'internal');
            this.schedule(watch);
            return;
          }
          if (value.playbackHeld) {
            const resumedAt = Date.now();
            const resumed = await this.command('video', { ...watch, action: 'play' });
            if (!resumed.found || resumed.paused || resumed.ended || resumed.source !== watch.source) { await this.releaseWatchObservation(this.cancelWatch()); return; }
            this.updateTiming(watch, resumed, resumedAt);
          }
          this.schedule(watch);
        } catch (error) {
          await this.releaseWatchObservation(this.cancelWatch());
          await this.event('video.state', `Video observation stopped: ${String(error)}`, 'external');
        }
      });
    }, watch.backpressured ? HELD_DANMAKU_RENEW_MS : Math.max(0, watch.nextSampleAt - Date.now()));
    this.timer = timer;
    timer.unref?.();
  }
  private videoOutcome(value: any): ToolOutcome {
    const danmaku = value.danmaku;
    if (!Array.isArray(danmaku?.comments)) return this.outcome(value);
    const comments = danmaku.comments.map(({ time, text, likes }: { time: number; text: string; likes?: number }) => ({ time, text, likes }));
    return this.outcome({ ...value, danmaku: { ...danmaku, comments } });
  }
  private outcome(value: any, offset = 0, maxChars = this.options.cfg.maxChars): ToolOutcome {
    const image = value && typeof value === 'object' ? value.image : undefined;
    const frameTimes = Array.isArray(value?.frameTimes) ? value.frameTimes.filter((n: unknown) => typeof n === 'number' && Number.isFinite(n)).slice(0, 9) : undefined;
    const capture = frameTimes?.length && /^video-(mosaic|frame)$/.test(value.capture ?? '') ? frameTimes.length > 1 ? 'video-mosaic' : 'video-frame' : value?.capture;
    // Put frame metadata first so full video receipts only need it once.
    const content = image ? { capture, frameCount: frameTimes?.length, frameTimes, observation: value.observation, ...value, image: undefined } : value;
    if (image) { content.capture = capture; if (frameTimes) { content.frameCount = frameTimes.length; content.frameTimes = frameTimes; } }
    const text = typeof content === 'string' ? content : JSON.stringify(content) ?? 'null';
    offset = bounded(offset, 0, text.length, 0);
    const limit = bounded(maxChars, 100, 60000, 16000);
    const end = Math.min(text.length, offset + limit);
    const frameHeader = frameTimes && (offset > 0 || end < text.length) ? ` frameCount=${frameTimes.length} frameTimes=${JSON.stringify(frameTimes)}` : '';
    const result: ToolOutcome = { text: `offset=${offset} end=${end} totalChars=${text.length} truncated=${end < text.length}${frameHeader}\n${text.slice(offset, end)}` };
    if (image?.base64 && /^image\/(jpeg|png)$/.test(image.mime)) result.blobs = [{ bytes: Buffer.from(image.base64, 'base64'), mime: image.mime, name: 'ego-frame.jpg', fallbackText: `Ego image: ${capture ?? 'page viewport'}; time=${value.time ?? 'n/a'} s.${frameHeader} Image understanding requires a vision-capable model.` }];
    if (image?.mime && this.host?.modelFacts?.accepts(image.mime) === false) result.text += '\nThe configured model does not accept this image MIME. It can read the returned subtitles; choose a vision-capable model to interpret the frames.';
    return result;
  }
  private async event(type: string, text: string, origin: EventOrigin): Promise<void> {
    // Hot activation waits for the current model batch. Do not start one from inside start().
    const event = await this.host?.pushEvent({ type: `ego.${type}`, source: this.id, senderKey: this.id, ts: nowIso(this.options.timezone), text, origin },
      { trigger: this.starting ? 'piggyback' : 'flush' });
    if (this.starting && event?.contextDelivery === 'deliver') this.startupEvents.push(event.cursor);
  }
  private reportCommandError(diagnostic: string): void {
    this.lastCommandError = diagnostic;
    this.host?.log.info('Ego command failed.', { diagnostic });
  }
}
export function normalizeUrl(input: string): string {
  const url = /^BV[0-9A-Za-z]+$/.test(input) ? `https://www.bilibili.com/video/${input}` : /^[a-z][a-z0-9+.-]*:/i.test(input) ? input : `https://${input}`;
  const parsed = new URL(url);
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) throw new Error('Only HTTP(S) URLs without embedded credentials are supported.');
  return parsed.href;
}
function validate(operation: string, input: Record<string, unknown>): Record<string, unknown> {
  const args = { ...input };
  const spec = EGO_TOOL_DECLS.find(t => t.name === `ego_${operation}`)!;
  const properties = spec.parameters.properties as Record<string, { type?: string }>;
  const extra = Object.keys(args).find(key => !Object.hasOwn(properties, key));
  if (extra !== undefined) throw new Error(`Unknown parameter: ${extra}`);
  for (const [key, property] of Object.entries(properties)) {
    if (property.type === 'boolean' && args[key] !== undefined && typeof args[key] !== 'boolean') throw new Error(`${key} must be a boolean.`);
  }
  for (const key of spec.parameters.required as string[]) {
    if (args[key] === undefined) throw new Error(`${key} is required.`);
    if (properties[key]?.type === 'string' && (typeof args[key] !== 'string' || (key !== 'text' && !String(args[key]).trim()))) throw new Error(`${key} must be a non-empty string.`);
  }
  if (args.page && !/^p[1-9][0-9]*$/.test(String(args.page))) throw new Error('Invalid page label; use ego_tabs.');
  if (args.url !== undefined && operation !== 'download') args.url = normalizeUrl(String(args.url).trim());
  if (operation === 'upload') {
    const path = String(args.handle).slice(4);
    if (!String(args.handle).startsWith('mem:') || /[\\:\x00-\x1f]/.test(path) || path.split('/').some(part => !part || part.startsWith('.'))) {
      throw new Error('Use a mem: handle for a workspace file, e.g. mem:blobs/photo.png.');
    }
  }
  if (operation === 'download') {
    const targets = [args.selector, args.url].filter(value => value !== undefined);
    if (targets.length !== 1 || typeof targets[0] !== 'string' || !targets[0].trim()) throw new Error('Provide exactly one non-empty selector or url.');
  }
  for (const key of ['time', 'since', 'offset', 'maxChars', 'index', 'deltaY', 'x', 'y']) {
    if (args[key] !== undefined && (typeof args[key] !== 'number' || !Number.isFinite(args[key]))) throw new Error(`${key} must be a finite number.`);
  }
  for (const key of ['time', 'since', 'offset', 'index']) if (Number(args[key]) < 0) throw new Error(`${key} must be >= 0.`);
  if (operation === 'video') {
    if (!['inspect', 'play', 'pause', 'seek', 'look', 'watch', 'tune', 'exit'].includes(String(args.action))) throw new Error('Invalid video action.');
    if (args.action === 'seek' && args.time === undefined) throw new Error('seek requires time in seconds.');
    if (args.danmaku !== undefined && !['watch', 'tune', 'look'].includes(String(args.action))) {
      throw new Error('danmaku is only available on watch, tune or look.');
    }
  }
  if (operation === 'bilibili' && (!['search', 'related', 'comments'].includes(String(args.action)) || (args.action === 'search' && (typeof args.query !== 'string' || !args.query.trim())))) throw new Error('Invalid Bilibili action or missing search query.');
  return args;
}
