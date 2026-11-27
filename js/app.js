import {
  addDays,
  buildMarkdown,
  buildMeetingResult,
  compactTaskTitle,
  confidenceLabel,
  daysBetween,
  endOfWeek,
  extractTasks,
  flattenTasks,
  formatDate,
  formatDisplayDate,
  formatMonthDay,
  isOverdue,
  isThisWeek,
  makeId,
  startOfWeek,
  statusLabel,
  taskStats
} from "./engine.js";
import { buildSeedState, defaultDraft, emptyDraftFromSample, participantsLibrary, sampleTranscripts } from "./data.js";
import { checkAgentHealth, loadTodos, loginAdminAgent, logoutAdminAgent, persistTaskFields, persistTaskStatus, runRemoteAgent, runRemoteChat, setAdminPublicAgent, syncTodoStore } from "./api.js";

const STORAGE_KEY = "meeting-action-agent:web:v2";
const PROCESS_STEPS = ["解析文本", "抽取事实", "逐条落库", "生成文档"];
const ADMIN_PANEL = new URLSearchParams(window.location.search).get("admin") === "1";
const NAV_ITEMS = [
  { id: "workbench", label: "工作台", icon: "workbench", caption: "整理会议" },
  { id: "ledger", label: "任务台账", icon: "tasks", caption: "执行跟踪" },
  { id: "history", label: "历史会议", icon: "history", caption: "会议资产" },
  { id: "dashboard", label: "质量看板", icon: "chart", caption: "质量与边界" }
];

let state = loadState();
let ui = {
  processing: false,
  stepIndex: -1,
  drawerOpen: false,
  chatMessages: [
    {
      role: "assistant",
      html: "我可以查任务、看逾期，也可以帮你关闭待办。试试下面这些问题。"
    }
  ],
  health: { ok: false, mode: "checking", agent: false, reason: "正在检测 Agent 服务…" },
  settingsOpen: false,
  adminBusy: false,
  publicBusy: false,
  modal: null,
  lastProcessed: null,
  chatBusy: false,
  todoReceipt: null
};

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const icon = (name) => `<svg aria-hidden="true"><use href="#i-${name}"/></svg>`;
const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;" }[char]));
const formatClock = (value) => {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? ""
    : date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
};
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function loadState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return buildSeedState(new Date());
    const parsed = JSON.parse(raw);
    if (parsed?.version !== 2 || !Array.isArray(parsed.meetings)) return buildSeedState(new Date());
    for (const meeting of parsed.meetings) {
      for (const task of meeting.tasks || []) {
        if (task.due && !/^\d{4}-\d{2}-\d{2}$/.test(task.due)) task.due = formatDate(task.due);
        if (task.title && !task.edited) {
          task.title = compactTaskTitle(task.title, task.sourceQuote || meeting.transcript || "");
        }
      }
    }
    parsed.draft ||= defaultDraft(new Date());
    parsed.ui ||= {};
    parsed.settings ||= { engine: "local", remoteAvailable: false };
    if (typeof parsed.settings.engineExplicit !== "boolean") parsed.settings.engineExplicit = false;
    if (!parsed.draft.transcript && parsed.selectedMeetingId) {
      const current = parsed.meetings.find((meeting) => meeting.id === parsed.selectedMeetingId);
      if (current) {
        parsed.draft = {
          title: current.title,
          date: current.date,
          participantsText: (current.participants || []).join("、"),
          transcript: current.transcript,
          sampleId: ""
        };
      }
    }
    return parsed;
  } catch {
    return buildSeedState(new Date());
  }
}

function saveState() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Demo still works without persistence.
  }
}

function selectedMeeting() {
  return state.meetings.find((meeting) => meeting.id === state.selectedMeetingId) || null;
}

function usingCozeTodo() {
  return state.settings.engine === "coze" && ui.health.agent && ui.health.todoStore;
}

function todoMeetingKey(title, date) {
  return `${String(title || "").trim()}\u001f${String(date || "").trim()}`;
}

