# `src/context.ts` 详解

这个模块负责**构建对话的系统上下文**，在每次对话开始前注入到 Claude 模型的系统提示中。核心功能是收集 git 状态、CLAUDE.md 文件和当前日期，全部作为上下文提供给 AI。

## 常量与变量

| 名称 | 说明 |
|---|---|
| `MAX_STATUS_CHARS = 2000` | git status 输出最大字符数，超出则截断 |
| `systemPromptInjection` | 系统提示注入字符串（用于缓存破坏），初始为 `null` |

## 系统提示注入（缓存破坏机制）

- **`getSystemPromptInjection()`** — 返回当前注入值
- **`setSystemPromptInjection(value)`** — 设置注入值，同时**清除** `getUserContext` 和 `getSystemContext` 的 memoize 缓存，确保新值立即生效

这是一个 ant-only 的调试机制，用于强制打破系统提示缓存。

---

## `getGitStatus()` (第 36-111 行)

`memoize` 缓存的异步函数，返回格式化的 git 状态字符串：

1. 测试环境 (`NODE_ENV === 'test'`) 直接返回 `null` 避免循环
2. 检查是否为 git 仓库 (`getIsGit()`)
3. 并行执行 5 个 git 命令：
   - `getBranch()` — 当前分支
   - `getDefaultBranch()` — 主分支
   - `git status --short` — 简短状态
   - `git log --oneline -n 5` — 最近 5 条提交
   - `git config user.name` — git 用户名
4. 状态超过 2000 字符时截断并附加提示
5. 返回格式化字符串，类似：
   ```
   Current branch: main
   Status: M src/context.ts
   Recent commits: abc123 feat: fix leaked source
   ```

---

## `getSystemContext()` (第 116-150 行)

构建**系统级上下文**，memoize 缓存：

- **gitStatus**: 在 `CLAUDE_CODE_REMOTE` 环境变量为真，或 `shouldIncludeGitInstructions()` 返回 false 时跳过
- **cacheBreaker**: 当 `BREAK_CACHE_COMMAND` feature flag 开启且有注入值时，注入 `[CACHE_BREAKER: ${injection}]`

返回格式：
```json
{ "gitStatus": "...", "cacheBreaker": "[CACHE_BREAKER: ...]" }
```

---

## `getUserContext()` (第 155-189 行)

构建**用户级上下文**，memoize 缓存：

- **CLAUDE.md 加载逻辑**：
  - `CLAUDE_CODE_DISABLE_CLAUDE_MDS` 环境变量为真时禁用
  - `--bare` 模式下，如果没有额外指定目录 (`getAdditionalDirectoriesForClaudeMd().length === 0`) 也禁用
  - 否则通过 `getMemoryFiles()` → `filterInjectedMemoryFiles()` → `getClaudeMds()` 加载所有 CLAUDE.md 文件
- **缓存到全局状态**: `setCachedClaudeMdContent()` — 供 yoloClassifier 使用，避免循环依赖
- **当前日期**: `Today's date is ${getLocalISODate()}.`

返回格式：
```json
{ "claudeMd": "...", "currentDate": "Today's date is 2026-04-18." }
```

---

## 关键设计模式

1. **Memoize 缓存**: 所有三个主要函数都用 `memoize` 包裹，确保对话期间只计算一次
2. **异步 I/O**: `getGitStatus` 和 `getUserContext` 都是 async，包含文件系统/进程调用
3. **特性开关**: `feature('BREAK_CACHE_COMMAND')` 控制缓存破坏行为
4. **诊断日志**: 每个函数都有 `logForDiagnosticsNoPII` 记录性能指标
