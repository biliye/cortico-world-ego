import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { build } from 'esbuild';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { HELPER_PROTOCOL, HelperBridge, readEndpoint } from '../src/helper-bridge.ts';
import { startHelper } from '../src/helper.ts';

const windows = it.runIf(process.platform === 'win32');
let root: string, helperDir: string, bundle: string, cliFile: string;
const exec = promisify(execFile);
beforeEach(async () => {
  if (process.platform !== 'win32') return;
  root = await mkdtemp(join(process.cwd(), '.test-data-launcher-'));
  const fixture = join(root, "中文 包 & ' %");
  helperDir = join(fixture, "助手 data & ' % !");
  bundle = join(fixture, 'dist', 'ego-helper.mjs');
  cliFile = join(fixture, "浏览器 & ' % !.exe");
  const module = join(fixture, 'src', 'launcher.mjs');
  await mkdir(join(fixture, 'dist'), { recursive: true });
  await build({ entryPoints: [resolve('src/helper-launcher.ts')], outfile: module, bundle: true, format: 'esm', platform: 'node', target: 'node22' });
  await build({ entryPoints: [resolve('src/helper-launch-runtime.ts')], outfile: join(fixture, 'dist', 'ego-helper-launcher.mjs'), bundle: true, format: 'esm', platform: 'node', target: 'node22' });
  // Use native Node import so the fixture retains import.meta.url relative to its own bundle.
  const code = `const {prepareHelperLauncher}=await import(${JSON.stringify(pathToFileURL(module).href)});await prepareHelperLauncher(${JSON.stringify(helperDir)},${JSON.stringify(cliFile)});`;
  await exec(process.execPath, ['--input-type=module', '-e', code], { windowsHide: true });
});
afterEach(async () => {
  if (process.platform !== 'win32' || !root) return;
  const helper = new HelperBridge(helperDir, () => 1000);
  const endpoint = await readEndpoint(helperDir).catch(() => undefined);
  if (await helper.status() !== 'offline') {
    await helper.stop();
  }
  if (endpoint) {
    // Only this test's generated fixture writes this isolated endpoint.
    for (let n = 0; n < 20; n++) {
      try { process.kill(endpoint.pid, 0); } catch { break; }
      await new Promise(r => setTimeout(r, 50));
    }
    try { process.kill(endpoint.pid); } catch { /* Already exited. */ }
  }
  if (!root.startsWith(join(process.cwd(), '.test-data-launcher-'))) throw new Error('Unsafe cleanup');
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
function launch(env: NodeJS.ProcessEnv = {}) {
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
    const child = execFile(process.env.ComSpec ?? 'cmd.exe', ['/d', '/v:on', '/c', 'start-ego-helper.cmd'], {
      cwd: helperDir, env: { ...process.env, ...env }, windowsHide: true, timeout: 18000,
    }, (error, stdout, stderr) => {
      if (error && typeof error.code !== 'number') reject(error);
      else resolve({ code: Number(error?.code ?? 0), stdout, stderr });
    });
    child.stdin?.end(); // Let the batch file's error pause read EOF.
  });
}

windows('preserves the failure path for a Windows native crash exit code', async () => {
  const entry = join(helperDir, 'start-ego-helper.cjs');
  const crashCode = 0xc0000005;
  await writeFile(entry, 'process.exit(' + crashCode + ');\n');
  await expect(exec(process.execPath, [entry], { windowsHide: true })).rejects.toMatchObject({ code: crashCode });
  expect((await launch()).code).toBe(1);
});

windows('explains how to regenerate when the companion startup file is missing', async () => {
  await unlink(join(helperDir, 'start-ego-helper.cjs'));
  const result = await launch();
  const instruction = 'Regenerate the launch scripts from the Ego control panel.';
  expect(result.code).toBe(1);
  expect(result.stdout).toContain('start-ego-helper.cjs is missing.');
  expect(result.stdout).toContain(instruction);
  expect(await readFile(join(helperDir, 'launcher.log'), 'utf8')).toContain(instruction);
});

