import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const missingBootstrap = 'start-ego-helper.cjs is missing. Regenerate the launch scripts from the Ego control panel.';
const batch = [
  '@echo off',
  'setlocal DisableDelayedExpansion',
  'set "ego_node="',
  'for %%I in (node.exe) do set "ego_node=%%~$PATH:I"',
  'if defined ego_node goto launch',
  'echo Node.js 22 or later is required. node.exe was not found on PATH.',
  '>>"%~dp0launcher.log" echo Node.js 22 or later is required. node.exe was not found on PATH.',
  'goto failed',
  ':launch',
  'if not exist "%~dp0start-ego-helper.cjs" (',
  `  echo ${missingBootstrap}`,
  `  >>"%~dp0launcher.log" echo ${missingBootstrap}`,
  '  goto failed',
  ')',
  '"%ego_node%" "%~dp0start-ego-helper.cjs"',
  // CMD compares ERRORLEVEL as a signed integer. A crash status can be negative.
  'if errorlevel 1 goto failed',
  'if errorlevel 0 exit /b 0',
  ':failed',
  'pause',
  'exit /b 1',
  '',
].join('\r\n');

export async function prepareHelperLauncher(dir: string, cliFile: string): Promise<{ launcherFile: string; helperDir: string }> {
  if (process.platform !== 'win32') throw new Error('Run the helper with node dist/ego-helper.mjs --dir <directory> from a non-root terminal.');
  const helperDir = resolve(dir);
  await mkdir(helperDir, { recursive: true });
  const runtime = new URL('../dist/ego-helper-launcher.mjs', import.meta.url).href;
  const script = `async function main() {
  if (Number(process.versions.node.split('.')[0]) < 22) {
    throw new Error('Node.js 版本不可用：v' + process.versions.node + '。普通权限助手需要 Node.js 22 或以上版本。');
  }
  const { launchHelper } = await import(${JSON.stringify(runtime)});
  await launchHelper(__dirname, ${JSON.stringify(cliFile || 'ego-browser')});
}
main().catch(error => {
  process.exitCode = 1;
  const message = 'Ego 助手启动失败：' + error.message;
  console.error(message);
  // This diagnostic also runs on versions that predate the node: prefix in require().
  const log = require('path').join(__dirname, 'launcher.log');
  try { require('fs').appendFileSync(log, new Date().toISOString() + ' ' + message + '\\n'); } catch {}
  console.error('启动诊断：' + log);
});
`;
  const launcherFile = join(helperDir, 'start-ego-helper.cmd');
  await writeFile(join(helperDir, 'start-ego-helper.cjs'), script, 'utf8');
  await writeFile(launcherFile, batch, 'ascii');
  return { launcherFile, helperDir };
}