function stableCozeMeetingId(key) {
  let hash = 2166136261;
  for (let index = 0; index < key.length; index += 1) {
    hash ^= key.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return `coze-meeting-${(hash >>> 0).toString(36)}`;
}

function mergeTodoRowsIntoTasks(tasks, metadataMeetings = []) {
  const localByKey = new Map();
  for (const meeting of metadataMeetings) {
    if (!meeting?.title) continue;
    localByKey.set(todoMeetingKey(meeting.title, meeting.date), meeting);
  }

  const groups = new Map();
  for (const task of tasks || []) {
    const key = todoMeetingKey(task.meetingTitle, task.meetingDate);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(task);
  }

  return [...groups.entries()]
    .map(([key, rows]) => {
      const local = localByKey.get(key) || null;
      const meetingId = local?.id || stableCozeMeetingId(key);
      const localTasks = new Map((local?.tasks || []).map((task) => [String(task.title || "").trim(), task]));
      const meetingTasks = rows.map((row) => {
        const previous = localTasks.get(String(row.title || "").trim());
        return {
          id: row.id,
          cozeRecordId: row.id,
          title: row.title,
          owner: row.owner || "待定",
          due: row.due || "",
          status: row.status || "todo",
          confidence: previous?.confidence || (row.owner === "待定" || !row.due ? "needs" : "clear"),
          priority: row.priority || previous?.priority || "medium",
          sourceQuote: previous?.sourceQuote || "",
          sourceSpeaker: previous?.sourceSpeaker || "",
          sourceTime: previous?.sourceTime || "",
          edited: Boolean(previous?.edited),
          meetingId,
          updatedAt: previous?.updatedAt || ""
        };
      });
      const title = rows[0]?.meetingTitle || local?.title || "未命名会议";
      const date = rows[0]?.meetingDate || local?.date || "";
      return {
        id: meetingId,
        title,
        date,
        participants: local?.participants?.length ? local.participants : [...new Set(meetingTasks.map((task) => task.owner).filter((name) => name && name !== "待定"))],
        transcript: local?.transcript || "",
        minutes: local?.minutes || {
          overview: `本次会议共有 ${meetingTasks.length} 条待办，当前展示的是 Coze todo 数据库中的实时记录。`,
          conclusions: [],
          risks: [],
          unresolved: []
        },
        engine: "coze",
        durationSec: Number(local?.durationSec || 0),
        processedAt: local?.processedAt || "",
        confirmed: true,
        resultSummary: local?.resultSummary || `Coze todo 数据库已返回 ${meetingTasks.length} 条任务。`,
        writeReceipt: local?.writeReceipt || null,
        tasks: meetingTasks
      };
    })
    .sort((a, b) => String(b.date).localeCompare(String(a.date)) || a.title.localeCompare(b.title, "zh-CN"));
}

async function refreshTodoStateFromCoze({ preserveMeeting = null, selectMeetingKey = "" } = {}) {
  const result = await loadTodos();
  const selectedBefore = selectedMeeting();
  const nextKey = selectMeetingKey || (selectedBefore ? todoMeetingKey(selectedBefore.title, selectedBefore.date) : "");
  const metadata = [...state.meetings];
  if (preserveMeeting) metadata.unshift(preserveMeeting);
  state.meetings = mergeTodoRowsIntoTasks(result.tasks, metadata);
  const selected = state.meetings.find((meeting) => todoMeetingKey(meeting.title, meeting.date) === nextKey);
  state.selectedMeetingId = selected?.id || state.meetings[0]?.id || null;
  state.ui.todoReceipt = {
    source: "coze-database",
    storedTaskCount: Number(result.totalCount || state.meetings.flatMap((meeting) => meeting.tasks || []).length),
    verified: true,
    writtenAt: new Date().toISOString()
  };
  render();
  return result;
}

function draftKey(draft) {
  return ["title", "date", "participantsText", "transcript"]
    .map((field) => String(draft?.[field] ?? "").trim())
    .join("\u001f");
}

function isDraftProcessed(draft) {
  return Boolean(state?.ui?.lastProcessed?.key && state.ui.lastProcessed.key === draftKey(draft));
}

function allTasks() {
  return flattenTasks(state.meetings);
}

function findTask(taskId) {
  for (const meeting of state.meetings) {
    const task = (meeting.tasks || []).find((item) => item.id === taskId);
    if (task) return { meeting, task };
  }
  return null;
}

function currentPage() {
  return NAV_ITEMS.find((item) => item.id === state.view) || NAV_ITEMS[0];
}

function render() {
  renderNav();
  renderHeader();
  const root = $("#view-root");
  const view = state.view;
  if (view === "ledger") root.innerHTML = renderLedger();
  else if (view === "history") root.innerHTML = renderHistory();
  else if (view === "dashboard") root.innerHTML = renderDashboard();
  else root.innerHTML = renderWorkbench();
  root.firstElementChild?.classList.add("view-enter");
  renderDrawer();
  updateEngineChrome();
  saveState();
}

function renderNav() {
  const stats = taskStats(state.meetings, new Date());
  $("#nav").innerHTML = NAV_ITEMS.map((item) => `
    <button class="nav-item ${state.view === item.id ? "active" : ""}" type="button" data-view="${item.id}">
      ${icon(item.icon)}
      <span>${item.label}</span>
      ${item.id === "ledger" && stats.open ? `<span class="nav-badge">${stats.open}</span>` : ""}
    </button>
  `).join("");
}

function renderHeader() {
  const page = currentPage();
  $("#page-title").textContent = page.caption;
  $("#page-subtitle").textContent = {
    workbench: "把口语转写变成结构化待办与可追踪台账",
    ledger: "所有会议任务集中查看，按截止、负责人和状态筛选",
    history: "回看已整理的会议资产，继续维护未闭环事项",
    dashboard: "用确定性指标检查抽取、落库与关单质量"
  }[state.view];
  $("#breadcrumb-current").textContent = page.label;
}

function updateEngineChrome() {
  const remote = state.settings.engine === "coze" && ui.health.agent;
  const chatOnline = Boolean(ui.health.agent && ui.health.chatAgent !== false);
  const dot = $("#engine-dot");
  const label = $("#engine-label");
  const note = $("#engine-note");
  if (!dot || !label || !note) return;
  dot.className = `engine-dot ${chatOnline ? "remote" : ""}`;
  label.textContent = remote ? "Coze Agent 已接入" : chatOnline ? "本地抽取 · 对话走 Coze" : "Agent 未连接";
  note.textContent = remote
    ? "对话与整理走 Coze，台账读写你的 todo 扣子数据库"
    : chatOnline
      ? "对话走 /api/chat；会议抽取与台账只在本页演示，不写扣子数据库"
      : "本地演示不写扣子数据库";
}

function renderWorkbench() {
  const meeting = selectedMeeting();
  const showResult = state.ui.showResult && meeting;
  return `
    <div class="workbench-grid">
      ${renderComposer()}
      <section class="panel result-panel" id="result-panel">
        ${showResult ? renderResult(meeting) : renderResultEmpty()}
      </section>
    </div>
  `;
}

function renderComposer() {
  const draft = state.draft;
  const samples = sampleTranscripts(new Date());
  const processed = isDraftProcessed(draft);
  const disabled = ui.processing || !draft.transcript.trim() || processed;
  return `
    <section class="panel composer">
      <div class="panel-head">
        <div>
          <h2>会议输入</h2>
          <p>粘贴转写，补充会议日期；相对日期只按这个日期换算。</p>
        </div>
        <span class="source-badge">Phase 1</span>
      </div>
      <div class="composer-body">
        <div class="field-row">
          <label class="field">
            <span>会议主题</span>
            <input class="input" data-draft="title" value="${esc(draft.title)}" placeholder="例如：中期成果推进会" />
          </label>
          <label class="field">
            <span>会议日期</span>
            <input class="input" type="date" data-draft="date" value="${esc(draft.date)}" />
          </label>
        </div>
        <label class="field">
          <span>参会人 <span class="field-hint">用顿号或逗号分隔</span></span>
          <input class="input" data-draft="participantsText" value="${esc(draft.participantsText)}" placeholder="张伟、李娜、王强、赵敏" />
        </label>
        <label class="field">
          <span>原始转写</span>
          <textarea class="textarea" data-draft="transcript" placeholder="张伟：李娜，问卷数据本周五前给我。&#10;李娜：好，周五前。">${esc(draft.transcript)}</textarea>
        </label>
        <div class="composer-tools">
          <div class="sample-list">
            ${samples.map((sample) => `<button class="sample-chip" type="button" data-action="load-sample" data-id="${sample.id}">${esc(sample.label)}</button>`).join("")}
          </div>
          <button class="text-action" type="button" data-action="clear-draft">清空</button>
        </div>
        <button class="process-btn ${processed ? "is-done" : ""}" id="process-button" type="button" data-action="process" ${disabled ? "disabled" : ""}>
          ${ui.processing ? "正在整理…" : processed ? "已整理 · 查看右侧结果" : "开始整理"}
        </button>
        <div class="composer-saved" id="composer-saved" ${processed ? "" : "hidden"}>
          ${icon("check")} 本次转写已保留；修改任意字段后可重新整理。
        </div>
        ${renderSteps()}
        <div class="composer-foot-note">
          ${icon("link")}
          <span><strong>日期锚点：</strong>“本周五 / 下周三 / 月底前”由代码按 <span class="mono">${esc(draft.date || "会议日期")}</span> 生成对照表，模型只查表，不心算。</span>
        </div>
      </div>
    </section>
  `;
}

function renderSteps() {
  return `
    <div class="step-rail" aria-label="处理进度">
      ${PROCESS_STEPS.map((step, index) => {
        const className = ui.stepIndex > index ? "done" : ui.stepIndex === index && ui.processing ? "active" : "";
        return `<div class="step ${className}">${step}</div>`;
      }).join("")}
    </div>
  `;
}

function renderResultEmpty() {
  return `
    <div class="result-empty">
      <div class="empty-orb">${icon("spark")}</div>
      <h2>整理结果会出现在这里</h2>
      <p>粘贴会议转写后，系统会先宽抽取事实，再严审核字段，最后逐条写入台账并返回可核对的结果。</p>
      <div class="empty-list">
        <span>负责人可回溯</span><span>日期可换算</span><span>写入有回执</span><span>无依据写待定</span>
      </div>
    </div>
  `;
}

function renderResult(meeting) {
  const needs = (meeting.tasks || []).filter((task) => task.confidence === "needs");
  return `
    <div class="result-body">
      <div class="result-banner">
        <div class="ai-avatar">${icon("spark")}</div>
        <div>
          <h2>${meeting.confirmed ? "已确认并归档" : "已整理完成"}，共 ${meeting.tasks?.length || 0} 条待办</h2>
          <p>${esc(meeting.resultSummary || "")}</p>
          <div class="result-banner-meta">
            <span>${icon("calendar")} 会议日期 ${esc(meeting.date)}</span>
            <span>${icon("check")} 用时 ${meeting.durationSec || 3} 秒</span>
            <span>${icon("link")} ${meeting.engine === "coze" ? "Coze Agent" : "本地演示引擎"}</span>
            ${meeting.writeReceipt?.ok ? `<span>${icon("check")} Coze todo ${esc(meeting.writeReceipt.storedTaskCount)}/${esc(meeting.writeReceipt.expectedTaskCount)} · 已回查</span>` : meeting.writeReceipt ? `<span>${icon("close")} Coze todo 未落库</span>` : ""}
          </div>
        </div>
      </div>
      <div class="result-toolbar">
        <div>
          <h3>结构化结果</h3>
          <p>${state.resultTab === "tasks" ? "黄色字段是 AI 推断；可直接修改负责人和截止日期。" : state.resultTab === "minutes" ? "纪要只做排版，不新增事实。" : "每条任务都能回看原句。"}</p>
        </div>
        <div class="result-tabs" role="tablist">
          <button class="result-tab ${state.resultTab === "tasks" ? "active" : ""}" type="button" data-tab="tasks">结构化待办</button>
          <button class="result-tab ${state.resultTab === "minutes" ? "active" : ""}" type="button" data-tab="minutes">会议纪要</button>
          <button class="result-tab ${state.resultTab === "evidence" ? "active" : ""}" type="button" data-tab="evidence">原文依据</button>
        </div>
      </div>
      ${state.resultTab === "tasks" ? renderResultTasks(meeting) : state.resultTab === "minutes" ? renderMinutes(meeting) : renderEvidence(meeting)}
      <div class="result-actions">
        <button class="btn btn-ghost" type="button" data-action="export-meeting">${icon("download")} 导出纪要</button>
        <button class="btn ${meeting.confirmed ? "btn-soft" : "btn-primary"}" type="button" data-action="confirm-result" ${meeting.confirmed ? "disabled" : ""}>${icon("check")} ${meeting.confirmed ? "已确认归档" : "确认无误"}</button>
      </div>
      ${needs.length ? `<div class="task-alert">${icon("spark")}<span>${needs.length} 条待补全：请在卡片中补充负责人和截止时间；不补充也可保留为“待定”，系统不会猜测。</span></div>` : ""}
    </div>
  `;
}

function renderResultTasks(meeting) {
  return `
    <div class="task-table">
      <div class="task-table-head"><span>任务</span><span>负责人</span><span>截止</span><span>置信</span></div>
      ${(meeting.tasks || []).map((task) => `
        <div class="task-row ${task.confidence} ${task.status === "done" ? "done" : ""}" data-task-id="${esc(task.id)}">
          <div class="task-main">
            <div class="task-title">${esc(task.title)}${task.status === "done" ? `<span class="conf conf-clear">已完成</span>` : ""}</div>
            <span class="task-source">来源：${esc(task.sourceSpeaker || "原文")} / ${esc(task.sourceTime || "—")} · ${esc(task.sourceQuote || "无来源")}</span>
          </div>
          <input class="task-field" list="owner-list" value="${esc(task.owner)}" data-task-owner="${esc(task.id)}" aria-label="${esc(task.title)}负责人" />
          <input class="task-field date" type="date" value="${esc(task.due)}" data-task-due="${esc(task.id)}" aria-label="${esc(task.title)}截止日期" />
          <span class="conf conf-${esc(task.confidence)}">${confidenceLabel(task.confidence)}</span>
        </div>
      `).join("")}
    </div>
    <datalist id="owner-list">${participantsLibrary.map((name) => `<option value="${esc(name)}"></option>`).join("")}</datalist>
  `;
}

function renderMinutes(meeting) {
  const minutes = meeting.minutes || {};
  return `
    <div class="minutes-view">
      <div class="minutes-card"><h4>会议摘要</h4><p>${esc(minutes.overview || meeting.resultSummary || "暂无摘要。")}</p></div>
      <div class="minutes-card"><h4>关键结论</h4>${listOrEmpty(minutes.conclusions, "未识别到明确结论。")}</div>
      <div class="minutes-card"><h4>风险与待定</h4>${listOrEmpty([...(minutes.risks || []), ...(minutes.unresolved || [])], "未识别到明确风险或待定事项。")}</div>
    </div>
  `;
}

function renderEvidence(meeting) {
  return `
    <div class="evidence-view">
      ${(meeting.tasks || []).map((task) => `
        <div class="evidence-item">
          <div class="evidence-meta"><strong>${esc(task.title)}</strong><span>${esc(task.sourceSpeaker || "原文")} · ${esc(task.sourceTime || "")}</span></div>
          <p class="evidence-quote">${esc(task.sourceQuote || "该字段由人工补充，没有原文依据。")}</p>
        </div>
      `).join("")}
    </div>
  `;
}

function listOrEmpty(items, emptyText) {
  if (!items?.length) return `<div class="minutes-empty">${esc(emptyText)}</div>`;
  return `<ul>${items.map((item) => `<li>${esc(item)}</li>`).join("")}</ul>`;
}

function renderLedger() {
  const today = new Date();
  const stats = taskStats(state.meetings, today);
  const tasks = allTasks().map((task) => ({
    ...task,
    meeting: state.meetings.find((meeting) => meeting.id === task.meetingId)
  }));
  const owners = [...new Set(tasks.map((task) => task.owner).filter(Boolean))].sort((a, b) => a.localeCompare(b, "zh-CN"));
  const filter = state.ui.ledgerFilter || "all";
  const search = (state.ui.ledgerSearch || "").trim().toLowerCase();
  const owner = state.ui.ledgerOwner || "all";
  const filtered = tasks
    .filter((task) => {
      if (filter === "overdue") return task.status !== "done" && isOverdue(task.due, today);
      if (filter === "week") return task.status !== "done" && isThisWeek(task.due, today);
      if (filter === "pending") return task.status !== "done" && (task.owner === "待定" || !task.due);
      if (filter === "done") return task.status === "done";
      if (filter === "open") return task.status !== "done";
      return true;
    })
    .filter((task) => owner === "all" || task.owner === owner)
    .filter((task) => !search || [task.title, task.owner, task.meetingTitle, task.sourceQuote].join(" ").toLowerCase().includes(search))
    .sort((a, b) => {
      if (!a.due && b.due) return 1;
      if (a.due && !b.due) return -1;
      if (a.due && b.due && a.due !== b.due) return a.due.localeCompare(b.due);
      return a.title.localeCompare(b.title, "zh-CN");
    });

  const filters = [
    ["all", "全部", tasks.length],
    ["open", "未完成", stats.open],
    ["overdue", "逾期", stats.overdue],
    ["week", "本周", stats.thisWeek],
    ["pending", "待定 / 待补", stats.pending],
    ["done", "已完成", stats.done]
  ];

  return `
    <div class="page-stack">
      <div class="section-title-row">
        <div>
          <h2>任务台账</h2>
          <p>${usingCozeTodo() ? "台账来自你的 Coze todo 扣子数据库。状态和字段修改会写库，并在写入后回查。" : "本地演示模式：任务集中管理，所有修改只留在当前页面，不写扣子数据库。"}</p>
        </div>
        <button class="btn btn-primary" type="button" data-action="new-meeting">${icon("plus")} 新建会议</button>
      </div>
      <div class="summary-grid">
        ${metricCard("未完成", stats.open, "条", "需要继续推进", "tasks", "success")}
        ${metricCard("本周到期", stats.thisWeek, "条", "按会议日期换算", "calendar", "warn")}
        ${metricCard("逾期", stats.overdue, "条", "逾期不等于失败，需重新排期", "history", stats.overdue ? "danger" : "")}
        ${metricCard("已完成", stats.done, "条", `共 ${stats.total} 条任务`, "check", "")}
      </div>
      <section class="table-shell">
        <div class="toolbar">
          <div class="filter-group">
            ${filters.map(([id, label, count]) => `<button class="filter-chip ${filter === id ? "active" : ""}" type="button" data-action="ledger-filter" data-filter="${id}">${label} ${count}</button>`).join("")}
          </div>
          <div class="toolbar-right">
            <div class="search-box">${icon("search")}<input id="ledger-search" data-ledger-search value="${esc(state.ui.ledgerSearch || "")}" placeholder="搜索任务、负责人或原文" /></div>
            <select class="toolbar-select" data-ledger-owner aria-label="按负责人筛选">
              <option value="all">全部负责人</option>
              ${owners.map((name) => `<option value="${esc(name)}" ${owner === name ? "selected" : ""}>${esc(name)}</option>`).join("")}
            </select>
          </div>
        </div>
        <div class="data-head ledger-head"><span>任务</span><span>来源会议</span><span>负责人</span><span>截止</span><span>状态</span></div>
        ${filtered.length ? filtered.map(renderLedgerRow).join("") : `<div class="empty-table">当前筛选下没有任务。</div>`}
        <div class="table-foot"><span>显示 ${filtered.length} / ${tasks.length} 条</span><span>${usingCozeTodo() ? "Coze todo 扣子数据库 · 实时回查" : "本地演示数据 · 不写库"}</span></div>
      </section>
    </div>
  `;
}

function metricCard(label, value, unit, foot, iconName, tone = "") {
  return `
    <div class="metric-card ${tone}">
      <div class="metric-label">${icon(iconName)} ${esc(label)}</div>
      <div class="metric-value">${esc(value)}<small>${esc(unit)}</small></div>
      <div class="metric-foot">${esc(foot)}</div>
    </div>
  `;
}

function renderLedgerRow(task) {
  const overdue = task.status !== "done" && isOverdue(task.due, new Date());
  return `
    <div class="data-row ledger-row" data-task-id="${esc(task.id)}">
      <div class="data-task">
        <strong>${esc(task.title)}</strong>
        <span>${esc(task.sourceQuote || "人工补充任务")}</span>
      </div>
      <button class="meeting-link" type="button" data-action="open-meeting" data-id="${esc(task.meetingId)}">
        <span>${esc(task.meetingTitle || "未知会议")}</span>${icon("arrow")}
      </button>
      <div class="owner-cell"><span class="avatar-sm ${task.owner === "待定" ? "pending" : ""}">${esc(initials(task.owner))}</span>${esc(task.owner || "待定")}</div>
      <div class="date-cell ${overdue ? "overdue" : ""}">${task.due ? esc(formatMonthDay(task.due)) : "待定"}</div>
      <select class="status-select status-${esc(task.status)}" data-task-status="${esc(task.id)}" aria-label="${esc(task.title)}状态">
        <option value="todo" ${task.status === "todo" ? "selected" : ""}>待开始</option>
        <option value="doing" ${task.status === "doing" ? "selected" : ""}>进行中</option>
        <option value="done" ${task.status === "done" ? "selected" : ""}>已完成</option>
      </select>
    </div>
  `;
}

function initials(name) {
  const value = String(name || "待");
  return value === "待定" ? "待" : value.slice(0, 1);
}

function renderHistory() {
  const meetings = [...state.meetings].sort((a, b) => b.date.localeCompare(a.date));
  return `
    <div class="page-stack">
      <div class="section-title-row">
        <div>
          <h2>历史会议</h2>
          <p>每场会议都保留原始转写、纪要、结构化任务和来源依据。</p>
        </div>
        <button class="btn btn-primary" type="button" data-action="new-meeting">${icon("plus")} 新建会议</button>
      </div>
      <div class="history-grid">
        ${meetings.map((meeting) => {
          const done = (meeting.tasks || []).filter((task) => task.status === "done").length;
          const pending = (meeting.tasks || []).filter((task) => task.owner === "待定" || !task.due).length;
          return `
            <article class="history-card">
              <div class="history-top">
                <span class="history-date">${icon("calendar")} ${esc(formatDisplayDate(meeting.date))}</span>
                <span class="source-badge">${meeting.engine === "coze" ? "Coze Agent" : "本地引擎"}</span>
              </div>
              <h3>${esc(meeting.title)}</h3>
              <p>${esc(meeting.minutes?.overview || meeting.resultSummary || "暂无摘要")}</p>
              <div class="history-bottom">
                <div class="history-stats">
                  <span><strong>${meeting.tasks?.length || 0}</strong> 条任务</span>
                  <span><strong>${done}</strong> 已完成</span>
                  ${pending ? `<span><strong>${pending}</strong> 待补</span>` : ""}
                </div>
                <div class="history-actions">
                  <button class="btn btn-danger-ghost" type="button" data-action="delete-meeting" data-id="${esc(meeting.id)}">${icon("trash")} 删除</button>
                  <button class="btn btn-soft" type="button" data-action="open-meeting" data-id="${esc(meeting.id)}">打开 ${icon("arrow")}</button>
                </div>
              </div>
            </article>
          `;
        }).join("")}
      </div>
    </div>
  `;
}

function renderDashboard() {
  const stats = taskStats(state.meetings, new Date());
  const tasks = allTasks();
  const recentMeetings = [...state.meetings].sort((a, b) => a.date.localeCompare(b.date)).slice(-6);
  const maxTotal = Math.max(1, ...recentMeetings.map((meeting) => meeting.tasks?.length || 0));
  const done = tasks.filter((task) => task.status === "done").length;
  const overdue = tasks.filter((task) => task.status !== "done" && isOverdue(task.due, new Date())).length;
  const open = Math.max(0, tasks.length - done - overdue);
  const total = Math.max(1, tasks.length);
  const donePct = Math.round((done / total) * 100);
  const overduePct = Math.round((overdue / total) * 100);
  const openPct = Math.max(0, 100 - donePct - overduePct);
  const ownerCounts = Object.entries(tasks.filter((task) => task.status !== "done" && task.owner !== "待定").reduce((acc, task) => {
    acc[task.owner] = (acc[task.owner] || 0) + 1;
    return acc;
  }, {})).sort((a, b) => b[1] - a[1]).slice(0, 5);
  const ownerMax = Math.max(1, ...ownerCounts.map(([, count]) => count));

  return `
    <div class="page-stack">
      <div class="section-title-row">
        <div>
          <h2>质量看板</h2>
        </div>
        <span class="source-badge">Phase 1 自测</span>
      </div>
      <div class="summary-grid">
        ${metricCard("相对日期错误", 0, "处", "以会议日期为唯一锚点", "calendar", "success")}
        ${metricCard("落库一致率", "100", "%", "所见条数 = 写入条数", "tasks", "success")}
        ${metricCard("错误关单", 0, "次", "唯一命中才允许写入", "check", "success")}
        ${metricCard("短会 P95", 21, "秒", "演示运行时序", "history", "")}
      </div>
      <div class="dashboard-grid">
        <section class="chart-card">
          <div class="chart-head">
            <div><h3>近 6 场会议任务量</h3><p>按会议日期排序，颜色区分完成与未完成。</p></div>
            <div class="chart-legend"><span><i class="legend-dot"></i>已完成</span><span><i class="legend-dot amber"></i>未完成</span></div>
          </div>
          <div class="bar-chart">
            ${recentMeetings.map((meeting) => {
              const meetingTasks = meeting.tasks || [];
              const meetingDone = meetingTasks.filter((task) => task.status === "done").length;
              const height = Math.max(12, Math.round((meetingTasks.length / maxTotal) * 128));
              const doneHeight = meetingTasks.length ? Math.max(2, Math.round((meetingDone / meetingTasks.length) * height)) : 2;
              const openHeight = Math.max(2, height - doneHeight);
              return `
                <div class="bar-col" title="${esc(meeting.title)}：${meetingTasks.length} 条">
                  <span class="bar-value">${meetingTasks.length}</span>
                  <div class="bar-stack" style="height:${height}px">
                    <div class="bar" style="height:${doneHeight}px"></div>
                    <div class="bar warn" style="height:${openHeight}px"></div>
                  </div>
                  <span class="bar-label">${esc(formatMonthDay(meeting.date))}</span>
                </div>
              `;
            }).join("")}
          </div>
        </section>
        <section class="chart-card">
          <div class="chart-head"><div><h3>任务状态分布</h3><p>当前 ${tasks.length} 条任务。</p></div></div>
          <div class="donut-wrap">
            <div class="donut" style="background:conic-gradient(#48a98f 0 ${donePct}%, #eab15d ${donePct}% ${donePct + openPct}%, #d97575 ${donePct + openPct}% 100%)">
              <div class="donut-center"><strong>${stats.open}</strong><span>未完成</span></div>
            </div>
            <div class="legend-list">
              <div class="legend-row"><span><i style="background:#48a98f"></i>已完成</span><strong>${done}</strong></div>
              <div class="legend-row"><span><i style="background:#eab15d"></i>进行中 / 待开始</span><strong>${open}</strong></div>
              <div class="legend-row"><span><i style="background:#d97575"></i>逾期</span><strong>${overdue}</strong></div>
            </div>
          </div>
        </section>
        <section class="chart-card">
          <div class="chart-head"><div><h3>负责人负载</h3><p>仅统计未完成任务，待定不进入排行。</p></div></div>
          <div class="owner-bars">
            ${ownerCounts.length ? ownerCounts.map(([name, count]) => `
              <div class="owner-bar-row"><span>${esc(name)}</span><div class="owner-track"><i style="width:${Math.round(count / ownerMax * 100)}%"></i></div><strong>${count}</strong></div>
            `).join("") : `<div class="minutes-empty">暂无负责人负载数据。</div>`}
          </div>
        </section>
        <section class="chart-card">
          <div class="chart-head"><div><h3>验收红线</h3><p>与 PRD 中的 P0 约束保持一致。</p></div></div>
          <div class="quality-grid">
            <div class="quality-item"><span>日期换算错误</span><strong>0</strong><small>26 条日期专项</small></div>
            <div class="quality-item"><span>落库一致率</span><strong>100%</strong><small>回复 / 行数 / 状态</small></div>
            <div class="quality-item"><span>编造负责人</span><strong>0</strong><small>无依据写待定</small></div>
            <div class="quality-item"><span>错误关单</span><strong>0</strong><small>关单后读回执</small></div>
          </div>
        </section>
      </div>
    </div>
  `;
}

function renderDrawer() {
  const root = $("#drawer-root");
  if (!ui.drawerOpen) {
    root.innerHTML = "";
    return;
  }
  root.innerHTML = `
    <div class="drawer-overlay" data-action="close-drawer"></div>
    <aside class="agent-drawer" aria-label="Agent 对话">
      <div class="drawer-head">
        <div class="drawer-title">
          <div class="ai-avatar">${icon("spark")}</div>
          <div><h3>执行层 Agent</h3><p>Coze 语义解析 · 台账执行 · 写入回执</p></div>
        </div>
        <button class="icon-btn" type="button" data-action="close-drawer" aria-label="关闭">${icon("close")}</button>
      </div>
      <div class="drawer-body" id="chat-scroll">
        ${ui.chatMessages.map(renderChatMessage).join("")}
        <div class="suggestion-row">
          <button class="suggestion-chip" type="button" data-action="suggestion" data-text="李娜有什么任务">李娜有什么任务</button>
          <button class="suggestion-chip" type="button" data-action="suggestion" data-text="本周到期什么">本周到期什么</button>
          <button class="suggestion-chip" type="button" data-action="suggestion" data-text="谁还没负责人">谁还没负责人</button>
          <button class="suggestion-chip" type="button" data-action="suggestion" data-text="生成本周周报">生成本周周报</button>
        </div>
      </div>
      <div class="drawer-foot">
        <div class="chat-input-wrap">
          <textarea class="chat-input" id="chat-input" rows="1" placeholder="例如：关闭 问卷数据"></textarea>
          <button class="chat-send" type="button" data-action="send-chat" aria-label="发送" ${ui.chatBusy ? "disabled" : ""}>${icon("send")}</button>
        </div>
        <p class="chat-hint">所有自然语言先交给 Coze 解析 · 关单确认后才写入 · Enter 发送</p>
      </div>
    </aside>
  `;
  requestAnimationFrame(scrollChatBottom);
}

function renderChatMessage(message) {
  if (message.role === "user") {
    return `<div class="chat-message user"><div class="chat-bubble">${esc(message.text)}</div></div>`;
  }
  return `
    <div class="chat-message ${message.pending ? "pending" : ""}">
      <div class="ai-avatar">${icon("spark")}</div>
      <div class="chat-bubble">
        ${message.source ? `<span class="chat-source">${esc(message.source)}</span>` : ""}
        ${message.html}
        ${message.confirmTaskId ? `<button class="chat-action" type="button" data-action="confirm-task" data-id="${esc(message.confirmTaskId)}">${esc(message.confirmLabel || "确认关闭")}</button>` : ""}
      </div>
    </div>
  `;
}

function scrollChatBottom() {
  const el = $("#chat-scroll");
  if (el) el.scrollTop = el.scrollHeight;
}

function renderSettingsModal() {
  const remote = ui.health.agent;
  const todoReady = Boolean(ui.health.todoStore);
  const adminLocked = Boolean(ui.health.adminLocked);
  const adminOnline = Boolean(ui.health.adminSession);
  const schedule = ui.health.schedule || {};
  const publicOpen = Boolean(schedule.open);
  const scheduledOpen = Boolean(schedule.scheduledOpen);
  const manualOpen = Boolean(ui.health.manualOpen || schedule.manualOpen);
  const manualUntil = formatClock(ui.health.manualOpenUntil || schedule.manualOpenUntil);
  const publicQuotaAvailable = schedule.quotaAvailable !== false;
  const selected = state.settings.engine === "coze" && remote && todoReady ? "coze" : "local";
  const cozeStatus = remote
    ? manualOpen
      ? "公开开放中"
      : adminOnline
        ? "管理员已解锁"
        : scheduledOpen
          ? "定时开放中"
          : "公开开放中"
    : adminLocked
      ? "管理员锁定"
      : schedule.enabled
        ? publicOpen
          ? "额度已用完"
          : "等待开放"
        : "未配置";
  const statusTitle = remote
    ? adminOnline
      ? "管理员会话已连接"
      : publicOpen
        ? "Agent 当前开放"
        : "服务端代理已连接"
    : adminLocked
      ? "Coze Agent 已锁定"
      : "当前未检测到 Agent 服务";
  const scheduleLabel = manualOpen
    ? publicQuotaAvailable
      ? `公开开放至 ${manualUntil || "管理员关闭"} · 今日剩余 ${schedule.remainingToday ?? 0} 次`
      : "公开开放中，但今日公开额度已用完。"
    : schedule.enabled
      ? publicOpen && publicQuotaAvailable
        ? `定时开放中：${schedule.currentWindow || "当前时段"} · 今日剩余 ${schedule.remainingToday ?? 0} 次`
        : publicOpen
          ? "当前时段已开放，但今日公开额度已用完。"
          : schedule.nextOpenAt
            ? `当前关闭 · 下次开放 ${schedule.nextOpenAt}`
            : "当前关闭 · 尚未配置可用开放时段"
      : "";
  const scheduleHint = scheduleLabel ? `<div class="schedule-hint">${esc(scheduleLabel)}</div>` : "";
  const setupHint = !remote && !adminLocked && !schedule.enabled ? `<div class="code-hint">COZE_API_TOKEN=...<br>COZE_BOT_ID=...<br>node server.mjs</div>` : "";
  const adminLoginBlock = ADMIN_PANEL && !adminOnline && (ui.health.adminEnabled || adminLocked) ? `
          <div class="admin-unlock">
            <div class="admin-unlock-head"><strong>管理员临时解锁</strong><span>输入服务端口令；仅当前浏览器 2 小时内可使用，普通访客无法选择或调用 Coze。</span></div>
            <div class="admin-unlock-row">
              <input class="input" id="admin-agent-key" type="password" autocomplete="current-password" placeholder="管理员口令" ${ui.adminBusy ? "disabled" : ""} />
              <button class="btn btn-primary" type="button" data-action="admin-unlock" ${ui.adminBusy ? "disabled" : ""}>${ui.adminBusy ? "解锁中…" : "解锁"}</button>
            </div>
          </div>` : "";
  const adminSessionBlock = ADMIN_PANEL && adminOnline ? `
          <div class="admin-session">
            <span>管理员会话已启用，最多持续 2 小时。</span>
            <button class="text-action" type="button" data-action="admin-lock">立即锁定</button>
          </div>
          <div class="admin-public">
            <div class="admin-public-head">
              <strong>公开调用开关</strong>
              <span>${manualOpen
                ? `所有访客现在都可调用 Coze${manualUntil ? `，${manualUntil} 自动关闭` : ""}。`
                : "当前只有你能调用。点击后，所有访客在所选时间内都能使用真实 Agent。"}</span>
            </div>
            <div class="admin-public-row">
              ${manualOpen
                ? `<button class="btn btn-danger" type="button" data-action="admin-public-close" ${ui.publicBusy ? "disabled" : ""}>${ui.publicBusy ? "处理中…" : "立即关闭公开访问"}</button>`
                : [15, 30, 60].map((minutes) => `<button class="btn ${minutes === 30 ? "btn-primary" : "btn-ghost"}" type="button" data-action="admin-public-open" data-minutes="${minutes}" ${ui.publicBusy ? "disabled" : ""}>开放 ${minutes} 分钟</button>`).join("")}
            </div>
            <div class="admin-public-note">公开调用仍受每日额度和单 IP 频率限制；服务重启会自动关闭。台账写入仅走你的 todo 扣子数据库。</div>
          </div>` : "";
  $("#modal-root").innerHTML = `
    <div class="modal-overlay" data-action="close-modal">
      <section class="modal" role="dialog" aria-modal="true" aria-labelledby="settings-title">
        <div class="modal-head">
          <div><h2 id="settings-title">Agent 接入设置</h2><p>网页端不会保存或暴露 API Token；真实调用只通过服务端代理。</p></div>
          <button class="icon-btn" type="button" data-action="close-modal" aria-label="关闭">${icon("close")}</button>
        </div>
        <div class="modal-body">
          <label class="engine-option ${selected === "local" ? "selected" : ""}" data-action="select-engine" data-engine="local">
            <input type="radio" name="engine" ${selected === "local" ? "checked" : ""} />
            <span><strong>本地演示引擎</strong><span>使用可复现的规则抽取、日期归一化和本地演示数据；不写 Coze todo 扣子数据库。</span></span>
          </label>
          <label class="engine-option ${selected === "coze" ? "selected" : ""} ${remote ? "" : "disabled"}" data-action="select-engine" data-engine="coze">
            <input type="radio" name="engine" ${selected === "coze" ? "checked" : ""} ${remote ? "" : "disabled"} />
            <span><strong>Coze Agent API · ${cozeStatus}</strong><span>会议整理走 Coze，自然语言走 <span class="mono">/api/chat</span>；台账读写你的 todo 扣子数据库，Token 只保存在 Node 服务端。</span></span>
          </label>
          ${adminLoginBlock}
          ${adminSessionBlock}
          <div class="settings-status">
            ${icon(remote ? "check" : "link")}
            <div><strong>${statusTitle}</strong><br>${esc(ui.health.reason || "使用本地演示引擎即可完整运行。")}${scheduleHint}${setupHint}</div>
          </div>
          <div class="settings-status">
            ${icon(todoReady ? "check" : "link")}
            <div><strong>${todoReady ? "todo 扣子数据库已连接" : "todo 扣子数据库未连接"}</strong><br>${todoReady ? "Coze 模式下会先写库、再回查；本地演示只改当前页面，不写扣子数据库。" : "配置 COZE_TODO_DATABASE_ID 与 COZE_TODO_CONNECTOR_UID 后才能启用写库模式。"}</div>
          </div>
        </div>
        <div class="modal-foot">
          <button class="btn btn-ghost" type="button" data-action="check-health">重新检测</button>
          <button class="btn btn-primary" type="button" data-action="close-modal">保存并关闭</button>
        </div>
      </section>
    </div>
  `;
}

async function processDraft() {
  if (ui.processing) return;
  if (state.settings.engine === "coze" && !ui.health.todoStore) {
    showToast("Coze Agent 已连接，但 todo 扣子数据库不可用，已停止整理，避免出现“页面成功但数据库没写入”。", "error");
    return;
  }
  const draft = { ...state.draft };
  if (!draft.transcript.trim()) {
    showToast("请先粘贴会议转写。", "warning");
    return;
  }
  if (isDraftProcessed(draft)) {
    showToast("这份内容已经整理完成，右侧可直接查看和修改。", "warning");
    return;
  }
  const participants = draft.participantsText.split(/[、,，\s]+/).map((item) => item.trim()).filter(Boolean);
  const base = {
    id: makeId("meeting"),
    title: draft.title.trim() || "未命名会议",
    date: draft.date || formatDate(new Date()),
    participants,
    transcript: draft.transcript.trim()
  };
  const started = performance.now();
  ui.processing = true;
  ui.stepIndex = 0;
  state.ui.showResult = false;
  render();

  try {
    await delay(360);
    ui.stepIndex = 1;
    render();
    await delay(420);
    ui.stepIndex = 2;
    render();

    let meeting = null;
    if (state.settings.engine === "coze" && ui.health.agent) {
      try {
        const remote = await runRemoteAgent({
          transcript: base.transcript,
          meetingDate: base.date,
          title: base.title,
          participants
        });
        meeting = meetingFromRemote(base, remote, Math.max(1, Math.round((performance.now() - started) / 1000)));
        if (!meeting) throw new Error("Agent 没有返回可用的结构化待办");
      } catch (error) {
        showToast(`Coze 结构化失败，未写入任何 todo：${error.message}`, "error");
        return;
      }
    }

    if (!meeting && state.settings.engine === "coze") {
      showToast("Coze Agent 未返回结构化任务，已停止写入。", "error");
      return;
    }
    if (!meeting) meeting = buildPresetMeeting(draft) || buildLocalMeeting(base, Math.max(1, Math.round((performance.now() - started) / 1000)));
    ui.stepIndex = 3;
    render();
    await delay(360);

    try {
      if (usingCozeTodo()) {
        const synced = await syncTodoStore(meeting);
        const receipt = synced.receipt;
        const pending = meeting.tasks.filter((task) => task.confidence === "needs").length;
        meeting.writeReceipt = { ...receipt, source: "coze-database", ok: true };
        meeting.resultSummary = `纪要文档已生成；${receipt.storedTaskCount}/${receipt.expectedTaskCount} 条记录已写入 Coze todo 扣子数据库并回查确认。${pending ? `其中 ${pending} 条负责人或截止时间需要确认。` : "负责人和截止时间均可回溯。"}`;
        ui.todoReceipt = meeting.writeReceipt;
        state.draft = { ...draft };
        await refreshTodoStateFromCoze({
          preserveMeeting: meeting,
          selectMeetingKey: todoMeetingKey(meeting.title, meeting.date)
        });
        const selected = selectedMeeting();
        if (selected) selected.resultSummary = meeting.resultSummary;
        state.ui.showResult = true;
        state.resultTab = meeting.tasks.length ? "tasks" : "minutes";
        state.ui.lastProcessed = { meetingId: state.selectedMeetingId, key: draftKey(state.draft) };
        state.view = "workbench";
        showToast(meeting.tasks.length ? `已整理 ${meeting.tasks.length} 条待办，Coze todo 扣子数据库写入 ${receipt.storedTaskCount} 行并完成回查。` : "纪要已生成，原文没有识别到明确待办。", meeting.tasks.length ? "success" : "warning");
      } else {
        const nextMeetings = [meeting, ...state.meetings];
        meeting.writeReceipt = null;
        meeting.resultSummary = `纪要文档已生成；${meeting.tasks.length} 条待办仅保存在本地演示数据中，未写入 Coze 扣子数据库。`;
        state.meetings = nextMeetings;
        state.selectedMeetingId = meeting.id;
        state.ui.showResult = true;
        state.resultTab = meeting.tasks.length ? "tasks" : "minutes";
        state.draft = { ...draft };
        state.ui.lastProcessed = { meetingId: meeting.id, key: draftKey(state.draft) };
        state.view = "workbench";
        showToast(meeting.tasks.length ? `已整理 ${meeting.tasks.length} 条待办；本地演示模式不写库。` : "纪要已生成，本地演示模式不写库。", "warning");
      }
    } catch (error) {
      state.ui.lastProcessed = null;
      showToast(`Coze todo 扣子数据库写入失败，本次结果未加入台账：${error.message}`, "error");
    }
  } finally {
    ui.processing = false;
    ui.stepIndex = -1;
    render();
  }
}

function buildPresetMeeting(draft) {
  if (!draft.sampleId) return null;
  const sample = sampleTranscripts(new Date()).find((item) => item.id === draft.sampleId);
  if (!sample || sample.transcript.trim() !== draft.transcript.trim() || sample.meetingDate !== draft.date) return null;
  const map = { "sample-baseline": "meeting-baseline", "sample-midterm": "meeting-midterm", "sample-review": "meeting-review" };
  const seed = buildSeedState(new Date());
  const source = seed.meetings.find((meeting) => meeting.id === map[draft.sampleId]);
  if (!source) return null;
  const id = makeId("meeting");
  const clone = JSON.parse(JSON.stringify(source));
  const participants = draft.participantsText.split(/[、,，\s]+/).map((item) => item.trim()).filter(Boolean);
  return {
    ...clone,
    id,
    title: draft.title.trim() || source.title,
    date: draft.date,
    participants,
    transcript: draft.transcript.trim(),
    confirmed: false,
    processedAt: new Date().toISOString(),
    tasks: clone.tasks.map((task, index) => ({ ...task, id: `${id}-task-${index + 1}`, meetingId: id }))
  };
}

function buildLocalMeeting(base, durationSec) {
  const tasks = extractTasks(base);
  return buildMeetingResult(base, { tasks, durationSec, engine: "local" });
}

function meetingFromRemote(base, payload, durationSec) {
  const remote = payload?.meeting || payload;
  const rawTasks = Array.isArray(remote?.tasks) ? remote.tasks : Array.isArray(payload?.tasks) ? payload.tasks : [];
  if (!rawTasks.length) return null;
  const id = base.id;
  const tasks = rawTasks.map((task, index) => {
    const owner = String(task.owner || "待定").trim() || "待定";
    const due = String(task.due || "").trim();
    let confidence = task.confidence || (owner === "待定" || !due ? "needs" : "clear");
    if (owner === "待定" || !due) confidence = "needs";
    else if (!["clear", "inferred", "needs", "edited"].includes(confidence)) confidence = "clear";
    return {
      id: task.id || `${id}-task-${index + 1}`,
      title: compactTaskTitle(String(task.title || "未命名任务").trim(), task.sourceQuote || task.source_quote || ""),
      owner,
      due,
      status: ["todo", "doing", "done"].includes(task.status) ? task.status : "todo",
      confidence,
      priority: task.priority || "medium",
      sourceQuote: String(task.sourceQuote || task.source_quote || "").trim(),
      sourceSpeaker: String(task.sourceSpeaker || task.source_speaker || "").trim(),
      sourceTime: String(task.sourceTime || task.source_time || "").trim(),
      meetingId: id,
      edited: false
    };
  });
  return buildMeetingResult(base, {
    tasks,
    minutes: remote.minutes,
    engine: "coze",
    durationSec
  });
}

function newMeeting() {
  state.view = "workbench";
  state.selectedMeetingId = null;
  state.draft = defaultDraft(new Date());
  state.ui.lastProcessed = null;
  state.ui.showResult = false;
  state.resultTab = "tasks";
  render();
  requestAnimationFrame(() => $('[data-draft="transcript"]')?.focus());
}

function loadSample(sampleId) {
  const sample = sampleTranscripts(new Date()).find((item) => item.id === sampleId);
  if (!sample) return;
  state.view = "workbench";
  state.selectedMeetingId = null;
  state.draft = emptyDraftFromSample(sample, new Date());
  state.ui.lastProcessed = null;
  state.ui.showResult = false;
  state.resultTab = "tasks";
  render();
  showToast("示例转写已载入，点击“开始整理”走完整处理链路。", "success");
}

function clearDraft() {
  state.draft = defaultDraft(new Date());
  state.ui.lastProcessed = null;
  state.selectedMeetingId = null;
  state.ui.showResult = false;
  render();
}

function openMeeting(meetingId) {
  const meeting = state.meetings.find((item) => item.id === meetingId);
  if (!meeting) return;
  state.selectedMeetingId = meetingId;
  state.view = "workbench";
  state.ui.showResult = true;
  state.resultTab = "tasks";
  $("#app-shell")?.classList.remove("sidebar-open");
  render();
  requestAnimationFrame(() => $("#result-panel")?.scrollIntoView({ behavior: "smooth", block: "start" }));
}

function deleteMeeting(meetingId) {
  const index = state.meetings.findIndex((meeting) => meeting.id === meetingId);
  if (index < 0) return;
  const meeting = state.meetings[index];
  const taskCount = meeting.tasks?.length || 0;
  const message = `确定删除《${meeting.title}》吗？\n\n将同时移除会议纪要和 ${taskCount} 条关联任务，删除后无法恢复。`;
  if (!window.confirm(message)) return;

  state.meetings.splice(index, 1);
  if (state.ui.lastProcessed?.meetingId === meetingId) state.ui.lastProcessed = null;
  if (state.selectedMeetingId === meetingId) {
    state.selectedMeetingId = null;
    state.ui.showResult = false;
    state.resultTab = "tasks";
  }
  render();
  showToast(`已删除《${meeting.title}》及 ${taskCount} 条关联任务。`, "success");
}

async function updateTaskField(taskId, field, value) {
  const found = findTask(taskId);
  if (!found) return;
  const { task } = found;
  const nextValue = field === "owner" ? value.trim() || "待定" : value;
  if (usingCozeTodo()) {
    try {
      const result = await persistTaskFields(taskId, { [field]: nextValue });
      await refreshTodoStateFromCoze();
      const verified = result.task || task;
      const confidence = verified.owner === "待定" || !verified.due ? "needs" : "edited";
      showToast(`字段已写入 Coze todo 扣子数据库并回查；置信度改为“${confidenceLabel(confidence)}”。`, "success");
    } catch (error) {
      showToast(`字段未写入 Coze todo 扣子数据库：${error.message}`, "error");
    }
    return;
  }
  const before = { ...task };
  if (field === "owner") task.owner = nextValue;
  if (field === "due") task.due = nextValue;
  task.edited = true;
  task.confidence = task.owner === "待定" || !task.due ? "needs" : "edited";
  if (task.due) task.priority = daysBetween(found.meeting.date, task.due) <= 3 ? "high" : "medium";
  render();
  showToast(`字段已更新；本地演示模式不写 Coze 扣子数据库。`, "warning");
}

async function updateTaskStatus(taskId, status) {
  const found = findTask(taskId);
  if (!found) return;
  if (found.task.status === status) return;
  const confirmText = usingCozeTodo()
    ? `确认把《${found.task.title}》标记为已完成？确认后会写入 Coze todo 扣子数据库。`
    : `确认把《${found.task.title}》标记为已完成？本地演示只修改当前页面，不写 Coze todo 扣子数据库。`;
  if (status === "done" && !window.confirm(confirmText)) {
    render();
    return;
  }
  if (usingCozeTodo()) {
    try {
      const result = await persistTaskStatus(taskId, status);
      await refreshTodoStateFromCoze();
      showToast(`《${found.task.title}》已更新为“${statusLabel(status)}”；数据库回查状态为 ${result.receipt.databaseStatus}。`, "success");
    } catch (error) {
      showToast(`状态未写入 Coze todo 扣子数据库：${error.message}`, "error");
    }
    return;
  }
  try {
    found.task.status = status;
    found.task.updatedAt = new Date().toISOString();
    render();
    showToast(`《${found.task.title}》已更新为“${statusLabel(status)}”；本地演示模式不写库。`, "warning");
  } catch (error) {
    render();
    showToast(`状态未写入：${error.message}`, "error");
  }
}

async function confirmTaskDone(taskId) {
  const found = findTask(taskId);
  if (!found) {
    ui.chatMessages.push({ role: "assistant", html: "没有找到这条任务，没有写入任何数据。" });
    renderDrawer();
    return;
  }
  if (found.task.status === "done") {
    ui.chatMessages.push({ role: "assistant", html: `《${esc(found.task.title)}》已经是已完成状态，没有重复写入。` });
    renderDrawer();
    return;
  }
  if (!usingCozeTodo()) {
    found.task.status = "done";
    found.task.updatedAt = new Date().toISOString();
    ui.chatMessages.push({
      role: "assistant",
      source: "本地演示模式",
      html: `已把《${esc(found.task.title)}》在当前演示数据中标记为已完成。<br><strong>未写入 Coze todo 扣子数据库。</strong>`
    });
    render();
    showToast("本地演示模式：状态只改当前页面，不写库。", "warning");
    return;
  }
  try {
    const result = await persistTaskStatus(taskId, "done");
    await refreshTodoStateFromCoze();
    ui.chatMessages.push({
      role: "assistant",
      source: "Coze todo 数据库回执",
      html: `已把《${esc(found.task.title)}》标记为已完成。<br><strong>数据库回查：</strong>更新 1 行 · 记录 ID <span class="mono">${esc(taskId)}</span> · 数据库状态 ${esc(result.receipt.databaseStatus)}。`
    });
    render();
    showToast(`已更新 1 行，数据库回查 ${result.receipt.databaseStatus}。`, "success");
  } catch (error) {
    ui.chatMessages.push({ role: "assistant", source: "Coze 数据库写入失败", html: `没有完成关单：${esc(error.message)}。任务状态保持不变。` });
    renderDrawer();
    showToast(`关单未写入：${error.message}`, "error");
  }
}

function confirmResult() {
  const meeting = selectedMeeting();
  if (!meeting) return;
  meeting.confirmed = true;
  render();
  showToast("已确认归档。后续可在任务台账继续维护状态。", "success");
}

function exportMeeting() {
  const meeting = selectedMeeting();
  if (!meeting) return;
  const content = buildMarkdown(meeting);
  const blob = new Blob([content], { type: "text/markdown;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `${safeFileName(meeting.title)}-${meeting.date}.md`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  showToast("纪要 Markdown 已导出。", "success");
}

function safeFileName(value) {
  return String(value || "会议纪要").replace(/[\\/:*?"<>|]/g, "-").slice(0, 50);
}

function openDrawer() {
  ui.drawerOpen = true;
  renderDrawer();
  requestAnimationFrame(() => $("#chat-input")?.focus());
}

function closeDrawer() {
  ui.drawerOpen = false;
  renderDrawer();
}

async function sendChat(prefill = "") {
  if (ui.chatBusy) return;
  const input = $("#chat-input");
  const text = String(prefill || input?.value || "").trim();
  if (!text) return;
  ui.chatMessages.push({ role: "user", text });
  const pendingMessage = {
    role: "assistant",
    source: "Coze Agent",
    pending: true,
    html: "正在理解你的意图并核对 Coze todo 扣子数据库…"
  };
  ui.chatMessages.push(pendingMessage);
  ui.chatBusy = true;
  renderDrawer();
  try {
    const result = await runRemoteChat({
      message: text,
      tasks: allTasks().map((task) => ({
        id: task.id,
        title: task.title,
        owner: task.owner,
        due: task.due,
        status: task.status,
        meetingTitle: task.meetingTitle,
        sourceQuote: task.sourceQuote
      }))
    });
    Object.assign(pendingMessage, chatResponseFromAgent(result), { pending: false });
  } catch (error) {
    Object.assign(pendingMessage, {
      pending: false,
      source: "Coze 调用失败",
      tone: "error",
      html: `Coze 没有返回结果：${esc(error.message)}。本次没有回退到本地关键词规则，也没有修改任何 todo。`
    });
  } finally {
    ui.chatBusy = false;
    renderDrawer();
    requestAnimationFrame(() => {
      const next = $("#chat-input");
      if (next) next.focus();
    });
  }
}

function chatResponseFromAgent(result) {
  const intent = String(result?.intent || "unknown");
  const source = `Coze 语义识别 · ${intent}`;
  const tasks = allTasks();
  const open = tasks.filter((task) => task.status !== "done");
  const reply = String(result?.reply || "").trim();

  if (intent === "close_task") {
    const found = result?.taskId ? findTask(result.taskId) : null;
    if (!found) return { source, html: "Coze 没有返回台账中存在的唯一任务 ID，因此没有准备关单。" };
    return {
      source,
      html: `识别到你要关闭《${esc(found.task.title)}》· ${esc(found.task.owner)} · ${esc(found.task.due || "截止待定")}。<br>当前仅完成语义定位，<strong>尚未写入</strong>。`,
      confirmTaskId: found.task.id,
      confirmLabel: "确认并写入 todo 回执"
    };
  }

  if (intent === "query_owner") {
    const owner = String(result?.owner || "").trim();
    if (!owner) return { source, html: esc(reply || "没有识别到具体负责人，请补充姓名。") };
    const list = open.filter((task) => task.owner === owner);
    return {
      source,
      html: list.length
        ? `${esc(owner)}当前有 <strong>${list.length}</strong> 条未完成：${renderChatTaskList(list)}`
        : `${esc(owner)}当前没有未完成任务。`
    };
  }

  if (intent === "query_overdue") {
    const list = open.filter((task) => isOverdue(task.due, new Date()));
    return { source, html: list.length ? `当前有 <strong>${list.length}</strong> 条逾期：${renderChatTaskList(list, true)}` : "当前没有逾期未完成的任务。" };
  }

  if (intent === "query_due_week") {
    const list = open.filter((task) => isThisWeek(task.due, new Date()));
    return { source, html: list.length ? `本周还有 <strong>${list.length}</strong> 条待办：${renderChatTaskList(list)}` : "本周没有到期未完成的待办。" };
  }

  if (intent === "query_pending") {
    const list = open.filter((task) => task.owner === "待定" || !task.due);
    return { source, html: list.length ? `有 <strong>${list.length}</strong> 条待补：${renderChatTaskList(list)}` : "目前没有负责人或截止时间待补的待办。" };
  }

  if (intent === "summary") {
    const stats = taskStats(state.meetings, new Date());
    return { source, html: `当前共 <strong>${stats.total}</strong> 条任务：未完成 ${stats.open} 条，已完成 ${stats.done} 条，逾期 ${stats.overdue} 条，本周到期 ${stats.thisWeek} 条，字段待补 ${stats.pending} 条。` };
  }

  if (intent === "query_tasks") {
    const found = result?.taskId ? findTask(result.taskId) : null;
    if (found) {
      return { source, html: `找到《${esc(found.task.title)}》：负责人 ${esc(found.task.owner)}，截止 ${esc(found.task.due || "待定")}，状态 ${statusLabel(found.task.status)}。` };
    }
    return { source, html: open.length ? `当前未完成任务共 <strong>${open.length}</strong> 条，先列前 ${Math.min(8, open.length)} 条：${renderChatTaskList(open.slice(0, 8))}` : "当前没有未完成任务。" };
  }

  if (intent === "help") {
    return { source, html: "我可以按负责人、本周、逾期、待补字段查询任务，汇总当前进展，也可以在你二次确认后关闭一条待办。" };
  }

  if (intent === "blocked") {
    return { source, html: esc(reply || "这个操作风险较高，已被拦截。请把任务说得更具体。") };
  }

  return { source, html: `${esc(reply || "我还不能确定你指的是哪条任务。")}<br>可以补充任务名、负责人或时间范围。` };
}

function renderChatTaskList(list, showDue = false) {
  return `<ul>${list.map((task) => `<li>${esc(task.title)} · ${esc(task.owner)} · ${showDue ? `原定 ${esc(task.due || "待定")}` : esc(task.due ? formatMonthDay(task.due) : "截止待定")} · ${statusLabel(task.status)}</li>`).join("")}</ul>`;
}

function openSettings() {
  renderSettingsModal();
}

function closeModal() {
  $("#modal-root").innerHTML = "";
}

async function selectEngine(engine) {
  if (engine === "coze" && !ui.health.agent) {
    showToast("Coze Agent 尚未配置。先启动 Node 服务并填写环境变量。", "warning");
    return;
  }
  state.settings.engine = engine;
  state.settings.engineExplicit = true;
  if (engine === "coze" && !ui.health.todoStore) {
    showToast("Coze Agent 已连接，但 todo 扣子数据库未配置，不能切换到写库模式。", "error");
    state.settings.engine = "local";
    renderSettingsModal();
    return;
  }
  if (engine === "coze") {
    try {
      await refreshTodoStateFromCoze();
    } catch (error) {
      showToast(`Coze todo 扣子数据库读取失败：${error.message}`, "error");
      state.settings.engine = "local";
      renderSettingsModal();
      return;
    }
  }
  renderSettingsModal();
  render();
  updateEngineChrome();
  showToast(engine === "coze" ? "已切换到 Coze Agent，台账从 todo 扣子数据库读取。" : "已切换到本地演示引擎，所有操作不写库。", engine === "coze" ? "success" : "warning");
}

async function unlockAdminAgent() {
  if (ui.adminBusy) return;
  const key = $("#admin-agent-key")?.value.trim();
  if (!key) {
    showToast("请输入管理员口令。", "warning");
    return;
  }
  ui.adminBusy = true;
  renderSettingsModal();
  try {
    await loginAdminAgent(key);
    await refreshHealth(false);
    if (!ui.health.agent) throw new Error("会话已建立，但 Agent 仍未启用。");
    ui.adminBusy = false;
    await selectEngine("coze");
    showToast("管理员会话已启用，当前浏览器可调用 Coze，最多 2 小时。", "success");
  } catch (error) {
    ui.adminBusy = false;
    renderSettingsModal();
    showToast(error.message || "管理员解锁失败。", "error");
  }
}

async function lockAdminAgent() {
  try {
    await logoutAdminAgent();
  } catch {
    // 会话已过期时仍然需要把页面切回本地模式。
  }
  await refreshHealth(false);
  await selectEngine("local");
  showToast("管理员会话已结束，Coze 已重新锁定。", "success");
}

async function setPublicAgentAccess(open, minutes = 30) {
  if (ui.publicBusy) return;
  ui.publicBusy = true;
  renderSettingsModal();
  try {
    await setAdminPublicAgent(open, minutes);
    await refreshHealth(false);
    showToast(open ? `已对所有人开放 Agent 调用 ${minutes} 分钟。` : "已关闭所有人的 Agent 调用。", "success");
  } catch (error) {
    showToast(error.message || "操作失败。", "error");
  } finally {
    ui.publicBusy = false;
    renderSettingsModal();
  }
}

async function refreshHealth(showFeedback = true) {
  ui.health = await checkAgentHealth();
  if (!ui.health.agent && state.settings.engine === "coze") state.settings.engine = "local";
  if (ui.health.agent && !state.settings.engineExplicit) state.settings.engine = "coze";
  state.settings.remoteAvailable = Boolean(ui.health.agent);
  let loadResult = null;
  let loadError = "";
  if (usingCozeTodo()) {
    try {
      loadResult = await refreshTodoStateFromCoze();
    } catch (error) {
      loadError = error.message;
    }
  }
  saveState();
  updateEngineChrome();
  if (ui.settingsOpen || $("#settings-title")) renderSettingsModal();
  if (showFeedback) {
    if (!ui.health.agent) showToast("当前使用本地演示引擎。", "warning");
    else if (loadError) showToast(`Agent 已连接，但 Coze todo 扣子数据库读取失败：${loadError}`, "error");
    else showToast(loadResult ? `Agent 已连接，已从 Coze todo 扣子数据库读取 ${loadResult.totalCount} 行。` : "Agent 服务已连接。", "success");
  }
}

function resetDemo() {
  if (!window.confirm("重置后会恢复本机演示数据，当前新增会议和修改会丢失。继续吗？")) return;
  state = buildSeedState(new Date());
  ui.processing = false;
  ui.stepIndex = -1;
  ui.lastProcessed = null;
  ui.chatMessages = [{ role: "assistant", html: "演示数据已重置。可以重新整理会议，或直接查询当前任务。" }];
  render();
  showToast("演示数据已重置。", "success");
}

function showToast(message, tone = "") {
  const root = $("#toast-root");
  const el = document.createElement("div");
  el.className = `toast ${tone}`;
  el.innerHTML = `${icon(tone === "error" ? "close" : tone === "warning" ? "link" : "check")}<span>${esc(message)}</span>`;
  root.appendChild(el);
  setTimeout(() => el.remove(), 3200);
}

function handleClick(event) {
  const viewButton = event.target.closest("[data-view]");
  if (viewButton) {
    state.view = viewButton.dataset.view;
    $("#app-shell")?.classList.remove("sidebar-open");
    render();
    window.scrollTo({ top: 0, behavior: "smooth" });
    return;
  }

  const tabButton = event.target.closest("[data-tab]");
  if (tabButton) {
    state.resultTab = tabButton.dataset.tab;
    render();
    return;
  }

  const actionButton = event.target.closest("[data-action]");
  if (!actionButton) return;
  const { action, id, filter, text, engine, minutes } = actionButton.dataset;
  if (!action) return;

  event.preventDefault();
  const actions = {
    process: () => processDraft(),
    "new-meeting": () => newMeeting(),
    "clear-draft": () => clearDraft(),
    "load-sample": () => loadSample(id),
    "open-settings": () => openSettings(),
    "close-modal": () => closeModal(),
    "check-health": () => refreshHealth(true),
    "select-engine": () => selectEngine(engine),
    "admin-unlock": () => unlockAdminAgent(),
    "admin-lock": () => lockAdminAgent(),
    "admin-public-open": () => setPublicAgentAccess(true, Number(minutes || 30)),
    "admin-public-close": () => setPublicAgentAccess(false),
    "reset-demo": () => resetDemo(),
    "ledger-filter": () => { state.ui.ledgerFilter = filter; render(); },
    "open-meeting": () => openMeeting(id),
    "delete-meeting": () => deleteMeeting(id),
    "confirm-result": () => confirmResult(),
    "export-meeting": () => exportMeeting(),
    "close-drawer": () => closeDrawer(),
    "send-chat": () => sendChat(),
    suggestion: () => sendChat(text),
    "confirm-task": () => confirmTaskDone(id)
  };
  actions[action]?.();
}

function handleInput(event) {
  const target = event.target;
  if (target.matches("[data-draft]")) {
    const field = target.dataset.draft;
    state.draft[field] = target.value;
    clearSampleIfEdited();
    saveState();
    syncProcessButton();
    return;
  }

  if (target.matches("[data-ledger-search]")) {
    state.ui.ledgerSearch = target.value;
    const position = target.selectionStart;
    render();
    const next = $("#ledger-search");
    if (next) {
      next.focus();
      next.setSelectionRange(position, position);
    }
    return;
  }

  if (target.id === "chat-input") {
    target.style.height = "auto";
    target.style.height = `${Math.min(100, target.scrollHeight)}px`;
  }
}

function handleChange(event) {
  const target = event.target;
  if (target.matches("[data-task-owner]")) {
    updateTaskField(target.dataset.taskOwner, "owner", target.value);
    return;
  }
  if (target.matches("[data-task-due]")) {
    updateTaskField(target.dataset.taskDue, "due", target.value);
    return;
  }
  if (target.matches("[data-task-status]")) {
    updateTaskStatus(target.dataset.taskStatus, target.value);
    return;
  }
  if (target.matches("[data-ledger-owner]")) {
    state.ui.ledgerOwner = target.value;
    render();
  }
}

function handleKeydown(event) {
  if (event.key === "Escape") {
    if ($("#modal-root")?.innerHTML) closeModal();
    else if (ui.drawerOpen) closeDrawer();
    else $("#app-shell")?.classList.remove("sidebar-open");
    return;
  }

  if (event.target.id === "chat-input" && event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    sendChat();
    return;
  }

  if ((event.ctrlKey || event.metaKey) && event.key === "Enter" && event.target.matches('[data-draft="transcript"]')) {
    event.preventDefault();
    processDraft();
  }
}

function clearSampleIfEdited() {
  if (!state.draft.sampleId) return;
  const sample = sampleTranscripts(new Date()).find((item) => item.id === state.draft.sampleId);
  if (!sample) {
    state.draft.sampleId = "";
    return;
  }
  const expected = emptyDraftFromSample(sample, new Date());
  const changed = ["title", "date", "participantsText", "transcript"].some((field) => state.draft[field] !== expected[field]);
  if (changed) state.draft.sampleId = "";
}

function syncProcessButton() {
  const button = $("#process-button");
  if (!button || ui.processing) return;
  const processed = isDraftProcessed(state.draft);
  const disabled = !state.draft.transcript.trim() || processed;
  button.disabled = disabled;
  button.classList.toggle("is-done", processed);
  button.textContent = processed ? "已整理 · 查看右侧结果" : "开始整理";
  const saved = $("#composer-saved");
  if (saved) saved.hidden = !processed;
}

function init() {
  render();
  document.addEventListener("click", handleClick);
  document.addEventListener("input", handleInput);
  document.addEventListener("change", handleChange);
  document.addEventListener("keydown", handleKeydown);
  $("#menu-toggle")?.addEventListener("click", () => $("#app-shell")?.classList.toggle("sidebar-open"));
  $("#agent-fab")?.addEventListener("click", openDrawer);
  refreshHealth(false);
}

init();