windows('reports a missing helper bundle and preserves a startup diagnostic', async () => {
  const result = await launch();
  expect(result.code).toBe(1);
  expect(result.stderr).toContain('ego-helper.mjs');
  expect(await readFile(join(helperDir, 'launcher.log'), 'utf8')).toContain('ego-helper.mjs');
  await expect(readEndpoint(helperDir)).rejects.toMatchObject({ code: 'ENOENT' });
});
windows('explains that Node must be installed when it is absent from the ordinary-user PATH', async () => {
  await writeFile(bundle, 'throw new Error("must not start");');
  const result = await launch({ PATH: '' });
  expect(result.code).toBe(1);
  expect(result.stdout).toContain('node.exe was not found on PATH');
  expect(await readFile(join(helperDir, 'launcher.log'), 'utf8')).toContain('node.exe was not found on PATH');
  expect(result.stdout).toContain('22');
});
windows('rejects an older Node before starting a hidden child', async () => {
  await writeFile(bundle, 'throw new Error("must not start");');
  const oldNode = join(root, 'old-node.cjs');
  await writeFile(oldNode, `
    Object.defineProperty(process.versions, 'node', { value: '14.17.6' });
    const Module = require('module');
    const originalRequire = Module.prototype.require;
    Module.prototype.require = function (id) {
      if (id.startsWith('node:')) throw new Error('Cannot find module ' + id);
      return originalRequire.call(this, id);
    };
  `);
  const result = await launch({ NODE_OPTIONS: '--unhandled-rejections=warn --require "' + oldNode.replaceAll('\\', '/') + '"' });
  expect(result.code).toBe(1);
  expect(result.stderr).toContain('v14.17.6');
  expect(result.stderr).toContain('22');
  expect(await readFile(join(helperDir, 'launcher.log'), 'utf8')).toContain('v14.17.6');
  await expect(readEndpoint(helperDir)).rejects.toMatchObject({ code: 'ENOENT' });
});
windows('shows a hidden child startup error instead of reporting success', async () => {
  await writeFile(bundle, "console.error('TEST_HELPER_STARTUP_CRASH');process.exitCode=7;");
  const result = await launch();
  expect(result.code).toBe(1);
  expect(result.stderr).toContain('TEST_HELPER_STARTUP_CRASH');
  expect(await readFile(join(helperDir, 'helper.stderr.log'), 'utf8')).toContain('TEST_HELPER_STARTUP_CRASH');
  await expect(readEndpoint(helperDir)).rejects.toMatchObject({ code: 'ENOENT' });
});
windows('starts the bundled ordinary-permission helper without touching a browser', async () => {
  await build({ entryPoints: [resolve('src/helper.ts')], outfile: bundle, bundle: true, format: 'esm', platform: 'node', target: 'node22' });
  const result = await launch();
  expect(result.code).toBe(0);
  await expect(readFile(join(helperDir, 'start-ego-helper.ps1'))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await new HelperBridge(helperDir, () => 1000).probe()).toBe(true);
  const endpoint = await readEndpoint(helperDir);
  expect(result.stdout + result.stderr).not.toContain(endpoint.token);
});
async function writeHelperFixture(file: string, protocol: number) {
  await writeFile(file, `
    import {createServer} from 'node:http';
    import {writeFile,unlink} from 'node:fs/promises';
    import {join} from 'node:path';
    const dir=process.argv[process.argv.indexOf('--dir')+1],token='a'.repeat(64);
    const server=createServer((req,res)=>{
      if(req.headers.authorization!=='Bearer '+token){res.writeHead(401);res.end();return;}
      res.setHeader('content-type','application/json');
      res.end(JSON.stringify({protocol:${protocol},elevated:false,pid:process.pid}));
      if(req.url==='/shutdown'){
        server.closeIdleConnections();
        server.close(()=>unlink(join(dir,'endpoint.json')));
      }
    });
    server.listen(0,'127.0.0.1',async()=>{
      console.error('preserve-existing-log', process.argv[process.argv.indexOf('--cli')+1]);
      // A partially written endpoint must not be mistaken for readiness.
      await writeFile(join(dir,'endpoint.json'),'{');
      setTimeout(async()=>{await writeFile(join(dir,'endpoint.json'),JSON.stringify({protocol:${protocol},port:server.address().port,token,pid:process.pid}));},300);
    });
  `);
}
windows('requires authenticated readiness and does not launch or overwrite logs on a second run', async () => {
  await writeHelperFixture(bundle, HELPER_PROTOCOL);
  const first = await launch();
  expect(first.code).toBe(0);
  expect(await new HelperBridge(helperDir, () => 1000).probe()).toBe(true);
  const endpoint = await readEndpoint(helperDir);
  expect(first.stdout + first.stderr).not.toContain(endpoint.token);
  const originalLog = await readFile(join(helperDir, 'helper.stderr.log'), 'utf8');
  expect(originalLog).toContain('preserve-existing-log');
  expect(originalLog).toContain(cliFile);
  const second = await launch();
  expect(second.code).toBe(0);
  expect(second.stdout).toContain('已经在运行');
  expect((await readEndpoint(helperDir)).pid).toBe(endpoint.pid);
  expect(await readFile(join(helperDir, 'helper.stderr.log'), 'utf8')).toBe(originalLog);
});
windows('refuses to reuse a running protocol 3 helper and starts the new helper after authenticated stop', async () => {
  const oldBundle = join(root, 'legacy-helper.mjs');
  await writeHelperFixture(oldBundle, 3);
  await writeHelperFixture(bundle, HELPER_PROTOCOL);
  const legacy = spawn(process.execPath, [oldBundle, '--dir', helperDir], { windowsHide: true, stdio: 'ignore' });
  try {
    await vi.waitFor(async () => expect((await readEndpoint(helperDir)).pid).toBe(legacy.pid), { timeout: 3000 });
    const helper = new HelperBridge(helperDir, () => 1000);
    expect(await helper.status()).toBe('incompatible');
    expect(await helper.probe()).toBe(false);
    expect(await helper.run('tabs', {})).toMatchObject({ code: 'EGO_HELPER_VERSION', uncertain: false });
    await expect(startHelper({ dir: helperDir, checkElevated: async () => false })).rejects.toThrow('EGO_HELPER_VERSION');
    const blocked = await launch();
    expect(blocked.code).toBe(1);
    expect(blocked.stderr).toContain('旧版 Ego 助手');
    expect((await readEndpoint(helperDir)).pid).toBe(legacy.pid);
    await expect(readFile(join(helperDir, 'helper.stderr.log'))).rejects.toMatchObject({ code: 'ENOENT' });

    await helper.stop();
    await vi.waitFor(async () => expect(await helper.status()).toBe('offline'), { timeout: 3000 });
    const updated = await launch();
    expect(updated.code).toBe(0);
    expect(await helper.probe()).toBe(true);
    expect((await readEndpoint(helperDir)).protocol).toBe(HELPER_PROTOCOL);
  } finally {
    if (legacy.exitCode === null && legacy.signalCode === null) legacy.kill();
  }
}, 20000);
