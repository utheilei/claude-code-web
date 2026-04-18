# Web 端会话列表与恢复 — 详细设计

**版本：** 1.0  
**状态：** 草案（实现前评审）  
**关联代码：** `src/web/server.ts`、`src/web/protocol.ts`、`src/web/ui/*`、`CLI：main.tsx`（`--resume` / `--continue`）

---

## 1. 背景与目标

### 1.1 现状

- Web UI 通过 **WebSocket** 与 **单个子进程**（`bin/claude-haha` + stream-json）桥接；**每次新连接**启动新进程，**断开即 kill**。
- 子进程 **未** 传入 `--resume` / `--continue`，等价于**每次都是新会话**。
- 会话持久化由 CLI 写入磁盘（`<sessionId>.jsonl` 等），与现有 `utils/sessionStorage.ts`、`commands/resume` 逻辑一致。

### 1.2 目标

| 编号 | 需求 | 优先级 |
|------|------|--------|
| R1 | 左侧展示**会话列表**（标题、时间、可选摘要） | P0 |
| R2 | 点击列表项**切换会话**（关闭当前子进程，按选中会话恢复后重启） | P0 |
| R3 | **刷新页面**后仍能加载历史列表，并**恢复上次选中的会话** | P0 |
| R4 | 支持**新建会话**（无 resume，或显式新 session） | P1 |
| R5 | （可选）打开会话时**首屏展示历史消息** | P2，依赖 transcript 读取 |

---

## 2. 约束与原则

1. **单会话单进程**：同一时刻，一个浏览器标签页对应**一个** stream-json 子进程；切换会话必须先 **kill** 再 **spawn**。
2. **cwd 一致**：子进程 `cwd` 为**工程根**（与当前 `server.ts` 行为一致），保证 `--continue`「当前目录最近会话」与 jsonl 路径正确。
3. **会话 ID**：与 CLI 使用的 **UUID** 一致，不自造第二套 ID。
4. **鉴权**：若服务监听非本机，列表接口需后续加鉴权（首版可仅 `127.0.0.1`）。

---

## 3. 会话数据来源（与主程序对齐）

### 3.1 存储形态（摘自代码语义）

- 转录文件：`<sessionId>.jsonl`，位于某 **project 目录**（`getSessionProjectDir()` / `originalCwd` 推导）。
- 列表/恢复已有实现：`loadMessageLogs()`、`loadSameRepoMessageLogs()`（`utils/sessionStorage.ts`），`/resume` 使用 `filterResumableSessions` 等（`commands/resume/resume.tsx`）。

### 3.2 列表范围（需产品确认，推荐默认）

| 方案 | 描述 | 适用 |
|------|------|------|
| A | 仅**当前工程**（`process.cwd()` 下可解析的会话） | 默认推荐，与 `--continue` 一致 |
| B | 多工程 / 全局列表 | 需扩大扫描范围与 UI，二期 |

详设按 **方案 A** 描述；若选 B，仅扩展 `loadMessageLogs` 的调用方式与返回字段。

---

## 4. CLI 参数核对（spawn 扩展）

主程序已支持（`main.tsx`）：

| 参数 | 用途 |
|------|------|
| `-c` / `--continue` | 继续**当前目录**下**最近**一次对话 |
| `-r` / `--resume <uuid>` | 按 **session ID** 恢复指定会话 |

Web 子进程在现有参数基础上增加其一：

- **恢复指定会话**：`--resume <sessionId>`（UUID 字符串）。
- **新建会话**：不传 `--resume` / `--continue`（保持现状）。
- **可选**：「等价于继续最近」→ 仅传 `--continue`（无需列表中选 id）。

**注意**：`--input-format=stream-json` / `--output-format=stream-json` 等与现有 `server.ts` 保持一致；若主程序某分支强制要求 `-p/--print`，需与 `print.ts` 校验逻辑对齐（实现时以实际运行报错为准补参）。

---

## 5. 总体架构

```
┌─────────────┐     GET /api/sessions      ┌──────────────┐
│   Browser   │ ─────────────────────────► │ Bun server   │
│             │     WS + sessionId         │ (server.ts)  │
│  sidebar +  │ ◄────────────────────────► │              │
│  chat       │     stream-json proc       │ spawn/kill   │
└─────────────┘                            └──────┬───────┘
                                                  │
                                                  ▼
                                         claude-haha (cwd=repo)
                                         [--resume id | 无]
```

---

## 6. API 设计

### 6.1 `GET /api/sessions`

**用途**：侧栏加载、刷新后拉列表。

**响应示例：**

```json
{
  "sessions": [
    {
      "id": "uuid",
      "title": "第一条用户消息或自定义标题",
      "updatedAt": "2026-04-18T12:00:00.000Z",
      "path": "可选：jsonl 所在目录或文件名，用于调试"
    }
  ]
}
```

