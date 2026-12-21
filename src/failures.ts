import type { BridgeReceipt } from './bridge.ts';

export const PAGE_SCRIPTS_DISABLED = {
  error: 'Page JavaScript is disabled in the Ego settings.',
  code: 'EGO_PAGE_SCRIPTS_DISABLED',
  uncertain: false,
} as const;

export function isLauncherAppNotFound(stderr: string): boolean {
  return /^[ \t]*Failed to start ego lite: cannot find the app for \S/im.test(stderr);
}

export function normalizeSavedFailure(receipt: BridgeReceipt): BridgeReceipt {
  const launcherError = /^(?:UNCERTAIN:\s*)?ego-browser exited 3:[ \t]*([\s\S]*)$/i.exec(receipt.error ?? '');
  if (receipt.uncertain && (!receipt.code || receipt.code === 'UNCERTAIN') && launcherError && isLauncherAppNotFound(launcherError[1])) {
    return { ...receipt, code: 'EGO_APP_NOT_FOUND', uncertain: false };
  }
  return normalizeFailure(receipt);
}

/** Older Ego versions report a missing Space only through this exact diagnostic. */
export function missingSpaceId(error: string): number | undefined {
  const match = /^task space not found:\s*(\d+)\s*$/i.exec(error);
  return match ? Number(match[1]) : undefined;
}

/** Ego rejects an elevated client before executing the requested browser script. */
export function normalizeFailure(receipt: BridgeReceipt): BridgeReceipt {
  // Stable transport/control codes take precedence over quoted text in diagnostics.
  if (receipt.code) return receipt;
  const error = receipt.error ?? '';
  if (/ego lite closed the connection because ego-browser is running as administrator/i.test(error)) {
    return { ...receipt, code: 'EGO_CLIENT_ELEVATED', uncertain: false };
  }
  if (/\bENOENT\b/.test(error) && !receipt.uncertain) return { ...receipt, code: 'EGO_CLI_NOT_FOUND', uncertain: false };
  if (/Failed to connect to ego_cli bootstrap/i.test(error)) return { ...receipt, code: 'EGO_BROWSER_UNAVAILABLE', uncertain: false };
  if (!receipt.uncertain && missingSpaceId(error) !== undefined) return { ...receipt, code: 'EGO_TASK_SPACE_NOT_FOUND' };
  return receipt;
}
export function isConnectionFailure(code?: string): boolean {
  return ['EGO_CLIENT_ELEVATED', 'EGO_CLI_NOT_FOUND', 'EGO_APP_NOT_FOUND', 'EGO_BROWSER_UNAVAILABLE', 'EGO_HELPER_UNAVAILABLE', 'EGO_HELPER_REQUIRED', 'EGO_HELPER_VERSION'].includes(code ?? '');
}
