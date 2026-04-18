(() => {
  const messagesEl = document.getElementById('messages');
  const debugLogEl = document.getElementById('debugLog');
  const form = document.getElementById('form');
  const input = document.getElementById('input');
  const btnSend = document.getElementById('btnSend');
  const conn = document.getElementById('conn');
  const btnCancel = document.getElementById('btnCancel');
  const btnKill = document.getElementById('btnKill');
  const sessionListEl = document.getElementById('sessionList');
  const btnNewSession = document.getElementById('btnNewSession');
  const sessionSidebarEl = document.getElementById('sessionSidebar');

  const LS_LAST_RESUME = 'claude-haha-web:lastResumeSessionId';
  /** 详设旧键名，读一次后迁移到 LS_LAST_RESUME */
  const LS_LAST_SESSION_LEGACY = 'claude-haha-web:lastSessionId';

  /** 每次发起新连接递增，避免旧 WebSocket 的 close 在切换时误解除侧栏锁定 */
  let connectionEpoch = 0;
  let sidebarBusyTimer = null;
  const SIDEBAR_BUSY_MS = 30000;

  let ws = null;
  let connected = false;
  /** WebSocket 桥接层 sessionId（server `ready`） */
  let bridgeSessionId = null;
  /** 下一次 hello 携带的 Claude 会话 UUID；null = 新建 */
  let resumeForNextHello = null;
  /** 侧栏高亮：当前选中的可恢复会话 id，null 表示新建 */
  let activeResumeId = null;
  /** 缓存 GET /api/sessions */
  let cachedSessions = [];

  const marked = window.marked;
  const filterXSS = window.filterXSS;

  function setConnected(v) {
    connected = v;
    conn.textContent = v
      ? `已连接${bridgeSessionId ? `（${bridgeSessionId.slice(0, 8)}）` : ''}`
      : '未连接';
    btnSend.disabled = !v;
    btnCancel.disabled = !v;
    btnKill.disabled = !v;
  }

  function beginNewConnection() {
    connectionEpoch += 1;
    return connectionEpoch;
  }

  function clearSidebarBusyTimer() {
    if (sidebarBusyTimer != null) {
      clearTimeout(sidebarBusyTimer);
      sidebarBusyTimer = null;
    }
  }

  function setSessionSidebarBusy(busy) {
    if (sessionSidebarEl) {
      sessionSidebarEl.classList.toggle('session-sidebar--busy', busy);
      sessionSidebarEl.setAttribute('aria-busy', busy ? 'true' : 'false');
    }
    if (btnNewSession) btnNewSession.disabled = busy;
  }

  function armSidebarBusyTimeout(epoch) {
    clearSidebarBusyTimer();
    sidebarBusyTimer = setTimeout(() => {
      sidebarBusyTimer = null;
      if (epoch === connectionEpoch) setSessionSidebarBusy(false);
    }, SIDEBAR_BUSY_MS);
  }

  function readLastResumeFromStorage() {
    let id = localStorage.getItem(LS_LAST_RESUME);
    if (!id) {
      id = localStorage.getItem(LS_LAST_SESSION_LEGACY);
      if (id) {
        localStorage.setItem(LS_LAST_RESUME, id);
        localStorage.removeItem(LS_LAST_SESSION_LEGACY);
      }
    }
    return id;
  }

  function appendDebug(event) {
    if (!debugLogEl) return;
    debugLogEl.textContent += `${JSON.stringify(event, null, 2)}\n\n`;
    debugLogEl.scrollTop = debugLogEl.scrollHeight;
  }

  function renderMarkdownToElement(el, markdown) {
    if (!marked || !filterXSS) {
      el.textContent = String(markdown);
      return;
    }
    const html = marked.parse(String(markdown), { mangle: false, headerIds: false, breaks: true, gfm: true });
    el.innerHTML = filterXSS(html);
  }

  function assistantContentToMarkdown(content) {
    if (content == null) return '';
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return String(content);
    const parts = [];
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'text' && block.text != null && block.text !== '') {
        parts.push(String(block.text));
      } else if (block.type === 'thinking') {
        const raw = block.thinking ?? block.text ?? '';
        if (raw) {
          const quoted = String(raw)
            .split('\n')
            .map((line) => `> ${line}`)
            .join('\n');
          parts.push(`> **Thinking**\n${quoted}`);
        }
      }
    }
    return parts.join('\n\n');
  }

  function userMessageContentToMarkdown(content) {
    if (content == null) return '';
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return String(content);
    const parts = [];
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'text' && block.text != null && block.text !== '') {
        parts.push(String(block.text));
      } else if (block.type === 'tool_result') {
        const err = block.is_error ? '（错误）' : '';
        const id = block.tool_use_id ? ` \`${block.tool_use_id}\`` : '';
        const body = block.content != null ? String(block.content) : '';
        parts.push(`**工具结果${err}**${id}\n\n\`\`\`text\n${body}\n\`\`\``);
      }
    }
    return parts.join('\n\n');
  }

  function userBubbleTitle(content) {
    if (typeof content === 'string') return '你';
    if (!Array.isArray(content)) return '你';
    const hasText = content.some((b) => b && b.type === 'text' && String(b.text || '').trim());
    const hasTool = content.some((b) => b && b.type === 'tool_result');
    if (hasTool && !hasText) return '工具结果';
    return '你';
  }

  function toolUseResultEventToMarkdown(toolUseResult) {
    if (!toolUseResult || typeof toolUseResult !== 'object') return '';
    const t = toolUseResult;
    const filePath =
      t.filePath != null && String(t.filePath).trim() !== ''
        ? String(t.filePath)
        : '';
    const code = t.content != null ? String(t.content) : '';
    if (!filePath && !code.trim()) return '';
    const parts = [];
    if (filePath) parts.push(`**文件** \`${filePath}\``);
    if (code.trim()) {
      const lang = filePath ? guessCodeLangFromPath(filePath) : 'text';
      parts.push(`\`\`\`${lang}\n${code}\n\`\`\``);
    }
    return parts.join('\n\n');
  }

  function guessCodeLangFromPath(filePath) {
    const m = String(filePath).toLowerCase().match(/\.([a-z0-9]+)$/i);
    if (!m) return 'text';
    const ext = m[1];
    const map = { cpp: 'cpp', cc: 'cpp', cxx: 'cpp', h: 'cpp', py: 'python', js: 'javascript', ts: 'typescript', json: 'json', md: 'markdown' };
    return map[ext] || 'text';
  }

  function addBubble({ role, title, markdown }) {
    const row = document.createElement('div');
    row.className = `row ${role}`;

    const bubble = document.createElement('div');
    bubble.className = 'bubble';

    if (title) {
      const meta = document.createElement('div');
      meta.className = 'meta-line';
      meta.textContent = title;
      bubble.appendChild(meta);
    }

    const content = document.createElement('div');
    content.className = 'content';
    renderMarkdownToElement(content, markdown);
    bubble.appendChild(content);

    row.appendChild(bubble);
    messagesEl.appendChild(row);
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }

  function addPermissionCard({ requestId, request }) {
    const row = document.createElement('div');
    row.className = 'row tool';

    const card = document.createElement('div');
    card.className = 'tool-card';

    const h = document.createElement('h4');
    h.textContent = '需要确认（工具调用）';
    card.appendChild(h);

    const pre = document.createElement('pre');
    pre.textContent = JSON.stringify(request, null, 2);
    card.appendChild(pre);

    const actions = document.createElement('div');
    actions.className = 'tool-actions';

    const allow = document.createElement('button');
    allow.className = 'btn primary';
    allow.type = 'button';
    allow.textContent = '允许';
    allow.addEventListener('click', () => {
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      ws.send(JSON.stringify({ type: 'control_response', requestId, allow: true }));
      allow.disabled = true;
      deny.disabled = true;
    });

    const deny = document.createElement('button');
    deny.className = 'btn danger';
    deny.type = 'button';
    deny.textContent = '拒绝';
    deny.addEventListener('click', () => {
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      ws.send(JSON.stringify({ type: 'control_response', requestId, allow: false }));
      allow.disabled = true;
      deny.disabled = true;
    });

    actions.appendChild(allow);
    actions.appendChild(deny);
    card.appendChild(actions);

    row.appendChild(card);
    messagesEl.appendChild(row);
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }

  function renderSessionList() {
    if (!sessionListEl) return;
    sessionListEl.innerHTML = '';
    if (cachedSessions.length === 0) {
      const p = document.createElement('div');
      p.className = 'session-item-time';
      p.style.padding = '8px';
      p.textContent = '暂无历史会话';
      sessionListEl.appendChild(p);
      return;
    }
    for (const s of cachedSessions) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `session-item${activeResumeId === s.id ? ' active' : ''}`;
      btn.dataset.id = s.id;
      const t = document.createElement('span');
      t.className = 'session-item-title';
      t.textContent = s.title || s.id.slice(0, 8);
      const time = document.createElement('span');
      time.className = 'session-item-time';
      try {
        time.textContent = new Date(s.updatedAt).toLocaleString();
      } catch {
        time.textContent = s.updatedAt || '';
      }
      btn.appendChild(t);
      btn.appendChild(time);
      btn.addEventListener('click', () => {
        if (activeResumeId === s.id && ws && ws.readyState === WebSocket.OPEN) return;
        void reconnectWithResume(s.id);
      });
      sessionListEl.appendChild(btn);
    }
  }

  async function fetchSessionList() {
    const r = await fetch('/api/sessions');
    if (!r.ok) {
      const err = await r.json().catch(() => ({}));
      throw new Error(err.error || r.statusText);
    }
    const j = await r.json();
    cachedSessions = Array.isArray(j.sessions) ? j.sessions : [];
  }

  function sendHello() {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const payload = { type: 'hello' };
    if (resumeForNextHello) payload.resume = resumeForNextHello;
    ws.send(JSON.stringify(payload));
  }

  /**
   * 与 WS `type: 'event'` 内层 payload 一致；历史 transcript 与实时共用。
   * @param {{ withDebug?: boolean }} [opts]
   */
  function handleStreamEvent(event, opts) {
    const withDebug = opts == null || opts.withDebug !== false;
    if (withDebug) appendDebug(event);

    if (event?.type === 'user') {
      let markdown = userMessageContentToMarkdown(event?.message?.content);
      if (!markdown.trim() && event?.tool_use_result) {
        markdown = toolUseResultEventToMarkdown(event.tool_use_result);
      }
      if (markdown.trim()) {
        addBubble({
          role: 'user',
          title: userBubbleTitle(event?.message?.content),
          markdown,
        });
      }
      return;
    }

    if (event?.type === 'assistant') {
      const markdown = assistantContentToMarkdown(event?.message?.content ?? event?.message?.text);
      if (markdown) addBubble({ role: 'assistant', title: 'Claude', markdown });
      return;
    }

    if (event?.type === 'system') {
      const text = event?.subtype ? `(${event.subtype})` : '';
      addBubble({ role: 'system', title: `系统 ${text}`.trim(), markdown: '已收到系统事件。' });
      return;
    }

    if (event?.type === 'control_request' && event?.request_id && event?.request?.subtype === 'can_use_tool') {
      addPermissionCard({ requestId: event.request_id, request: event.request });
    }
  }

  const TRANSCRIPT_FETCH_MS = 45000;

  /**
   * @param {string} sessionId
   * @param {number} epoch 与 beginNewConnection 一致；返回后若已切换会话则丢弃结果，避免竞态串台。
   */
  async function fetchTranscriptAndRender(sessionId, epoch) {
    const ctrl = new AbortController();
    const tid = setTimeout(() => ctrl.abort(), TRANSCRIPT_FETCH_MS);
    try {
      const r = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/transcript`, {
        signal: ctrl.signal,
      });
      const j = await r.json().catch(() => ({}));
      if (epoch !== connectionEpoch || resumeForNextHello !== sessionId) {
        return;
      }
      if (!r.ok) {
        addBubble({
          role: 'system',
          title: '历史记录',
          markdown: `加载失败：${j.error || r.statusText || String(r.status)}`,
        });
        return;
      }
      const events = Array.isArray(j.events) ? j.events : [];
      for (const event of events) {
        handleStreamEvent(event, { withDebug: false });
      }
      messagesEl.scrollTop = messagesEl.scrollHeight;
    } catch (e) {
      if (epoch !== connectionEpoch || resumeForNextHello !== sessionId) {
        return;
      }
      const aborted = e && typeof e === 'object' && e.name === 'AbortError';
      addBubble({
        role: 'system',
        title: '历史记录',
        markdown: aborted
          ? '历史加载超时，已跳过（可继续对话；若会话很大可稍后再切一次）。'
          : `加载异常：${e instanceof Error ? e.message : String(e)}`,
      });
    } finally {
      clearTimeout(tid);
    }
  }

  function connectWebSocket(epoch) {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    ws = new WebSocket(`${proto}://${location.host}/ws`);
    setConnected(false);

    ws.addEventListener('open', () => {
      if (epoch !== connectionEpoch) return;
      addBubble({ role: 'system', title: '连接', markdown: 'WebSocket 已连接。' });
      sendHello();
    });

    ws.addEventListener('message', (ev) => {
      if (epoch !== connectionEpoch) return;
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      switch (msg.type) {
        case 'ready':
          bridgeSessionId = msg.sessionId;
          setConnected(true);
          clearSidebarBusyTimer();
          setSessionSidebarBusy(false);
          break;
        case 'status':
          addBubble({ role: 'system', title: '状态', markdown: msg.data });
          break;
        case 'event': {
          handleStreamEvent(msg.event, { withDebug: true });
          break;
        }
        case 'stderr':
          addBubble({ role: 'system', title: 'stderr', markdown: `\`\`\`text\n${msg.data}\n\`\`\`` });
          break;
        case 'exit':
          addBubble({ role: 'system', title: '退出', markdown: `code=${msg.code}` });
          setConnected(false);
          break;
      }
    });

    ws.addEventListener('close', () => {
      if (epoch !== connectionEpoch) return;
      clearSidebarBusyTimer();
      setSessionSidebarBusy(false);
      addBubble({ role: 'system', title: '连接', markdown: 'WebSocket 已断开。' });
      setConnected(false);
      ws = null;
    });

    ws.addEventListener('error', () => {
      if (epoch !== connectionEpoch) return;
      clearSidebarBusyTimer();
      setSessionSidebarBusy(false);
      addBubble({ role: 'system', title: '连接', markdown: 'WebSocket 错误。' });
    });
  }

  async function reconnectWithResume(resumeId) {
    const epoch = beginNewConnection();
    setSessionSidebarBusy(true);
    armSidebarBusyTimeout(epoch);

    resumeForNextHello = resumeId || null;
    activeResumeId = resumeForNextHello;
    if (resumeForNextHello) localStorage.setItem(LS_LAST_RESUME, resumeForNextHello);
    else localStorage.removeItem(LS_LAST_RESUME);

    messagesEl.innerHTML = '';
    if (debugLogEl) debugLogEl.textContent = '';

    try {
      await fetchSessionList();
    } catch {
      /* 保留 cachedSessions */
    }
    renderSessionList();

    if (resumeForNextHello) {
      await fetchTranscriptAndRender(resumeForNextHello, epoch);
    }

    if (ws) {
      ws.close();
      ws = null;
    }
    connectWebSocket(epoch);
  }

  async function bootstrap() {
    try {
      await fetchSessionList();
    } catch (e) {
      addBubble({
        role: 'system',
        title: '会话列表',
        markdown: `加载失败：${e instanceof Error ? e.message : String(e)}`,
      });
      cachedSessions = [];
    }

    let fromLs = readLastResumeFromStorage();
    if (fromLs && !cachedSessions.some((s) => s.id === fromLs)) fromLs = null;

    activeResumeId = fromLs || null;
    resumeForNextHello = activeResumeId;

    renderSessionList();

    const epoch = beginNewConnection();
    setSessionSidebarBusy(true);
    armSidebarBusyTimeout(epoch);

    if (fromLs) {
      await fetchTranscriptAndRender(fromLs, epoch);
    }

    connectWebSocket(epoch);
  }

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const text = input.value;
    if (!text.trim()) return;
    addBubble({ role: 'user', title: '你', markdown: text });
    ws.send(JSON.stringify({ type: 'user', content: text }));
    input.value = '';
    input.focus();
  });

  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      form.requestSubmit();
    }
  });

  btnCancel.addEventListener('click', () => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify({ type: 'cancel' }));
  });

  btnKill.addEventListener('click', () => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify({ type: 'kill' }));
  });

  if (btnNewSession) {
    btnNewSession.addEventListener('click', () => {
      void reconnectWithResume(null);
    });
  }

  void bootstrap();
})();
