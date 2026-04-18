import type { LogOption } from '../types/logs.js';
import {
  getSessionIdFromLog,
  loadMessageLogs,
} from '../utils/sessionStorage.js';
import { validateUuid } from '../utils/uuid.js';

export type WebSessionRow = {
  id: string;
  title: string;
  updatedAt: string;
  path?: string;
};

/**
 * 当前工程（process.cwd() / bootstrap originalCwd）下的可恢复会话列表。
 */
export async function getWebSessionsForCurrentProject(): Promise<WebSessionRow[]> {
  const logs: LogOption[] = await loadMessageLogs();
  const rows: WebSessionRow[] = [];
  for (const log of logs) {
    const id = getSessionIdFromLog(log);
    if (!id || !validateUuid(id)) continue;
    const rawTitle = (log.customTitle || log.firstPrompt || '').trim();
    const title =
      rawTitle.length > 0
        ? rawTitle.slice(0, 200)
        : `${id.slice(0, 8)}…`;
    rows.push({
      id,
      title,
      updatedAt: log.modified.toISOString(),
      path: log.fullPath,
    });
  }
  rows.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return rows;
}
