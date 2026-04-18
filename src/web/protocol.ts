export type ClientToServerMessage =
  | { type: 'hello'; sessionId?: string; resume?: string }
  | { type: 'user'; content: string }
  | { type: 'control_response'; requestId: string; allow: boolean }
  | { type: 'cancel' }
  | { type: 'kill' };

export type ServerToClientMessage =
  | { type: 'ready'; sessionId: string }
  | { type: 'event'; event: unknown; raw?: string }
  | { type: 'stderr'; data: string }
  | { type: 'status'; data: string }
  | { type: 'exit'; code: number | null; signal?: string };

export function safeParseClientMessage(raw: string): ClientToServerMessage | null {
  try {
    const msg = JSON.parse(raw);
    if (!msg || typeof msg !== 'object') return null;
    const type = (msg as any).type;
    switch (type) {
      case 'hello':
        if ((msg as any).sessionId != null && typeof (msg as any).sessionId !== 'string') return null;
        if ((msg as any).resume != null && typeof (msg as any).resume !== 'string') return null;
        return {
          type: 'hello',
          sessionId: (msg as any).sessionId,
          resume: (msg as any).resume,
        };
      case 'input':
        return null;
      case 'user':
        if (typeof (msg as any).content !== 'string') return null;
        return { type: 'user', content: (msg as any).content };
      case 'control_response':
        if (typeof (msg as any).requestId !== 'string') return null;
        if (typeof (msg as any).allow !== 'boolean') return null;
        return { type: 'control_response', requestId: (msg as any).requestId, allow: (msg as any).allow };
      case 'cancel':
        return { type: 'cancel' };
      case 'kill':
        return { type: 'kill' };
      default:
        return null;
    }
  } catch {
    return null;
  }
}

