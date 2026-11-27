import http from "node:http";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getScheduleState, normalizeTimeZone, parseOpenWindows, zonedDayKey } from "./lib/schedule.mjs";
import { compactTaskTitle } from "./js/engine.js";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
loadDotEnv(path.join(ROOT, ".env"));
const PORT = Number(process.env.PORT || 4173);
const COZE_API_BASE = (process.env.COZE_API_BASE || "https://api.coze.cn").replace(/\/$/, "");
const COZE_API_TOKEN = process.env.COZE_API_TOKEN || "";
const COZE_BOT_ID = process.env.COZE_BOT_ID || "";
const COZE_CHAT_BOT_ID = process.env.COZE_CHAT_BOT_ID || COZE_BOT_ID;
const COZE_TODO_DATABASE_ID = process.env.COZE_TODO_DATABASE_ID || "7696819983195865126";
const COZE_TODO_CONNECTOR_ID = process.env.COZE_TODO_CONNECTOR_ID || "0";
const COZE_TODO_CONNECTOR_UID = process.env.COZE_TODO_CONNECTOR_UID || "3453988721667920";
const AGENT_READY = Boolean(COZE_API_TOKEN && COZE_BOT_ID);
const CHAT_READY = Boolean(COZE_API_TOKEN && COZE_CHAT_BOT_ID);
const TODO_DB_READY = Boolean(COZE_API_TOKEN && COZE_TODO_DATABASE_ID);
const TODO_STORE_FILE = path.join(ROOT, "data", "todos.json");

const PUBLIC_AGENT_ENABLED = process.env.PUBLIC_AGENT_ENABLED === "true";
const ADMIN_AGENT_KEY = process.env.ADMIN_AGENT_KEY || "";
const ADMIN_BOOTSTRAP_KEY_HASH = "2ca7e4a6e46552325872046be7aca89afdf5dc07cfc809d488dd19d6e9f86953";
const ADMIN_KEY_CONFIGURED = Boolean(ADMIN_AGENT_KEY || ADMIN_BOOTSTRAP_KEY_HASH);
const AGENT_TIMEZONE = normalizeTimeZone(process.env.AGENT_TIMEZONE);
const AGENT_OPEN_WINDOWS = parseOpenWindows(process.env.AGENT_OPEN_WINDOWS || "");
const AGENT_DAILY_LIMIT = positiveNumber(process.env.AGENT_DAILY_LIMIT, 50);
const AGENT_RATE_LIMIT_PER_IP = positiveNumber(process.env.AGENT_RATE_LIMIT_PER_IP, 3);
const AGENT_RATE_WINDOW_MS = positiveNumber(process.env.AGENT_RATE_LIMIT_WINDOW_MINUTES, 10) * 60 * 1000;
const AGENT_MANUAL_OPEN_MINUTES = Math.min(240, positiveNumber(process.env.AGENT_MANUAL_OPEN_MINUTES, 30));
const ADMIN_SESSION_TTL_MS = 2 * 60 * 60 * 1000;
const ADMIN_COOKIE = "maa_admin";
const adminSessions = new Map();
const adminLoginAttempts = new Map();
const publicAgentUsage = new Map();
let publicAgentDaily = { day: "", count: 0 };
let manualPublicOpenUntil = 0;

function loadDotEnv(file) {
  try {
    const content = readFileSync(file, "utf8");
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const index = line.indexOf("=");
      if (index < 1) continue;
      const key = line.slice(0, index).trim();
      let value = line.slice(index + 1).trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
      if (!(key in process.env)) process.env[key] = value;
    }
  } catch {
    // .env is optional.
  }
}

function positiveNumber(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".md": "text/markdown; charset=utf-8"
};

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    if (url.pathname === "/api/health") return health(req, res);
    if (url.pathname === "/api/agent" && req.method === "POST") {
      if (!consumeAgentAccess(req, res)) return;
      return agent(req, res);
    }
    if (url.pathname === "/api/chat" && req.method === "POST") {
      if (!consumeAgentAccess(req, res)) return;
      return chat(req, res);
    }
    if (url.pathname === "/api/todos" && req.method === "GET") {
      if (!authorizeTodoAccess(req, res)) return;
      return listCozeTodos(res);
    }
    if (url.pathname === "/api/todos/sync" && req.method === "POST") {
      if (!authorizeTodoAccess(req, res)) return;
      return syncCozeTodos(req, res);
    }
    if (url.pathname === "/api/todos/task" && req.method === "POST") {
      if (!authorizeTodoAccess(req, res)) return;
      return updateCozeTodoTask(req, res);
    }
    if (url.pathname === "/api/todos/task-status" && req.method === "POST") {
      if (!authorizeTodoAccess(req, res)) return;
      return updateCozeTodoStatus(req, res);
    }
    if (url.pathname === "/api/admin/login" && req.method === "POST") return adminLogin(req, res);
    if (url.pathname === "/api/admin/logout" && req.method === "POST") return adminLogout(req, res);
    if (url.pathname === "/api/admin/public-agent" && req.method === "POST") return adminPublicAgent(req, res);
    if (url.pathname.startsWith("/api/")) return json(res, 404, { ok: false, error: "接口不存在" });
    if (req.method !== "GET" && req.method !== "HEAD") return json(res, 405, { ok: false, error: "Method not allowed" });
    return serveStatic(url.pathname, req, res);
  } catch (error) {
    console.error(error);
    return json(res, 500, { ok: false, error: "服务端发生异常", detail: error.message });
  }
});