**实现要点：**

- 在 **同一 Bun 进程**内调用现有 `loadMessageLogs()` 或与 resume 一致的过滤逻辑，**禁止**再 spawn 完整 CLI 仅为了列表（除非封装了轻量子命令）。
- 异常时返回 `500` + JSON `error` 字段。

### 6.2 WebSocket（沿用 `/ws`，扩展握手与行为）

**连接**：`ws://host/ws`（可保留查询参数 `?sessionId=<uuid>`，可选）。

**服务端 `open` 时：**

1. 解析 `sessionId`（查询串或见下条「首条消息」二选一）。
2. 组装 spawn 参数：
   - 有 `sessionId` → 追加 `--resume`, `sessionId`。
   - 无 → 新会话（与现网一致）。
3. 建立 stdout/stderr 泵，逻辑同现状。

**客户端首条消息（若不用 URL 传 session）：**

```json
{ "type": "hello", "sessionId": "<uuid | null>" }
```

与现有 `protocol` 中 `hello` 对齐并扩展字段；`sessionId === null` 表示新建。

**切换会话：**

1. 前端 **关闭当前 WebSocket**。
2. 使用 **新 `sessionId`** 重新连接（或发新 `hello` 前约定先 close 再 open；**推荐 close + 新连接**，与「每连接一进程」模型一致）。

**并发**：同一 `sessionId` 不应存在两个活跃子进程；服务端在 spawn 新进程前必须已释放旧连接（close 回调 kill）。

---

## 7. 前端设计

### 7.1 布局

- 左侧固定宽度侧栏（如 260px）：会话列表 + 「新建会话」按钮。
- 右侧保留现有聊天区与 composer。

### 7.2 状态

| 状态 | 存储位置 | 说明 |
|------|----------|------|
| `currentSessionId` | `memory` + `localStorage` key：`claude-haha-web:lastSessionId` | 刷新后恢复 |
| 列表缓存 | 每次进入/聚焦时 `GET /api/sessions` | 可短期 memory 防抖 |

### 7.3 交互流程

1. **首屏**：`fetch('/api/sessions')` → 渲染列表；读 `localStorage` → 高亮当前 id；`WebSocket` 连接时带上该 id（无则新建）。
2. **点击其他会话**：保存 `lastSessionId` → `ws.close()` → 新建 `WebSocket`（带新 sessionId）。
3. **新建会话**：清除或忽略 `lastSessionId`（或写入空）→ 连接不带 resume。
4. **刷新**：重复首屏；若 `lastSessionId` 不在列表中（已删文件）→ 回退为新建或第一条。

### 7.4 消息区

- 切换会话时**清空**消息 DOM（避免串会话）。
- **P2**：可选在连接后请求 `GET /api/sessions/:id/transcript` 或使用只读 jsonl 解析接口渲染历史（需额外后端，本详设不强制）。

---

## 8. 后端模块划分（建议）

| 模块 | 职责 |
|------|------|
| `src/web/sessionList.ts`（新） | 封装 `loadMessageLogs` + 映射为 API DTO |
| `src/web/server.ts` | 注册 `GET /api/sessions`；`spawn` 增加 `resumeSessionId?: string` |
| `src/web/protocol.ts` | 扩展 `hello` / 客户端消息类型 |

---

## 9. 错误与边界

| 场景 | 行为 |
|------|------|
| `--resume` 的 id 不存在 | CLI  stderr 报错；WS 转发 `stderr` / `exit`，前端提示「会话不存在」并建议新建 |
| 列表为空 | 侧栏空状态 + 新建 |
| 快速连续点击切换 | 禁用按钮直至 `ws.onopen` 或超时，避免多进程 |
| `cwd` 非仓库根 | 与今日一致：由用户从工程根启动 Web |

---

## 10. 安全

- 默认监听 `127.0.0.1`（已有 `web.ts` 环境变量）；若改为 `0.0.0.0`，`/api/sessions` 暴露磁盘会话元数据，**必须**加 token 或反向代理鉴权。

---

## 11. 测试建议

1. **单元**：`sessionList` DTO 映射（有 mock jsonl 路径时）。
2. **集成**：启动 server，curl `/api/sessions`；浏览器手动切换、刷新。
3. **回归**：无 `sessionId` 时行为与改前一致（新会话）。

---

## 12. 实施阶段（里程碑）

| 阶段 | 内容 |
|------|------|
| M1 | `GET /api/sessions` + 侧栏只读展示 |
| M2 | WS 携带 `sessionId` + spawn `--resume` + 切换 |
| M3 | `localStorage` 恢复 + 刷新联调 |
| M4 | （可选）历史消息首屏 |

---

## 13. 文档修订记录

| 日期 | 修订 |
|------|------|
| 2026-04-18 | 初稿 |
