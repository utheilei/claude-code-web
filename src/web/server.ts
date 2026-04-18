import { randomUUID } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { safeParseClientMessage, type ServerToClientMessage } from './protocol.js';

type StartWebServerOptions = {
  hostname: string;
  port: number;
};

type Session = {
  id: string;
  proc: ReturnType<typeof Bun.spawn> | null;
  stdoutBuffer: string;
};

const sessions = new Map<string, Session>();

function uiPath(...parts: string[]) {
  // src/web/server.ts -> src/web/ui/*
  const here = fileURLToPath(new URL('.', import.meta.url));
  return join(here, 'ui', ...parts);
}

function nodeModulesPath(...parts: string[]) {
  return join(process.cwd(), 'node_modules', ...parts);
}

function send(ws: any, msg: ServerToClientMessage) {
  ws.send(JSON.stringify(msg));
}

function spawnCliStreamJson(): ReturnType<typeof Bun.spawn> {
  const cwd = process.cwd();
  const env = { ...process.env, CLAUDE_CODE_ENTRYPOINT: 'web' };

  const args = [
    '--input-format=stream-json',
    '--output-format=stream-json',
    '--verbose',
    '--replay-user-messages',
    // Emit can_use_tool control_request on stdout so the Web UI can show allow/deny.
    // Without stdio here, permissions resolve only via hasPermissionsToUseTool (no SDK prompt).
    '--permission-prompt-tool=stdio',
  ];

  const cmd =
    process.platform === 'win32'
      ? ['cmd', '/c', 'bin\\claude-haha.cmd', ...args]
      : ['bash', '-lc', `./bin/claude-haha ${args.map(a => `'${a}'`).join(' ')}`];

  return Bun.spawn({
    cmd,
    cwd,
    env,
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  });
}

async function pumpStream(
  stream: ReadableStream<Uint8Array>,
  onChunk: (text: string) => void,
): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value && value.length) onChunk(decoder.decode(value, { stream: true }));
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }
}

function flushStdoutLines(ws: any, session: Session) {
  for (;;) {
    const idx = session.stdoutBuffer.indexOf('\n');
    if (idx === -1) break;
    const line = session.stdoutBuffer.slice(0, idx).trimEnd();
    session.stdoutBuffer = session.stdoutBuffer.slice(idx + 1);
    if (!line) continue;
    try {
      const event = JSON.parse(line);
      send(ws, { type: 'event', event });
    } catch {
      // Preserve raw non-json lines (should be rare; stream-json guard diverts most to stderr)
      send(ws, { type: 'event', event: { type: 'raw', data: line }, raw: line });
    }
  }
}