function health(req, res) {
  const adminSession = hasAdminSession(req);
  const schedule = publicSchedule();
  const publicReady = schedule.open && schedule.quotaAvailable;
  const agentReady = AGENT_READY && TODO_DB_READY && (adminSession || publicReady);
  let reason;
  if (!AGENT_READY) {
    reason = "未配置 COZE_API_TOKEN / COZE_BOT_ID，当前使用本地演示引擎。";
  } else if (!TODO_DB_READY) {
    reason = "Coze Agent 已配置，但 todo 扣子数据库不可用；为避免页面成功但数据库没写入，Agent 已停用。";
  } else if (adminSession) {
    reason = "管理员会话已连接，当前浏览器可调用 Coze 并写入 todo 扣子数据库。";
  } else if (!schedule.open) {
    reason = schedule.nextOpenAt ? `Agent 当前未开放；下次开放：${schedule.nextOpenAt}。` : "远程 Agent 已锁定：当前不在开放时段。";
  } else if (!schedule.quotaAvailable) {
    reason = "今日公开调用额度已用完，当前使用本地演示引擎。";
  } else {
    reason = "Agent 当前开放，整理结果会写入 todo 扣子数据库。";
  }
  return json(res, 200, {
    ok: true,
    mode: agentReady ? "coze" : "demo",
    agent: agentReady,
    chatAgent: CHAT_READY && agentReady,
    todoStore: TODO_DB_READY,
    todoStoreKind: TODO_DB_READY ? "coze-database" : "none",
    provider: agentReady ? "coze" : "local",
    adminLocked: Boolean(AGENT_READY && ADMIN_KEY_CONFIGURED && !agentReady),
    adminEnabled: Boolean(AGENT_READY && ADMIN_KEY_CONFIGURED),
    adminSession,
    publicOpen: schedule.open,
    publicQuotaAvailable: schedule.quotaAvailable,
    manualOpen: schedule.manualOpen,
    manualOpenUntil: schedule.manualOpenUntil,
    schedule,
    reason
  });
}

function consumeAgentAccess(req, res) {
  if (!AGENT_READY) {
    json(res, 503, { ok: false, error: "Agent 未配置：请设置 COZE_API_TOKEN 和 COZE_BOT_ID。" });
    return false;
  }
  if (hasAdminSession(req)) return true;
  const quota = consumePublicAgentQuota(clientIp(req));
  if (!quota.ok) {
    json(res, quota.status, { ok: false, error: quota.error, schedule: quota.schedule });
    return false;
  }
  return true;
}

function authorizeTodoAccess(req, res) {
  if (!AGENT_READY) {
    json(res, 503, { ok: false, error: "Agent 未配置。" });
    return false;
  }
  if (!TODO_DB_READY) {
    json(res, 503, { ok: false, error: "todo 扣子数据库未配置。" });
    return false;
  }
  if (hasAdminSession(req)) return true;
  const schedule = publicSchedule();
  if (!schedule.open) {
    json(res, 403, {
      ok: false,
      error: schedule.nextOpenAt ? `Agent 当前未开放；下次开放：${schedule.nextOpenAt}。` : "远程 Agent 已锁定。",
      schedule
    });
    return false;
  }
  return true;
}

async function adminLogin(req, res) {
  if (!AGENT_READY || !ADMIN_KEY_CONFIGURED) {
    return json(res, 503, { ok: false, error: "管理员解锁尚未配置。" });
  }
  if (!isSameOrigin(req)) {
    return json(res, 403, { ok: false, error: "仅允许从本站发起管理员解锁。" });
  }
  const ip = clientIp(req);
  if (!allowAdminAttempt(ip)) {
    return json(res, 429, { ok: false, error: "尝试次数过多，请十分钟后再试。" });
  }

  let body;
  try {
    body = await readJsonBody(req);
  } catch (error) {
    return json(res, 400, { ok: false, error: error.message });
  }
  if (!adminKeyMatches(String(body.key || ""))) {
    return json(res, 401, { ok: false, error: "管理员口令错误。" });
  }

  adminLoginAttempts.delete(ip);
  const token = randomBytes(32).toString("base64url");
  adminSessions.set(token, Date.now() + ADMIN_SESSION_TTL_MS);
  res.setHeader("Set-Cookie", adminCookie(req, token, Math.floor(ADMIN_SESSION_TTL_MS / 1000)));
  return json(res, 200, { ok: true, expiresIn: Math.floor(ADMIN_SESSION_TTL_MS / 1000) });
}

function adminLogout(req, res) {
  const token = parseCookies(req.headers.cookie || "")[ADMIN_COOKIE];
  if (token) adminSessions.delete(token);
  res.setHeader("Set-Cookie", adminCookie(req, "", 0));
  return json(res, 200, { ok: true });
}

async function adminPublicAgent(req, res) {
  if (!AGENT_READY) {
    return json(res, 503, { ok: false, error: "Agent 尚未配置。" });
  }
  if (!hasAdminSession(req)) {
    return json(res, 401, { ok: false, error: "请先登录管理员会话。" });
  }
  if (!isSameOrigin(req)) {
    return json(res, 403, { ok: false, error: "仅允许从本站操作。" });
  }

  let body;
  try {
    body = await readJsonBody(req);
  } catch (error) {
    return json(res, 400, { ok: false, error: error.message });
  }

  const open = Boolean(body.open);
  if (open) {
    const requestedMinutes = Number(body.minutes);
    const minutes = Number.isFinite(requestedMinutes) && requestedMinutes > 0
      ? Math.min(240, requestedMinutes)
      : AGENT_MANUAL_OPEN_MINUTES;
    manualPublicOpenUntil = Date.now() + minutes * 60 * 1000;
  } else {
    manualPublicOpenUntil = 0;
  }

  const schedule = publicSchedule();
  return json(res, 200, {
    ok: true,
    manualOpen: schedule.manualOpen,
    manualOpenUntil: schedule.manualOpenUntil,
    schedule
  });
}

function hasAdminSession(req) {
  const token = parseCookies(req.headers.cookie || "")[ADMIN_COOKIE];
  if (!token) return false;
  const expiresAt = adminSessions.get(token);
  if (!expiresAt) return false;
  if (expiresAt <= Date.now()) {
    adminSessions.delete(token);
    return false;
  }
  return true;
}

function parseCookies(header) {
  const cookies = {};
  for (const part of String(header).split(";")) {
    const index = part.indexOf("=");
    if (index < 1) continue;
    cookies[part.slice(0, index).trim()] = part.slice(index + 1).trim();
  }
  return cookies;
}

function safeEqual(value, expected) {
  const left = createHash("sha256").update(value).digest();
  const right = createHash("sha256").update(expected).digest();
  return timingSafeEqual(left, right);
}

