import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { open, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { HelperBridge } from './helper-bridge.ts';
import { isElevated } from './permissions.ts';

export async function launchHelper(helperDir: string, cliFile: string): Promise<void> {
  if (await isElevated()) throw new Error('请在文件资源管理器中普通双击启动脚本，不要以管理员身份运行。');
  const bridge = new HelperBridge(helperDir, () => 1000);
  const status = await bridge.status();
  if (status === 'ready') {
    console.log('Ego 助手已经在运行，请回到面板点击「连接浏览器」。');
    return;
  }
  if (status === 'incompatible') throw new Error('检测到旧版 Ego 助手。请在扩展控制面板点击「停止助手」，再运行新启动脚本。');

  const bundle = fileURLToPath(new URL('./ego-helper.mjs', import.meta.url));
  if (!(await stat(bundle).catch(() => undefined))?.isFile()) {
    throw new Error('未找到扩展包的 ego-helper.mjs。请更新或重新安装 Ego 扩展，重启宿主后重新生成启动脚本。');
  }
  const stderrFile = join(helperDir, 'helper.stderr.log');
  let child: ChildProcess | undefined;
  try {
    const stdout = await open(join(helperDir, 'helper.stdout.log'), 'w');
    try {
      const stderr = await open(stderrFile, 'w');
      try {
        child = spawn(process.execPath, [bundle, '--dir', helperDir, '--cli', cliFile], {
          detached: true, windowsHide: true, stdio: ['ignore', stdout.fd, stderr.fd],
        });
        await once(child, 'spawn');
      } finally { await stderr.close(); }
    } finally { await stdout.close(); }

    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error('助手进程已退出：' + (child.exitCode ?? child.signalCode));
      }
      const status = await bridge.status(child.pid);
      if (status === 'ready') {
        child.unref();
        console.log('Ego 助手已启动，请回到面板点击「连接浏览器」。');
        return;
      }
      if (status === 'incompatible') throw new Error('启动了不兼容的 Ego 助手。请先停止助手，更新扩展并重新生成启动脚本。');
      await delay(200);
    }
    throw new Error('10 秒内未能确认助手启动成功。请查看下方日志。');
  } catch (error) {
    if (child) {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      const stderr = await readFile(stderrFile, 'utf8').catch(() => '');
      if (stderr) console.error(stderr.trimEnd().split(/\r?\n/).slice(-30).join('\n'));
    }
    console.error('助手错误日志：' + stderrFile);
    throw error;
  }
}
