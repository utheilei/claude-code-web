(() => {
  const messagesEl = document.getElementById('messages');
  const debugLogEl = document.getElementById('debugLog');
  const form = document.getElementById('form');
  const input = document.getElementById('input');
  const btnSend = document.getElementById('btnSend');
  const conn = document.getElementById('conn');
  const btnCancel = document.getElementById('btnCancel');
  const btnKill = document.getElementById('btnKill');

  let ws = null;
  let connected = false;
  let sessionId = null;
  const marked = window.marked;
  const filterXSS = window.filterXSS;

  function setConnected(v) {
    connected = v;
    conn.textContent = v ? `已连接${sessionId ? `（${sessionId.slice(0, 8)}）` : ''}` : '未连接';
    btnSend.disabled = !v;
    btnCancel.disabled = !v;
    btnKill.disabled = !v;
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

  function connect() {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    ws = new WebSocket(`${proto}://${location.host}/ws`);
    setConnected(false);

    ws.addEventListener('open', () => {
      addBubble({ role: 'system', title: '连接', markdown: 'WebSocket 已连接。' });
      ws.send(JSON.stringify({ type: 'hello' }));
    });

    ws.addEventListener('message', (ev) => {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      switch (msg.type) {
        case 'ready':
          sessionId = msg.sessionId;
          setConnected(true);
          break;
        case 'status':
          addBubble({ role: 'system', title: '状态', markdown: msg.data });
          break;
        case 'event': {
          const event = msg.event;
          appendDebug(event);

          if (event?.type === 'user') {
            const content = event?.message?.content ?? '';
            if (content) addBubble({ role: 'user', title: '你', markdown: content });
            break;
          }

          if (event?.type === 'assistant') {
            const content = event?.message?.content ?? event?.message?.text ?? '';
            if (content) addBubble({ role: 'assistant', title: 'Claude', markdown: content });
            break;
          }

          if (event?.type === 'system') {
            const text = event?.subtype ? `(${event.subtype})` : '';
            addBubble({ role: 'system', title: `系统 ${text}`.trim(), markdown: '已收到系统事件。' });
            break;
          }

          if (event?.type === 'control_request' && event?.request_id && event?.request?.subtype === 'can_use_tool') {
            addPermissionCard({ requestId: event.request_id, request: event.request });
            break;
          }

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
      addBubble({ role: 'system', title: '连接', markdown: 'WebSocket 已断开。' });
      setConnected(false);
      ws = null;
    });

    ws.addEventListener('error', () => {
      addBubble({ role: 'system', title: '连接', markdown: 'WebSocket 错误。' });
    });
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

  connect();
})();