export async function startWebServer({ hostname, port }: StartWebServerOptions): Promise<void> {
  const server = Bun.serve({
    hostname,
    port,
    development: process.env.NODE_ENV !== 'production',
    websocket: {
      open(ws) {
        const sessionId = randomUUID();
        const session: Session = { id: sessionId, proc: null, stdoutBuffer: '' };
        sessions.set(sessionId, session);
        (ws as any).__session = session;

        send(ws, { type: 'ready', sessionId });
        send(ws, { type: 'status', data: '已连接，正在启动后端进程…' });

        const proc = spawnCliStreamJson();
        session.proc = proc;
        send(ws, { type: 'status', data: '后端进程已启动（stream-json）' });

        if (proc.stdout && typeof proc.stdout !== 'number') {
          void pumpStream(proc.stdout, (text) => {
            session.stdoutBuffer += text;
            flushStdoutLines(ws, session);
          });
        }
        if (proc.stderr && typeof proc.stderr !== 'number') {
          void pumpStream(proc.stderr, (text) => send(ws, { type: 'stderr', data: text }));
        }
        void proc.exited.then((code) => {
          send(ws, { type: 'exit', code });
          send(ws, { type: 'status', data: '后端进程已退出（你可以刷新页面重连）' });
        });
      },
      message(ws, raw) {
        const text =
          typeof raw === 'string'
            ? raw
            : raw instanceof ArrayBuffer
              ? new TextDecoder().decode(raw)
              : ArrayBuffer.isView(raw)
                ? new TextDecoder().decode(raw)
                : String(raw);
        const msg = safeParseClientMessage(text);
        if (!msg) return;

        // We store sessionId client-side; for minimal server, tie proc to this ws instance via a symbol.
        const s = (ws as any).__session as Session | undefined;
        if (!s) {
          // First message can attach the session
          if (msg.type === 'hello') {
            const found = msg.sessionId ? sessions.get(msg.sessionId) : null;
            if (found) (ws as any).__session = found;
          }
          return;
        }
        const proc = s.proc;
        if (!proc) return;

        switch (msg.type) {
          case 'user': {
            try {
              const line = JSON.stringify({
                type: 'user',
                session_id: '',
                message: { role: 'user', content: msg.content },
                parent_tool_use_id: null,
              });
              if (proc.stdin && typeof proc.stdin !== 'number') proc.stdin.write(line + '\n');
            } catch {
              // ignore
            }
            break;
          }
          case 'control_response': {
            try {
              const response = msg.allow
                ? { behavior: 'allow', updatedInput: {} }
                : { behavior: 'deny', message: 'Rejected by user', interrupt: true };
              const line = JSON.stringify({
                type: 'control_response',
                response: {
                  request_id: msg.requestId,
                  subtype: 'success',
                  response,
                },
              });
              if (proc.stdin && typeof proc.stdin !== 'number') proc.stdin.write(line + '\n');
            } catch {
              // ignore
            }
            break;
          }
          case 'cancel': {
            try {
              // Send interrupt control_request (structuredIO/print.ts will abort current turn).
              const line = JSON.stringify({
                type: 'control_request',
                request_id: randomUUID(),
                request: { subtype: 'interrupt' },
              });
              if (proc.stdin && typeof proc.stdin !== 'number') proc.stdin.write(line + '\n');
            } catch {
              // ignore
            }
            break;
          }
          case 'kill': {
            try {
              proc.kill();
            } catch {
              // ignore
            }
            break;
          }
          case 'hello':
            break;
        }
      },
      close(ws) {
        const s = (ws as any).__session as Session | undefined;
        if (!s) return;
        const proc = s.proc;
        s.proc = null;
        sessions.delete(s.id);
        try {
          proc?.kill();
        } catch {
          // ignore
        }
      },
    },
    async fetch(req, server) {
      const url = new URL(req.url);

      if (url.pathname === '/ws') {
        const ok = server.upgrade(req);
        return ok ? undefined! : new Response('WebSocket upgrade failed', { status: 400 });
      }

      if (url.pathname === '/health') {
        return Response.json({ ok: true });
      }

      // Minimal vendor bundle (no frontend build step)
      if (url.pathname === '/vendor/marked.min.js') {
        const file = nodeModulesPath('marked', 'marked.min.js');
        if (!existsSync(file)) return new Response('Not found', { status: 404 });
        return new Response(createReadStream(file) as any, {
          headers: { 'content-type': 'text/javascript; charset=utf-8' },
        });
      }
      if (url.pathname === '/vendor/xss.min.js') {
        const file = nodeModulesPath('xss', 'dist', 'xss.min.js');
        if (!existsSync(file)) return new Response('Not found', { status: 404 });
        return new Response(createReadStream(file) as any, {
          headers: { 'content-type': 'text/javascript; charset=utf-8' },
        });
      }

      // Static UI
      const pathname = url.pathname === '/' ? '/index.html' : url.pathname;
      const file = uiPath(pathname.replace(/^\//, ''));
      if (!existsSync(file)) return new Response('Not found', { status: 404 });

      const ext = file.split('.').pop()?.toLowerCase();
      const contentType =
        ext === 'html'
          ? 'text/html; charset=utf-8'
          : ext === 'js'
            ? 'text/javascript; charset=utf-8'
            : ext === 'css'
              ? 'text/css; charset=utf-8'
              : 'application/octet-stream';

      return new Response(createReadStream(file) as any, {
        headers: { 'content-type': contentType },
      });
    },
  });

  // biome-ignore lint/suspicious/noConsole:: CLI-like startup message for dev
  console.log(`Web UI: http://${server.hostname}:${server.port}`);
}

