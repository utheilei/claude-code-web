import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { getOriginalCwd } from '../bootstrap/state.js';
import type { SerializedMessage } from '../types/logs.js';
import {
  getProjectDir,
  getSessionIdFromLog,
  loadMessageLogs,
  loadTranscriptFromFile,
} from '../utils/sessionStorage.js';
import { validateUuid } from '../utils/uuid.js';

/** 与 WebSocket `event` 负载对齐，供前端复用渲染逻辑 */
export type WebTranscriptStreamEvent = Record<string, unknown>;

const MAX_TRANSCRIPT_EVENTS = 12000;

function serializedToStreamEvent(m: SerializedMessage): WebTranscriptStreamEvent | null {
  switch (m.type) {
    case 'user': {
      if ('isMeta' in m && m.isMeta) return null;
      const u = m as {
        type: 'user';
        message: { role: string; content: unknown };
        tool_use_result?: unknown;
      };
      return {
        type: 'user',
        message: u.message,
        ...(u.tool_use_result != null ? { tool_use_result: u.tool_use_result } : {}),
      };
    }
    case 'assistant': {
      const a = m as {
        type: 'assistant';
        message: { role: string; content?: unknown; text?: unknown };
      };
      return { type: 'assistant', message: a.message };
    }
    default:
      return null;
  }
}

/**
 * 从当前工程目录下的会话 jsonl 加载完整 transcript，转为与 stream-json 事件同构的对象列表。
 */
export async function getWebTranscriptEvents(sessionId: string): Promise<WebTranscriptStreamEvent[]> {
  if (!validateUuid(sessionId)) {
    throw new Error('Invalid session id');
  }

  /** 优先直接路径，避免每次全量 loadMessageLogs（大仓库下易慢、易与其它请求争用） */
  let filePath: string | undefined;
  const candidate = join(getProjectDir(getOriginalCwd()), `${sessionId}.jsonl`);
  if (existsSync(candidate)) {
    filePath = candidate;
  } else {
    const logs = await loadMessageLogs();
    for (const log of logs) {
      const id = getSessionIdFromLog(log);
      if (id === sessionId && log.fullPath) {
        filePath = log.fullPath;
        break;
      }
    }
  }
  if (!filePath) {
    throw new Error('Session not found for current project');
  }

  const logOption = await loadTranscriptFromFile(filePath);
  const out: WebTranscriptStreamEvent[] = [];
  for (const m of logOption.messages) {
    const ev = serializedToStreamEvent(m as SerializedMessage);
    if (ev) out.push(ev);
    if (out.length >= MAX_TRANSCRIPT_EVENTS) break;
  }
  return out;
}