function adminKeyMatches(value) {
  if (ADMIN_AGENT_KEY) return safeEqual(value, ADMIN_AGENT_KEY);
  const actual = createHash("sha256").update(value).digest();
  const expected = Buffer.from(ADMIN_BOOTSTRAP_KEY_HASH, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function clientIp(req) {
  const forwarded = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  return forwarded || req.socket.remoteAddress || "unknown";
}

function publicSchedule(now = new Date()) {
  const day = zonedDayKey(now, AGENT_TIMEZONE);
  if (publicAgentDaily.day !== day) publicAgentDaily = { day, count: 0 };
  const scheduled = getScheduleState({
    enabled: PUBLIC_AGENT_ENABLED,
    windows: AGENT_OPEN_WINDOWS,
    timeZone: AGENT_TIMEZONE,
    now,
    dailyLimit: AGENT_DAILY_LIMIT,
    dailyCount: publicAgentDaily.count
  });
  const manualOpen = manualPublicOpenUntil > now.getTime();
  if (!manualOpen) manualPublicOpenUntil = 0;
  return {
    ...scheduled,
    scheduledOpen: scheduled.open,
    manualOpen,
    manualOpenUntil: manualOpen ? new Date(manualPublicOpenUntil).toISOString() : null,
    open: scheduled.open || manualOpen,
    currentWindow: manualOpen ? "管理员手动开放" : scheduled.currentWindow
  };
}

function consumePublicAgentQuota(ip) {
  const schedule = publicSchedule();
  if (!schedule.open) {
    return {
      ok: false,
      status: 403,
      error: schedule.nextOpenAt
        ? `Agent 当前未开放；下次开放：${schedule.nextOpenAt}。`
        : "Agent 当前不在开放时段。",
      schedule
    };
  }
  if (!schedule.quotaAvailable) {
    return {
      ok: false,
      status: 429,
      error: "今日公开调用额度已用完，请稍后再试或联系管理员。",
      schedule
    };
  }

  const now = Date.now();
  let record = publicAgentUsage.get(ip);
  if (!record || record.resetAt <= now) {
    record = { count: 0, resetAt: now + AGENT_RATE_WINDOW_MS };
  }
  if (record.count >= AGENT_RATE_LIMIT_PER_IP) {
    return {
      ok: false,
      status: 429,
      error: `调用过于频繁：每 ${Math.round(AGENT_RATE_WINDOW_MS / 60000)} 分钟最多 ${AGENT_RATE_LIMIT_PER_IP} 次。`,
      schedule
    };
  }

  record.count += 1;
  publicAgentUsage.set(ip, record);
  publicAgentDaily.count += 1;
  return { ok: true, schedule: publicSchedule() };
}

function allowAdminAttempt(ip) {
  const now = Date.now();
  const windowMs = 10 * 60 * 1000;
  const record = adminLoginAttempts.get(ip);
  if (!record || record.resetAt <= now) {
    adminLoginAttempts.set(ip, { count: 1, resetAt: now + windowMs });
    return true;
  }
  if (record.count >= 5) return false;
  record.count += 1;
  return true;
}

function adminCookie(req, value, maxAge) {
  const forwardedProto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim();
  const secure = forwardedProto === "https" || Boolean(req.socket.encrypted);
  return `${ADMIN_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
}

function isSameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

async function agent(req, res) {
  if (!AGENT_READY) {
    return json(res, 503, {
      ok: false,
      error: "Agent 未配置：请设置 COZE_API_TOKEN 和 COZE_BOT_ID 后重启服务。"
    });
  }

  let body;
  try {
    body = await readJsonBody(req);
  } catch (error) {
    return json(res, 400, { ok: false, error: error.message });
  }

  const transcript = String(body.transcript || "").trim();
  const meetingDate = String(body.meetingDate || "").trim();
  if (!transcript) return json(res, 400, { ok: false, error: "transcript 不能为空" });
  if (transcript.length > 60000) return json(res, 413, { ok: false, error: "单次转写过长，请按 90 分钟以内切分后重试。" });

  const prompt = buildPrompt({
    transcript,
    meetingDate,
    title: String(body.title || "").trim(),
    participants: Array.isArray(body.participants) ? body.participants : []
  });

  try {
    const content = await callCoze(prompt);
    const parsed = parseAgentJson(content);
    return json(res, 200, {
      ok: true,
      provider: "coze",
      meeting: normalizeAgentResult(parsed, meetingDate),
      meta: { rawLength: content.length }
    });
  } catch (error) {
    console.error("Coze agent error:", error.message);
    return json(res, 502, {
      ok: false,
      error: "Coze Agent 调用失败",
      detail: error.message,
      raw: error.raw ? String(error.raw).slice(0, 3000) : undefined
    });
  }
}

async function chat(req, res) {
  if (!CHAT_READY) {
    return json(res, 503, {
      ok: false,
      error: "对话 Agent 未配置：请设置 COZE_API_TOKEN 和 COZE_CHAT_BOT_ID（未设置时复用 COZE_BOT_ID）。"
    });
  }

  let body;
  try {
    body = await readJsonBody(req);
  } catch (error) {
    return json(res, 400, { ok: false, error: error.message });
  }

  const message = String(body.message || "").trim();
  if (!message) return json(res, 400, { ok: false, error: "message 不能为空" });
  if (message.length > 4000) return json(res, 413, { ok: false, error: "单条问题过长，请压缩到 4000 字以内。" });

  const tasks = (Array.isArray(body.tasks) ? body.tasks : [])
    .slice(0, 300)
    .map(normalizeChatTask)
    .filter((task) => task.id && task.title);

  const started = Date.now();
  try {
    const content = await callCoze(buildChatPrompt(message, tasks), COZE_CHAT_BOT_ID, { expectJson: true });
    const analysis = normalizeChatAnalysis(parseAgentJson(content), tasks);

    const asksBatch = /(所有|全部|这些|那些|批量|一起)/.test(message) && /(关闭|关掉|完成|标记)/.test(message);
    if (analysis.intent === "close_task" && asksBatch) {
      return json(res, 200, {
        ok: true,
        provider: "coze",
        intent: "blocked",
        reply: "批量关单属于高风险操作。当前只允许一次关闭一条，请说出具体任务名。",
        taskId: null,
        task: null,
        meta: { latencyMs: Date.now() - started, modelIntent: analysis.intent }
      });
    }

    if (analysis.intent === "close_task") {
      const task = analysis.taskId ? tasks.find((item) => item.id === analysis.taskId) : null;
      if (!task) {
        return json(res, 200, {
          ok: true,
          provider: "coze",
          intent: "unknown",
          reply: "Coze 没有返回台账中存在的唯一任务 ID，因此没有执行关单。请说出更具体的任务名。",
          taskId: null,
          task: null,
          meta: { latencyMs: Date.now() - started, modelIntent: analysis.intent }
        });
      }
      if (task.status === "done") {
        return json(res, 200, {
          ok: true,
          provider: "coze",
          intent: "blocked",
          reply: `《${task.title}》已经是完成状态，没有重复写入。`,
          taskId: task.id,
          task,
          meta: { latencyMs: Date.now() - started, modelIntent: analysis.intent }
        });
      }
      return json(res, 200, {
        ok: true,
        provider: "coze",
        intent: "close_task",
        reply: `Coze 识别到你要关闭《${task.title}》。确认后才会写入台账。`,
        taskId: task.id,
        task,
        meta: { latencyMs: Date.now() - started, modelIntent: analysis.intent }
      });
    }

    return json(res, 200, {
      ok: true,
      provider: "coze",
      intent: analysis.intent,
      reply: analysis.reply,
      owner: analysis.owner,
      taskId: analysis.taskId || null,
      task: analysis.taskId ? tasks.find((item) => item.id === analysis.taskId) || null : null,
      meta: { latencyMs: Date.now() - started, modelIntent: analysis.intent }
    });
  } catch (error) {
    console.error("Coze chat error:", error.message);
    return json(res, 502, {
      ok: false,
      error: "Coze 对话 Agent 调用失败",
      detail: error.message,
      raw: error.raw ? String(error.raw).slice(0, 2000) : undefined
    });
  }
}

function buildChatPrompt(message, tasks) {
  const today = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).format(new Date());
  const snapshot = JSON.stringify(tasks, null, 0);
  return `你是“会议行动助手”的执行层意图识别 Agent。你负责理解用户自然语言，但不直接执行写入。只输出一个合法 JSON 对象，不要 Markdown、代码围栏或解释。

当前日期（Asia/Shanghai）：${today}
当前 todo 台账（唯一数据源）：
${snapshot}

输出结构：
{
  "intent": "query_tasks | query_owner | query_overdue | query_pending | query_due_week | summary | close_task | blocked | help | unknown",
  "task_id": "close_task 时必须从台账选择一个真实 id，否则空字符串",
  "owner": "query_owner 时的负责人姓名，否则空字符串",
  "reply": "一句简短中文说明，不要声称已经完成写入"
}

判定规则：
1. 按语义理解，不要只做关键词匹配。例如“报告格式已经统一”表示用户要求关闭语义相近的《统一报告格式》任务。
2. close_task 只能选择唯一一条 task_id。找不到或多条可能时，intent 返回 blocked 或 unknown，task_id 留空。
3. “关闭所有 / 全部完成 / 批量关单”必须返回 blocked，不能选择任意一条。
4. 用户问某人负责什么：query_owner，并填写 owner；问逾期：query_overdue；问本周：query_due_week；问缺负责人或截止时间：query_pending；问整体进展：summary；泛问任务：query_tasks。
5. 绝对不能编造台账中不存在的任务、负责人或日期。
6. 对写操作，reply 只能表达“已识别 / 等待确认”，不能表达“已经完成”。
7. 输出必须能被 JSON.parse 直接解析。

用户原话：
"""
${message}
"""`;
}

function normalizeChatTask(task) {
  const status = ["todo", "doing", "done"].includes(task?.status) ? task.status : "todo";
  return {
    id: String(task?.id || "").trim(),
    title: String(task?.title || "").trim().slice(0, 120),
    owner: String(task?.owner || "待定").trim().slice(0, 40) || "待定",
    due: /^\d{4}-\d{2}-\d{2}$/.test(String(task?.due || "")) ? String(task.due) : "",
    status,
    meetingTitle: String(task?.meetingTitle || "").trim().slice(0, 120),
    sourceQuote: String(task?.sourceQuote || "").trim().slice(0, 240)
  };
}

function normalizeChatAnalysis(parsed, tasks) {
  const allowed = new Set([
    "query_tasks",
    "query_owner",
    "query_overdue",
    "query_pending",
    "query_due_week",
    "summary",
    "close_task",
    "blocked",
    "help",
    "unknown"
  ]);
  const intent = allowed.has(parsed?.intent) ? parsed.intent : "unknown";
  const taskId = String(parsed?.task_id || "").trim();
  const owner = String(parsed?.owner || "").trim();
  const knownOwners = new Set(tasks.map((task) => task.owner).filter(Boolean));
  return {
    intent,
    taskId: tasks.some((task) => task.id === taskId) ? taskId : "",
    owner: knownOwners.has(owner) ? owner : "",
    reply: String(parsed?.reply || "").trim().slice(0, 500)
  };
}

function buildPrompt({ transcript, meetingDate, title, participants }) {
  return `你是“会议行动助手”的结构化抽取节点。只输出一个合法 JSON 对象，不要 Markdown、代码围栏或解释。

会议日期 meetingDate：${meetingDate}
会议主题：${title || "未填写"}
参会人：${participants.join("、") || "从转写中识别"}

输出 JSON 结构：
{
  "title": "会议主题",
  "minutes": {
    "overview": "2-4 句会议摘要",
    "conclusions": ["关键结论"],
    "risks": ["明确风险"],
    "unresolved": ["悬而未决事项"]
  },
  "tasks": [
    {
      "title": "任务动作 + 对象",
      "owner": "负责人；没有依据写待定",
      "due": "YYYY-MM-DD；无法解析写空字符串",
      "status": "todo",
      "confidence": "clear | inferred | needs",
      "priority": "high | medium | low",
      "sourceQuote": "必须逐字摘自原始转写的原句",
      "sourceSpeaker": "说话人",
      "sourceTime": "转写中的时间；没有就写空字符串"
    }
  ]
}

硬规则：
1. 相对日期必须以 meetingDate 为唯一锚点换算，不得使用系统当天；无法解析就留空。
2. 负责人和截止时间没有原文依据时写“待定”/空字符串，禁止猜测。
3. 每条任务必须有 sourceQuote，且 sourceQuote 必须出现在原文中。
4. 只抽取有明确动作或交付物的待办；闲聊、确认语气、重复表述不单独成任务。
5. 同一负责人、同一动作的重复表述合并。
6. 输出 JSON 可被 JSON.parse 直接解析。
7. 会议明确提到某项工作需要做、但负责人或时间未定（如“谁做？回头再分”），必须保留为任务，owner 写“待定”，due 写空字符串，confidence 写“needs”。
8. title 必须是“动作 + 具体对象”，禁止只返回“提交 / 完成 / 更新 / 整理 / 确认”等裸动作；对象必须来自 sourceQuote 原文。

原始转写：
"""
${transcript}
"""`;
}

async function callCoze(prompt, botId = COZE_BOT_ID, options = {}) {
  const created = await fetchJson(`${COZE_API_BASE}/v3/chat`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${COZE_API_TOKEN}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      bot_id: botId,
      user_id: "meeting-action-agent-web",
      stream: false,
      additional_messages: [{ role: "user", content: prompt, content_type: "text" }]
    })
  }, 45000);

  if (created.code && created.code !== 0) throw new Error(created.msg || created.message || `Coze 创建会话失败：${created.code}`);
  const chat = created.data || created;
  const chatId = chat.id;
  const conversationId = chat.conversation_id;
  if (!chatId || !conversationId) throw new Error("Coze 未返回 chat_id / conversation_id");

  let status = chat.status;
  for (let i = 0; i < 100; i += 1) {
    if (status === "completed") break;
    if (["failed", "canceled", "requires_action"].includes(status)) throw new Error(`Coze 会话状态异常：${status}`);
    await sleep(900);
    const retrieved = await fetchJson(`${COZE_API_BASE}/v3/chat/retrieve?conversation_id=${encodeURIComponent(conversationId)}&chat_id=${encodeURIComponent(chatId)}`, {
      headers: { Authorization: `Bearer ${COZE_API_TOKEN}` }
    }, 30000);
    const data = retrieved.data || retrieved;
    status = data.status;
  }
  if (status !== "completed") throw new Error(`Coze 会话超时，最后状态：${status}`);

  const listed = await fetchJson(`${COZE_API_BASE}/v3/chat/message/list?conversation_id=${encodeURIComponent(conversationId)}&chat_id=${encodeURIComponent(chatId)}`, {
    headers: { Authorization: `Bearer ${COZE_API_TOKEN}` }
  }, 30000);
  const messages = listed.data || listed.messages || [];
  const answers = messages
    .filter((message) => message.role === "assistant" && message.type === "answer")
    .map((message) => normalizeMessageContent(message.content))
    .filter(Boolean);
  const fallback = messages
    .filter((message) => message.role === "assistant")
    .map((message) => normalizeMessageContent(message.content))
    .filter(Boolean);
  let content = "";
  if (options.expectJson) {
    for (const candidate of [...answers].reverse()) {
      try {
        const parsed = parseAgentJson(candidate);
        if (parsed && typeof parsed === "object") {
          content = candidate;
          break;
        }
      } catch {
        // Keep looking for the actual JSON answer.
      }
    }
  }
  if (!content) content = answers.at(-1) || fallback.at(-1) || "";
  if (!content) throw new Error("Coze 没有返回 assistant answer");
  return content;
}

function normalizeMessageContent(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((item) => item?.text || item?.content || "").join("\n");
  if (content && typeof content === "object") return content.text || content.content || JSON.stringify(content);
  return "";
}

function parseAgentJson(content) {
  let text = String(content || "").trim();
  text = text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  try {
    return JSON.parse(text);
  } catch {
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(text.slice(start, end + 1));
      } catch {
        // Fall through with raw content for diagnosis.
      }
    }
    const error = new Error("Agent 返回内容无法解析为结构化 JSON");
    error.raw = text;
    throw error;
  }
}

function normalizeAgentResult(parsed, meetingDate) {
  const tasks = Array.isArray(parsed?.tasks) ? parsed.tasks.map((task) => {
    const owner = String(task.owner || "待定").trim() || "待定";
    const due = normalizeDue(task.due);
    const sourceQuote = String(task.sourceQuote || "").trim();
    let confidence = ["clear", "inferred", "needs"].includes(task.confidence) ? task.confidence : "clear";
    if (owner === "待定" || !due) confidence = "needs";
    return {
      title: compactTaskTitle(String(task.title || "").trim(), sourceQuote),
      owner,
      due,
      status: ["todo", "doing", "done"].includes(task.status) ? task.status : "todo",
      confidence,
      priority: ["high", "medium", "low"].includes(task.priority) ? task.priority : "medium",
      sourceQuote,
      sourceSpeaker: String(task.sourceSpeaker || "").trim(),
      sourceTime: String(task.sourceTime || "").trim()
    };
  }).filter((task) => task.title) : [];
  return {
    title: String(parsed?.title || "").trim(),
    meetingDate,
    tasks,
    minutes: {
      overview: String(parsed?.minutes?.overview || "").trim(),
      conclusions: toStringArray(parsed?.minutes?.conclusions),
      risks: toStringArray(parsed?.minutes?.risks),
      unresolved: toStringArray(parsed?.minutes?.unresolved)
    }
  };
}

function normalizeDue(value) {
  const text = String(value || "").trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : "";
}

function toStringArray(value) {
  return Array.isArray(value) ? value.map((item) => String(item || "").trim()).filter(Boolean) : [];
}

async function listTodos(res) {
  const store = await readTodoStore();
  const tasks = store.meetings.flatMap((meeting) => (meeting.tasks || []).map((task) => ({
    ...task,
    meetingTitle: meeting.title,
    meetingDate: meeting.date
  })));
  return json(res, 200, {
    ok: true,
    version: store.version,
    revision: store.revision,
    updatedAt: store.updatedAt,
    meetingCount: store.meetings.length,
    taskCount: tasks.length,
    openCount: tasks.filter((task) => task.status !== "done").length,
    doneCount: tasks.filter((task) => task.status === "done").length,
    tasks
  });
}

async function syncTodos(req, res) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (error) {
    return json(res, 400, { ok: false, error: error.message });
  }
  if (!Array.isArray(body.meetings)) return json(res, 400, { ok: false, error: "meetings 必须是数组" });

  const expectedTaskCount = body.meetings.reduce((sum, meeting) => sum + (Array.isArray(meeting?.tasks) ? meeting.tasks.length : 0), 0);
  const meetings = body.meetings.slice(0, 200).map(normalizeStoredMeeting).filter(Boolean);
  const storedTaskCount = meetings.reduce((sum, meeting) => sum + meeting.tasks.length, 0);
  if (storedTaskCount !== expectedTaskCount) {
    return json(res, 422, {
      ok: false,
      error: "todo 台账写入前校验失败：应写入行数与可写行数不一致。",
      expectedTaskCount,
      storedTaskCount
    });
  }

  const current = await readTodoStore();
  const store = {
    version: 1,
    revision: current.revision + 1,
    updatedAt: new Date().toISOString(),
    meetings
  };
  await writeTodoStore(store);
  return json(res, 200, {
    ok: true,
    receipt: {
      revision: store.revision,
      writtenAt: store.updatedAt,
      expectedTaskCount,
      storedTaskCount,
      meetingCount: meetings.length
    }
  });
}

async function updateTodoStatus(req, res) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (error) {
    return json(res, 400, { ok: false, error: error.message });
  }
  const taskId = String(body.taskId || "").trim();
  const status = String(body.status || "").trim();
  if (!taskId) return json(res, 400, { ok: false, error: "taskId 不能为空" });
  if (!["todo", "doing", "done"].includes(status)) return json(res, 400, { ok: false, error: "status 不合法" });

  const store = await readTodoStore();
  let target = null;
  let targetMeeting = null;
  for (const meeting of store.meetings) {
    const task = (meeting.tasks || []).find((item) => item.id === taskId);
    if (task) {
      target = task;
      targetMeeting = meeting;
      break;
    }
  }
  if (!target) {
    return json(res, 404, {
      ok: false,
      error: "todo 台账中不存在该任务，未写入任何状态。请先同步台账后重试。",
      taskId
    });
  }

  const previousStatus = target.status;
  target.status = status;
  target.updatedAt = new Date().toISOString();
  targetMeeting.confirmed = true;
  store.revision += 1;
  store.updatedAt = new Date().toISOString();
  await writeTodoStore(store);
  return json(res, 200, {
    ok: true,
    receipt: {
      revision: store.revision,
      writtenAt: store.updatedAt,
      taskId,
      previousStatus,
      status,
      updatedRows: 1
    }
  });
}

async function readTodoStore() {
  try {
    const text = await readFile(TODO_STORE_FILE, "utf8");
    const parsed = JSON.parse(text);
    if (!Array.isArray(parsed?.meetings)) throw new Error("todo store schema invalid");
    return {
      version: 1,
      revision: Number(parsed.revision || 0),
      updatedAt: String(parsed.updatedAt || ""),
      meetings: parsed.meetings
    };
  } catch (error) {
    if (error?.code === "ENOENT") {
      return { version: 1, revision: 0, updatedAt: "", meetings: [] };
    }
    throw error;
  }
}

async function writeTodoStore(store) {
  await mkdir(path.dirname(TODO_STORE_FILE), { recursive: true });
  const temp = `${TODO_STORE_FILE}.${process.pid}.tmp`;
  const body = JSON.stringify(store, null, 2);
  await writeFile(temp, body, "utf8");
  await rename(temp, TODO_STORE_FILE);
}

async function listCozeTodos(res) {
  if (!TODO_DB_READY) {
    return json(res, 503, {
      ok: false,
      error: "todo 扣子数据库未配置：请设置 COZE_TODO_DATABASE_ID。"
    });
  }

  try {
    const rows = await queryCozeTodoRows();
    const tasks = rows.map(normalizeCozeTodoRow).filter(Boolean);
    return json(res, 200, {
      ok: true,
      source: "coze-database",
      databaseId: COZE_TODO_DATABASE_ID,
      totalCount: tasks.length,
      openCount: tasks.filter((task) => task.status !== "done").length,
      doneCount: tasks.filter((task) => task.status === "done").length,
      tasks
    });
  } catch (error) {
    console.error("Coze todo query failed:", error.message);
    return json(res, 502, {
      ok: false,
      error: "读取 Coze todo 扣子数据库失败",
      detail: error.message
    });
  }
}

async function syncCozeTodos(req, res) {
  if (!TODO_DB_READY) {
    return json(res, 503, {
      ok: false,
      error: "todo 扣子数据库未配置：请设置 COZE_TODO_DATABASE_ID。"
    });
  }

  let body;
  try {
    body = await readJsonBody(req);
  } catch (error) {
    return json(res, 400, { ok: false, error: error.message });
  }

  const supplied = Array.isArray(body.meetings) ? body.meetings : body.meeting ? [body.meeting] : [];
  if (!supplied.length) return json(res, 400, { ok: false, error: "meeting 或 meetings 不能为空" });

  const expectedTaskCount = supplied.reduce(
    (sum, meeting) => sum + (Array.isArray(meeting?.tasks) ? meeting.tasks.length : 0),
    0
  );
  const meetings = supplied.slice(0, 200).map(normalizeStoredMeeting).filter(Boolean);
  const requestedTasks = meetings.flatMap((meeting) =>
    meeting.tasks.map((task) => ({
      meeting,
      task,
      key: cozeTodoKey({
        meeting: meeting.title,
        createdAt: meeting.date,
        task: task.title,
        owner: task.owner,
        due: task.due
      })
    }))
  );

  if (requestedTasks.length !== expectedTaskCount) {
    return json(res, 422, {
      ok: false,
      error: "todo 扣子数据库写入前校验失败：应写入行数与可写行数不一致。",
      expectedTaskCount,
      storedTaskCount: requestedTasks.length
    });
  }

  try {
    const beforeRows = await queryCozeTodoRows();
    const existingKeys = new Set(beforeRows.map(normalizeCozeTodoRow).filter(Boolean).map((task) => cozeTodoKey(task)));
    const pendingRows = [];
    const seen = new Set();

    for (const item of requestedTasks) {
      if (existingKeys.has(item.key) || seen.has(item.key)) continue;
      seen.add(item.key);
      pendingRows.push({
        task: item.task.title.slice(0, 240),
        owner: (item.task.owner || "待定").slice(0, 60) || "待定",
        due: /^\d{4}-\d{2}-\d{2}$/.test(item.task.due || "") ? item.task.due : "",
        priority: ["high", "medium", "low"].includes(item.task.priority) ? item.task.priority : "medium",
        status: cozeStatusFromLocal(item.task.status),
        meeting: item.meeting.title.slice(0, 200),
        doc_url: "",
        created_at: /^\d{4}-\d{2}-\d{2}$/.test(item.meeting.date || "") ? item.meeting.date : todayInShanghai()
      });
    }

    let affectedRows = 0;
    if (pendingRows.length) {
      const payload = {
        ...cozeConnectorFields(),
        insert_rows: pendingRows,
        is_async: false
      };
      const inserted = await fetchJson(`${COZE_API_BASE}/v1/databases/${COZE_TODO_DATABASE_ID}/records`, {
        method: "POST",
        headers: cozeJsonHeaders(),
        body: JSON.stringify(payload)
      });
      if (inserted.code && inserted.code !== 0) throw new Error(inserted.msg || `插入失败：${inserted.code}`);
      affectedRows = Number(inserted.data?.affected_rows || pendingRows.length);
    }

    const afterRows = await queryCozeTodoRows();
    const afterTasks = afterRows.map(normalizeCozeTodoRow).filter(Boolean);
    const afterKeys = new Set(afterTasks.map((task) => cozeTodoKey(task)));
    const missing = requestedTasks.filter((item) => !afterKeys.has(item.key));
    if (missing.length) {
      throw new Error(`写入后回查缺少 ${missing.length} 条记录，未确认写入成功`);
    }

    const storedTaskCount = requestedTasks.length;
    return json(res, 200, {
      ok: true,
      source: "coze-database",
      receipt: {
        writtenAt: new Date().toISOString(),
        expectedTaskCount,
        storedTaskCount,
        insertedRows: affectedRows,
        skippedRows: pendingRows.length ? Math.max(0, storedTaskCount - affectedRows) : storedTaskCount,
        meetingCount: meetings.length,
        verified: true
      },
      tasks: afterTasks
    });
  } catch (error) {
    console.error("Coze todo sync failed:", error.message);
    return json(res, 502, {
      ok: false,
      error: "写入 Coze todo 扣子数据库失败",
      detail: error.message
    });
  }
}

async function updateCozeTodoStatus(req, res) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (error) {
    return json(res, 400, { ok: false, error: error.message });
  }
  const taskId = String(body.taskId || "").trim();
  const status = String(body.status || "").trim();
  if (!taskId) return json(res, 400, { ok: false, error: "taskId 不能为空" });
  if (!["todo", "doing", "done"].includes(status)) return json(res, 400, { ok: false, error: "status 不合法" });

  try {
    const result = await updateCozeTodoRecord(taskId, { status: cozeStatusFromLocal(status) });
    return json(res, 200, {
      ok: true,
      source: "coze-database",
      receipt: {
        taskId,
        previousStatus: cozeStatusToLocal(result.before.status),
        status,
        databaseStatus: result.after.status,
        updatedRows: 1,
        verified: true
      },
      task: normalizeCozeTodoRow(result.after)
    });
  } catch (error) {
    return json(res, error.statusCode || 502, {
      ok: false,
      error: "更新 Coze todo 扣子数据库状态失败",
      detail: error.message
    });
  }
}

async function updateCozeTodoTask(req, res) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (error) {
    return json(res, 400, { ok: false, error: error.message });
  }
  const taskId = String(body.taskId || "").trim();
  const fields = body.fields && typeof body.fields === "object" ? body.fields : {};
  if (!taskId) return json(res, 400, { ok: false, error: "taskId 不能为空" });

  const dbFields = {};
  if (Object.hasOwn(fields, "title")) dbFields.task = String(fields.title || "").trim().slice(0, 240);
  if (Object.hasOwn(fields, "owner")) dbFields.owner = String(fields.owner || "待定").trim().slice(0, 60) || "待定";
  if (Object.hasOwn(fields, "due")) dbFields.due = /^\d{4}-\d{2}-\d{2}$/.test(String(fields.due || "")) ? String(fields.due) : "";
  if (Object.hasOwn(fields, "priority")) dbFields.priority = ["high", "medium", "low"].includes(fields.priority) ? fields.priority : "medium";
  if (Object.hasOwn(fields, "meeting")) dbFields.meeting = String(fields.meeting || "").trim().slice(0, 200);
  if (Object.hasOwn(fields, "status")) {
    if (!["todo", "doing", "done"].includes(fields.status)) return json(res, 400, { ok: false, error: "status 不合法" });
    dbFields.status = cozeStatusFromLocal(fields.status);
  }
  if (!Object.keys(dbFields).length) return json(res, 400, { ok: false, error: "没有可更新的字段" });
  if (dbFields.task === "") return json(res, 400, { ok: false, error: "任务名不能为空" });

  try {
    const result = await updateCozeTodoRecord(taskId, dbFields);
    return json(res, 200, {
      ok: true,
      source: "coze-database",
      receipt: {
        taskId,
        updatedFields: Object.keys(dbFields),
        updatedRows: 1,
        verified: true
      },
      before: normalizeCozeTodoRow(result.before),
      task: normalizeCozeTodoRow(result.after)
    });
  } catch (error) {
    return json(res, error.statusCode || 502, {
      ok: false,
      error: "更新 Coze todo 扣子数据库字段失败",
      detail: error.message
    });
  }
}

async function queryCozeTodoRows() {
  if (!TODO_DB_READY) throw new Error("todo 扣子数据库未配置");
  const rows = [];
  for (let page = 1; page <= 50; page += 1) {
    const response = await fetchJson(`${COZE_API_BASE}/v1/databases/${COZE_TODO_DATABASE_ID}/records/query`, {
      method: "POST",
      headers: cozeJsonHeaders(),
      body: JSON.stringify({ page_num: page, page_size: 100 })
    });
    if (response.code && response.code !== 0) throw new Error(response.msg || `查询失败：${response.code}`);
    const items = Array.isArray(response.data?.items) ? response.data.items : [];
    rows.push(...items);
    if (!response.data?.has_more || !items.length) break;
  }
  return rows;
}

async function updateCozeTodoRecord(taskId, dbFields) {
  const beforeRows = await queryCozeTodoRows();
  const before = beforeRows.find((row) => String(row.id) === String(taskId));
  if (!before) {
    const error = new Error("Coze todo 扣子数据库中不存在该记录，未写入任何状态。请刷新台账后重试。");
    error.statusCode = 404;
    throw error;
  }

  const updateFields = Object.entries(dbFields).map(([fieldName, value]) => ({
    field_name: fieldName,
    value: String(value ?? "")
  }));
  const payload = {
    update_fields: updateFields,
    filter: {
      logic: "and",
      conditions: [{ left: "id", operation: "equal", right: String(taskId) }]
    },
    is_async: false
  };
  const updated = await fetchJson(`${COZE_API_BASE}/v1/databases/${COZE_TODO_DATABASE_ID}/records`, {
    method: "PUT",
    headers: cozeJsonHeaders(),
    body: JSON.stringify(payload)
  });
  if (updated.code && updated.code !== 0) throw new Error(updated.msg || `更新失败：${updated.code}`);
  if (Number(updated.data?.affected_rows || 0) !== 1) {
    throw new Error(`预期更新 1 行，实际 ${updated.data?.affected_rows ?? 0} 行`);
  }

  const afterRows = await queryCozeTodoRows();
  const after = afterRows.find((row) => String(row.id) === String(taskId));
  if (!after) throw new Error("更新后回查不到该记录");
  for (const [fieldName, value] of Object.entries(dbFields)) {
    if (String(after[fieldName] ?? "") !== String(value ?? "")) {
      throw new Error(`更新后回查字段 ${fieldName} 不一致`);
    }
  }
  return { before, after };
}

function normalizeCozeTodoRow(row) {
  const id = String(row?.id || "").trim();
  const title = String(row?.task || "").trim();
  if (!id || !title) return null;
  const meetingDate = /^\d{4}-\d{2}-\d{2}$/.test(String(row.created_at || "")) ? String(row.created_at) : "";
  return {
    id,
    title,
    owner: String(row.owner || "待定").trim() || "待定",
    due: /^\d{4}-\d{2}-\d{2}$/.test(String(row.due || "")) ? String(row.due) : "",
    status: cozeStatusToLocal(row.status),
    priority: ["high", "medium", "low"].includes(row.priority) ? row.priority : "medium",
    meetingTitle: String(row.meeting || "未命名会议").trim() || "未命名会议",
    meetingDate,
    createdAt: meetingDate,
    docUrl: String(row.doc_url || ""),
    source: "coze-database"
  };
}

function cozeTodoKey(task) {
  const parts = [
    task.meetingTitle ?? task.meeting,
    task.meetingDate ?? task.createdAt,
    task.title ?? task.task,
    task.owner,
    task.due
  ];
  return parts.map((part) => String(part ?? "").trim().replace(/\s+/g, " ")).join("\u001f");
}

function cozeStatusToLocal(value) {
  const status = String(value || "").trim();
  if (["已完成", "完成", "done"].includes(status)) return "done";
  if (["进行中", "处理中", "doing"].includes(status)) return "doing";
  return "todo";
}

function cozeStatusFromLocal(value) {
  if (value === "done") return "已完成";
  if (value === "doing") return "进行中";
  return "未完成";
}

function cozeConnectorFields() {
  const fields = {};
  if (COZE_TODO_CONNECTOR_ID) fields.connector_id = COZE_TODO_CONNECTOR_ID;
  if (COZE_TODO_CONNECTOR_UID) fields.connector_uid = COZE_TODO_CONNECTOR_UID;
  return fields;
}

function cozeJsonHeaders() {
  return {
    Authorization: `Bearer ${COZE_API_TOKEN}`,
    "Content-Type": "application/json"
  };
}

function todayInShanghai() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).format(new Date());
}

function normalizeStoredMeeting(meeting) {
  const id = String(meeting?.id || "").trim();
  if (!id) return null;
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(meeting?.date || "")) ? String(meeting.date) : "";
  const tasks = (Array.isArray(meeting?.tasks) ? meeting.tasks : []).slice(0, 1000).map((task) => {
    const taskId = String(task?.id || "").trim();
    const title = String(task?.title || "").trim();
    if (!taskId || !title) return null;
    return {
      id: taskId,
      meetingId: id,
      title: title.slice(0, 240),
      owner: String(task?.owner || "待定").trim().slice(0, 60) || "待定",
      due: /^\d{4}-\d{2}-\d{2}$/.test(String(task?.due || "")) ? String(task.due) : "",
      status: ["todo", "doing", "done"].includes(task?.status) ? task.status : "todo",
      confidence: ["clear", "inferred", "needs", "edited"].includes(task?.confidence) ? task.confidence : "clear",
      priority: ["high", "medium", "low"].includes(task?.priority) ? task.priority : "medium",
      sourceQuote: String(task?.sourceQuote || "").slice(0, 1000),
      sourceSpeaker: String(task?.sourceSpeaker || "").slice(0, 80),
      sourceTime: String(task?.sourceTime || "").slice(0, 40),
      edited: Boolean(task?.edited),
      updatedAt: String(task?.updatedAt || "")
    };
  }).filter(Boolean);
  return {
    id,
    title: String(meeting?.title || "未命名会议").trim().slice(0, 200),
    date,
    participants: toStringArray(meeting?.participants).slice(0, 50),
    transcript: String(meeting?.transcript || "").slice(0, 100000),
    minutes: meeting?.minutes && typeof meeting.minutes === "object" ? meeting.minutes : {},
    engine: String(meeting?.engine || "local").slice(0, 20),
    durationSec: Number(meeting?.durationSec || 0),
    processedAt: String(meeting?.processedAt || ""),
    updatedAt: String(meeting?.updatedAt || ""),
    confirmed: Boolean(meeting?.confirmed),
    tasks
  };
}

async function fetchJson(url, options = {}, timeoutMs = 30000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    const text = await response.text();
    let data;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { raw: text };
    }
    if (!response.ok) throw new Error(data.msg || data.message || data.error || `HTTP ${response.status}`);
    return data;
  } finally {
    clearTimeout(timer);
  }
}

async function readJsonBody(req) {
  let total = 0;
  const chunks = [];
  for await (const chunk of req) {
    total += chunk.length;
    if (total > 2 * 1024 * 1024) throw new Error("请求体超过 2MB 限制");
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    throw new Error("请求体不是合法 JSON");
  }
}

async function serveStatic(pathname, req, res) {
  const decoded = decodeURIComponent(pathname);
  const relative = decoded === "/" ? "index.html" : decoded.replace(/^\/+/, "");
  const target = path.resolve(ROOT, relative);
  if (!target.startsWith(ROOT + path.sep) && target !== path.join(ROOT, "index.html")) {
    return json(res, 403, { ok: false, error: "Forbidden" });
  }
  let info;
  try {
    info = await stat(target);
  } catch {
    return json(res, 404, { ok: false, error: "文件不存在" });
  }
  const file = info.isDirectory() ? path.join(target, "index.html") : target;
  const content = await readFile(file);
  const ext = path.extname(file).toLowerCase();
  const appAsset = [".html", ".js", ".css", ".svg"].includes(ext);
  res.writeHead(200, {
    "Content-Type": MIME[ext] || "application/octet-stream",
    "Cache-Control": appAsset ? "no-store" : "public, max-age=3600"
  });
  if (req.method === "HEAD") return res.end();
  return res.end(content);
}

function json(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(body)
  });
  return res.end(body);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

server.listen(PORT, () => {
  console.log(`Meeting Action Agent web: http://localhost:${PORT}`);
  console.log(`Agent mode: ${AGENT_READY ? "Coze API" : "local demo"}`);
});
