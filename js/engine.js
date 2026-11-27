const WEEKDAYS = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 7, 天: 7 };
const CN_NUM = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };

export function pad(n) {
  return String(n).padStart(2, "0");
}

export function toDate(value = new Date()) {
  if (value instanceof Date) return new Date(value.getFullYear(), value.getMonth(), value.getDate(), 12, 0, 0);
  const text = String(value || "").trim();
  const match = text.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (match) return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 12, 0, 0);
  const parsed = new Date(text);
  return Number.isNaN(parsed.getTime()) ? toDate(new Date()) : new Date(parsed.getFullYear(), parsed.getMonth(), parsed.getDate(), 12, 0, 0);
}

export function formatDate(value) {
  const d = toDate(value);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function formatMonthDay(value) {
  const d = toDate(value);
  return `${d.getMonth() + 1}月${d.getDate()}日`;
}

export function formatDisplayDate(value) {
  const d = toDate(value);
  const weekday = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"][d.getDay()];
  return `${formatDate(d)} / ${weekday}`;
}

export function addDays(value, days) {
  const d = toDate(value);
  d.setDate(d.getDate() + Number(days || 0));
  return d;
}

export function startOfWeek(value) {
  const d = toDate(value);
  const offset = (d.getDay() + 6) % 7;
  return addDays(d, -offset);
}

export function endOfWeek(value) {
  return addDays(startOfWeek(value), 6);
}

export function endOfMonth(value) {
  const d = toDate(value);
  return new Date(d.getFullYear(), d.getMonth() + 1, 0, 12, 0, 0);
}

export function startOfMonth(value) {
  const d = toDate(value);
  return new Date(d.getFullYear(), d.getMonth(), 1, 12, 0, 0);
}

export function daysBetween(from, to) {
  const a = toDate(from).getTime();
  const b = toDate(to).getTime();
  return Math.round((b - a) / 86400000);
}

export function isOverdue(due, today = new Date()) {
  if (!due) return false;
  return daysBetween(today, due) < 0;
}

export function isThisWeek(due, today = new Date()) {
  if (!due) return false;
  const day = toDate(due);
  const start = startOfWeek(today);
  const end = endOfWeek(today);
  return day >= start && day <= end;
}

export function isNextWeek(due, today = new Date()) {
  if (!due) return false;
  const day = toDate(due);
  const start = addDays(startOfWeek(today), 7);
  const end = addDays(start, 6);
  return day >= start && day <= end;
}

export function resolveChineseDate(text, anchorValue = new Date()) {
  const source = String(text || "");
  const anchor = toDate(anchorValue);
  if (!source.trim()) return null;

  if (/今天|今日/.test(source)) return result(addDays(anchor, 0), "今天", false);
  if (/大后天/.test(source)) return result(addDays(anchor, 3), "大后天", false);
  if (/后天/.test(source)) return result(addDays(anchor, 2), "后天", false);
  if (/明天|明日/.test(source)) return result(addDays(anchor, 1), "明天", false);

  let match = source.match(/下下(?:周|星期)([一二三四五六日天])/);
  if (match) {
    const target = addDays(startOfWeek(anchor), 14 + WEEKDAYS[match[1]] - 1);
    return result(target, match[0], false);
  }

  match = source.match(/下(?:周|星期)([一二三四五六日天])/);
  if (match) {
    const target = addDays(startOfWeek(anchor), 7 + WEEKDAYS[match[1]] - 1);
    return result(target, match[0], false);
  }

  match = source.match(/(?:本周|这周|本星期|这星期)([一二三四五六日天])/);
  if (match) {
    const target = addDays(startOfWeek(anchor), WEEKDAYS[match[1]] - 1);
    return result(target, match[0], false);
  }

  match = source.match(/(?:^|[，,。；;\s])(?:周|星期)([一二三四五六日天])/);
  if (match) {
    let target = addDays(startOfWeek(anchor), WEEKDAYS[match[1]] - 1);
    if (target < anchor) target = addDays(target, 7);
    return result(target, match[0].trim(), false);
  }

  if (/下下(?:周|星期)(?:内|之前|前|结束前)?/.test(source)) return result(addDays(endOfWeek(anchor), 14), "下下周内", true);
  if (/下(?:周|星期)(?:内|之前|前|结束前)?/.test(source)) return result(endOfWeek(addDays(anchor, 7)), "下周内", true);
  if (/(?:本周|这周|本星期|这星期)(?:内|之前|前|结束前)?/.test(source)) return result(endOfWeek(anchor), "本周内", true);
  if (/周末/.test(source)) return result(addDays(startOfWeek(anchor), 6), "周末", true);

  match = source.match(/(?:下下个月|下下月)(?:底|末)?/);
  if (match) {
    const d = new Date(anchor.getFullYear(), anchor.getMonth() + 2, 1, 12, 0, 0);
    return result(endOfMonth(d), match[0], true);
  }
  match = source.match(/(?:下个月|下月)(?:底|末)?/);
  if (match) {
    const d = new Date(anchor.getFullYear(), anchor.getMonth() + 1, 1, 12, 0, 0);
    return result(endOfMonth(d), match[0], true);
  }
  match = source.match(/(?:本月|这个月|这月|本月底|月底|月末)(?:底|末|前)?/);
  if (match) return result(endOfMonth(anchor), match[0], true);
  if (/(?:本月初|月初)/.test(source)) return result(startOfMonth(anchor), "月初", true);

  match = source.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]?/);
  if (match) {
    let year = anchor.getFullYear();
    const month = Number(match[1]);
    const day = Number(match[2]);
    if (month + 6 < anchor.getMonth() + 1) year += 1;
    const target = new Date(year, month - 1, day, 12, 0, 0);
    return result(target, match[0], false);
  }

  match = source.match(/([一二两三四五六七八九十\d]+)\s*天(?:内|后|之内)/);
  if (match) {
    const n = Number(match[1]) || CN_NUM[match[1]] || 0;
    if (n > 0) return result(addDays(anchor, n), match[0], false);
  }
  match = source.match(/([一二两三四五六七八九十\d]+)\s*(?:周|星期)(?:内|后|之内)/);
  if (match) {
    const n = Number(match[1]) || CN_NUM[match[1]] || 0;
    if (n > 0) return result(addDays(anchor, n * 7), match[0], false);
  }

  return null;
}

function result(date, matched, inferred) {
  return { date: formatDate(date), matched, inferred, value: toDate(date) };
}

export function parseTranscript(text) {
  const lines = String(text || "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const parsed = [];
  for (const line of lines) {
    const match = line.match(/^([^：:\n]{1,12})[：:]\s*(.+)$/);
    if (match) parsed.push({ speaker: match[1].trim(), content: match[2].trim(), raw: line });
    else parsed.push({ speaker: "", content: line, raw: line });
  }
  return parsed;
}

function cleanTaskTitle(value, context = "") {
  let title = String(value || "")
    .replace(/^(?:请|麻烦|记得|务必|尽快|先|再|你|您)+/, "")
    .replace(/(?:一下|一份|一个|这部分|这块|这件事|任务)$/g, "")
    .replace(/(?:之前|以前|前)$/g, "")
    .replace(/[，,。；;：:！!？?、\s]+$/g, "")
    .replace(/^[，,。；;：:！!？?、\s]+/g, "")
    .trim();

  title = title.replace(/^(?:把|将)/, "");
  if (!title || title.length < 2) return "";

  if (/更新/.test(context) && !/^更新/.test(title)) title = `更新${title}`;
  else if (/补充|补五个|补一批|补/.test(context) && !/^补充/.test(title)) title = `补充${title}`;
  else if (/确认/.test(context) && !/^确认/.test(title)) title = `确认${title}`;
  else if (/对接/.test(context) && !/^对接/.test(title)) title = `对接${title}`;
  else if (/跟进/.test(context) && !/^跟进/.test(title)) title = `跟进${title}`;
  else if (/整理/.test(context) && !/^整理/.test(title)) title = `整理${title}`;
  else if (/给我|发我|交给我|同步给我|发群里/.test(context) && !/^(?:提交|输出|发送|整理|完成|更新|补充|对接|确认|跟进)/.test(title)) {
    title = `提交${title}`;
  }

  return compactTaskTitle(title, context);
}

const TITLE_ACTION_RULES = [
  ["搭建", "搭建"],
  ["汇总", "汇总"],
  ["统筹", "统筹"],
  ["提交", "提交"],
  ["确认", "确认"],
  ["对接", "对接"],
  ["跟进", "跟进"],
  ["更新", "更新"],
  ["修改", "修改"],
  ["整理", "整理"],
  ["补充", "补充"],
  ["确定", "确定"],
  ["完成", "完成"],
  ["输出", "输出"],
  ["准备", "准备"],
  ["撰写", "撰写"],
  ["检查", "检查"],
  ["分析", "分析"],
  ["改", "修改"],
  ["补", "补充"],
  ["写", "撰写"],
  ["跑", "运行"],
  ["做", "完成"],
  ["定", "确定"],
  ["交", "提交"]
];

const TITLE_NOUN_PATTERN = /(书面报告|文字稿|现状数据|中期汇报|框架|PPT|pptx|混合比例|占比|比例|方案|底图|总图|问卷|数据|报告|文档|初稿|摘要|分析|材料|模型|结果|表格|清单|分工|纪要|成果|说明书)/;

function titleObjectFromContext(context) {
  const text = String(context || "")
    .replace(/^[^：:]{1,12}[：:]\s*/, "")
    .replace(/^[\u4e00-\u9fa5]{2,4}[，,]\s*/, "")
    .trim();
  if (!text) return "";
  const first = text.split(/[，,。；;]/).map(cleanTitleText).find(Boolean) || "";
  const candidate = cleanTitleObject(
    first
      .replace(/(?:本周|这周|下周|下下周|今天|明天|后天|大后天|月底|月末|周[一二三四五六日天]|下?周[一二三四五六日天])[^，,。；;]*$/, "")
      .replace(/(?:一|两|三|四|\d+)\s*(?:天|周|个月)(?:内|以内|之前|前)?[^，,。；;]*$/, "")
      .replace(/(?:之前|以前|前|以内|内)\s*(?:给我|发我|交给我|同步给我|看看|看一下)?.*$/, "")
      .replace(/(?:给我|发我|交给我|同步给我|看看|看一下).*$/, "")
  );
  if (!candidate || candidate.length < 2) return "";
  if (TITLE_ACTION_RULES.some(([token]) => token === candidate)) return "";
  return limitTitle(candidate);
}

function limitTitle(value) {
  let title = String(value || "")
    .replace(/\s+/g, "")
    .replace(/[，,。；;：:！!？?、…]+$/g, "")
    .trim();
  if (title.length > 24) title = title.slice(0, 24).replace(/[的和与及]+$/, "");
  return title;
}

function cleanTitleText(value) {
  return String(value || "")
    .replace(/^(?:那|那个|这个|接下来|然后|另外|就是|我们|大家|咱们|你|您|先|再|关于|对于|以及|还有|同时)+/, "")
    .replace(/[吧啊呀呢哈嘛哦]+$/g, "")
    .replace(/[，,。；;：:！!？?、\s]+$/g, "")
    .trim();
}

function cutTitleAtCondition(value) {
  return String(value || "").split(/(?:如果|要是|的话|也就是|因为|但是|不过|否则|不然|同时|另外|然后)/)[0];
}

function cleanTitleObject(value) {
  return cutTitleAtCondition(value)
    .replace(/^(?:一下|一份|一个|这个|那个|你手头有|我手头有|手头有|每个人|自己那部分的|把自己那部分的|那部分的)+/, "")
    .replace(/(?:吧|啊|呀|呢|哈|了|一下|一份|给我|发我|交给我|同步给我|发群里|即可|就行|好吗|可以吗)+$/g, "")
    .replace(/^(?:把|将)/, "")
    .replace(/[，,。；;：:！!？?、\s]+/g, "")
    .replace(/的(?=PPT|pptx|框架|数据|报告|方案|分工|纪要|清单|表格|混合比例|占比|比例|成果|说明书)/g, "")
    .replace(/^[的地得]+/, "")
    .trim();
}

function findTitleAction(clause) {
  let best = null;
  for (const [token, label] of TITLE_ACTION_RULES) {
    const index = clause.indexOf(token);
    if (index < 0) continue;
    if (!best || index < best.index || (index === best.index && token.length > best.token.length)) {
      best = { token, label, index };
    }
  }
  return best;
}

function findStrongTitleAction(text) {
  let best = null;
  for (const [token, label] of TITLE_ACTION_RULES) {
    if (token.length < 2) continue;
    const index = String(text || "").indexOf(token);
    if (index < 0) continue;
    if (!best || index < best.index) best = { token, label, index };
  }
  return best;
}

export function compactTaskTitle(value, context = "") {
  const text = String(value || "")
    .replace(/[，,。；;：:！!？?、…]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return "";

  const composite = text.match(/(汇总|整理|做|写|准备)([^。！？!?]*?)(PPT|ppt|幻灯片|演示文稿)([^。！？!?]*?)之前把([^。！？!?]*?)(搭|做|写|整理)(?:出来|好)/);
  if (composite) {
    const core = cleanTitleObject(`${composite[2]}${composite[3]}${composite[5]}`);
    if (core) return limitTitle(`搭建${core}`);
  }

  const selfAction = text.match(/我来\s*(统筹|汇总|负责|整理|写|做|对接|跟进)/);
  if (selfAction) {
    const labelMap = { 统筹: "统筹", 汇总: "汇总", 负责: "负责", 整理: "整理", 写: "撰写", 做: "完成", 对接: "对接", 跟进: "跟进" };
    const noun = (String(context || "").match(TITLE_NOUN_PATTERN) || [])[0] || "";
    if (noun) return limitTitle(`${labelMap[selfAction[1]] || selfAction[1]}${noun}`);
  }

  const clauses = text.split(/\s+/).map(cleanTitleText).filter(Boolean);
  let best = null;
  for (let i = 0; i < clauses.length; i += 1) {
    const clause = clauses[i];
    const action = findTitleAction(clause);
    if (!action) continue;

    const before = clause.slice(0, action.index);
    const after = clause.slice(action.index + action.token.length);
    let object = /[把将]/.test(before)
      ? before.slice(Math.max(before.lastIndexOf("把"), before.lastIndexOf("将")) + 1)
      : after;
    object = cleanTitleObject(object);
    if (TITLE_ACTION_RULES.some(([token]) => token === object)) object = "";

    if (!object) {
      for (let j = i + 1; j < clauses.length; j += 1) {
        if (findTitleAction(clauses[j])) break;
        const candidate = cleanTitleObject(clauses[j]);
        if (candidate && candidate.length >= 2) {
          object = candidate;
          break;
        }
      }
    }

    const score = (object ? 10 : 0) + (i === 0 ? 2 : 0) + (action.token.length >= 2 ? 1 : 0);
    if (!best || score > best.score) best = { action, object, score };
  }

  if (best) {
    let title = `${best.action.label}${best.object}`;
    if (!best.object && context) {
      const contextualObject = titleObjectFromContext(context);
      if (contextualObject) title += contextualObject;
      else {
        const noun = (String(context).match(TITLE_NOUN_PATTERN) || [])[0] || "";
        if (noun && !title.includes(noun)) title += noun;
      }
    }
    return limitTitle(title);
  }

  let fallback = cutTitleAtCondition(text)
    .replace(/^(?:那|那个|这个|接下来|然后|另外|就是|我们|大家|咱们|你|您|先|再)+/, "")
    .replace(/[，,。；;：:！!？?、\s]+/g, "")
    .replace(/[吧啊呀呢哈嘛哦]+$/g, "")
    .trim();
  if (fallback && text.length >= 12 && context && !findTitleAction(fallback)) {
    const hinted = findStrongTitleAction(context);
    if (hinted) fallback = `${hinted.label}${fallback}`;
  }
  return limitTitle(fallback);
}

function titleFromSegment(segment, due, actionHint = "") {
  let fragment = String(segment || "");
  if (due?.matched) fragment = fragment.replace(due.matched, " ");
  fragment = fragment
    .replace(/(?:之前|以前|前)?(?:给我|发我|交给我|同步给我|一起给我|发群里)/g, " ")
    .replace(/一起|同步|也/g, " ")
    .replace(/(?:更新完|完成|做完|跑完|弄完|好了|即可)/g, " ")
    .replace(/[，,。；;：:！!？?、…]+/g, " ")
    .trim();
  return cleanTaskTitle(fragment, `${actionHint} ${segment}`.trim());
}

function makeTask(meeting, payload) {
  const owner = payload.owner || "待定";
  const due = payload.due || "";
  const inferred = Boolean(payload.inferred);
  const needs = owner === "待定" || !due;
  return {
    id: payload.id || `task-${meeting.id}-${Math.random().toString(36).slice(2, 8)}`,
    title: payload.title,
    owner,
    due,
    status: payload.status || "todo",
    confidence: needs ? "needs" : inferred ? "inferred" : "clear",
    priority: payload.priority || (due && daysBetween(meeting.date, due) <= 3 ? "high" : "medium"),
    sourceQuote: payload.sourceQuote || "",
    sourceSpeaker: payload.sourceSpeaker || "",
    sourceTime: payload.sourceTime || "",
    meetingId: meeting.id,
    edited: Boolean(payload.edited)
  };
}

export function extractTasks(meeting) {
  const parsed = parseTranscript(meeting.transcript);
  const knownNames = new Set([...(meeting.participants || []), ...parsed.map((line) => line.speaker).filter(Boolean)]);
  const tasks = [];
  const seen = new Set();

  const push = (task) => {
    if (!task?.title) return;
    const key = `${task.owner}|${task.title.replace(/\s/g, "")}|${task.due || ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    tasks.push(task);
  };

  parsed.forEach((line, index) => {
    const { speaker, content, raw } = line;
    const sourceQuote = raw;
    const sourceSpeaker = speaker;
    const beforeCount = tasks.length;

    const pendingMatch = content.match(/^(.*?)(?:谁做|谁负责|谁来|谁去|回头再分|回头再说|先记着|待定)/);
    if (pendingMatch && pendingMatch[1].trim().length >= 2 && /谁|回头|待定/.test(content)) {
      const title = cleanTaskTitle(pendingMatch[1].replace(/[，,。；;：:！!？?]+$/, ""), content);
      if (title) {
        push(makeTask(meeting, { title, owner: "待定", due: "", confidence: "needs", sourceQuote, sourceSpeaker, sourceTime: `${String(10 + (index % 2)).padStart(2, "0")}:${String((index * 7) % 60).padStart(2, "0")}` }));
      }
    }

    const directCandidates = [...knownNames]
      .filter((name) => name && name !== speaker)
      .map((name) => {
        const match = content.match(new RegExp(`(?:^|[。！？!?；;\\s])${escapeRegExp(name)}[，,]\\s*`));
        return match ? { name, index: match.index, end: match.index + match[0].length } : null;
      })
      .filter(Boolean)
      .sort((a, b) => a.index - b.index);
    const directName = directCandidates[0];
    if (directName) {
      const body = content.slice(directName.end);
      const parts = body.split(/[，,；;]/).map((part) => part.trim()).filter(Boolean);
      let carryDue = null;
      for (const part of parts) {
        if (/^(?:知道|先记着|回头再分|待定)/.test(part)) continue;
        const due = resolveChineseDate(part, meeting.date);
        if (due) carryDue = due;
        const inheritedDue = !due && carryDue && /一起|同步|也|同时/.test(part) ? carryDue : due;
        const title = titleFromSegment(part, inheritedDue);
        if (!title || title.length < 2 || /^(好|可以|行|知道|明白)/.test(title)) continue;
        push(makeTask(meeting, {
          title,
          owner: directName.name,
          due: inheritedDue?.date || "",
          inferred: Boolean(inheritedDue?.inferred),
          sourceQuote,
          sourceSpeaker,
          sourceTime: `${String(10 + (index % 2)).padStart(2, "0")}:${String((index * 7) % 60).padStart(2, "0")}`
        }));
      }
      if (tasks.length > beforeCount) return;
    }

    const addressPattern = /([\u4e00-\u9fa5]{2,4})你(?:负责|跟进|确认|来|做|看一下|看看|处理|补)(?:一下)?([^。！？!?]*)/;
    const addressed = content.match(addressPattern);
    if (addressed && knownNames.has(addressed[1])) {
      const due = resolveChineseDate(addressed[2], meeting.date);
      const title = titleFromSegment(addressed[2], due, addressed[0].slice(addressed[1].length, addressed[0].length - addressed[2].length));
      if (title) {
        push(makeTask(meeting, {
          title,
          owner: addressed[1],
          due: due?.date || "",
          inferred: true,
          sourceQuote,
          sourceSpeaker,
          sourceTime: `${String(10 + (index % 2)).padStart(2, "0")}:${String((index * 7) % 60).padStart(2, "0")}`
        }));
      }
    }

    const selfMatch = content.match(/(?:我(?:来|负责|去|会)|由我)(?:一下)?([^。！？!?]*?(?:给|发|交|完成|更新|对接|确认|跟进)[^。！？!?]*)/);
    if (selfMatch) {
      const segment = selfMatch[1];
      const due = resolveChineseDate(segment, meeting.date);
      const title = titleFromSegment(segment, due);
      if (title && !/^(?:协调|处理|看看)$/.test(title)) {
        push(makeTask(meeting, { title, owner: speaker || "待定", due: due?.date || "", inferred: true, sourceQuote, sourceSpeaker, sourceTime: `00:${String(index + 1).padStart(2, "0")}` }));
      }
    }

    if (tasks.length === beforeCount) {
      extractLooseTasksForLine(meeting, parsed, index, knownNames, push);
    }
  });

  const assignedTitles = new Set(
    tasks
      .filter((task) => task.owner !== "待定")
      .map((task) => taskTitleKey(task.title))
  );
  return tasks.filter((task) => task.owner !== "待定" || !assignedTitles.has(taskTitleKey(task.title)));
}

const LOOSE_ACTION_LABELS = {
  "改": "修改",
  "修改": "修改",
  "更新": "更新",
  "补": "补充",
  "补充": "补充",
  "整理": "整理",
  "做": "完成",
  "写": "撰写",
  "跑": "运行",
  "准备": "准备",
  "提交": "提交",
  "输出": "输出",
  "确认": "确认",
  "对接": "对接",
  "跟进": "跟进",
  "处理": "处理"
};

const LOOSE_NOUN_PATTERN = /([\u4e00-\u9fa5A-Za-z0-9]{0,8}(?:方案|记录|底图|总图|数据|报告|文档|初稿|摘要|分析|问卷|材料|模型|结果|PPT|表格|清单|图))/;

function cleanLooseNoun(value) {
  return String(value || "")
    .replace(/^(?:那个|这个|哪个|什么|就|关于|对于|把|将|我的|你的|他的|她的)+/, "")
    .trim();
}

function extractLooseNoun(text) {
  const match = String(text || "").match(LOOSE_NOUN_PATTERN);
  return match ? cleanLooseNoun(match[1]) : "";
}

function recentContextNoun(parsed, index) {
  for (let i = index - 1; i >= Math.max(0, index - 20); i -= 1) {
    const match = String(parsed[i]?.content || "").match(LOOSE_NOUN_PATTERN);
    if (match) return cleanLooseNoun(match[1]);
  }
  return "";
}

function looseTaskTitle(action, noun) {
  const label = LOOSE_ACTION_LABELS[action] || action;
  return noun ? `${label}${noun}` : `${label}事项`;
}

function taskTitleKey(title) {
  return String(title || "").replace(/[\s，,。；;：:！!？?、]/g, "").trim();
}

function extractLooseTasksForLine(meeting, parsed, index, knownNames, push) {
  const { content, raw, speaker } = parsed[index];
  const sourceTime = `${String(10 + (index % 2)).padStart(2, "0")}:${String((index * 7) % 60).padStart(2, "0")}`;
  const contextNoun = recentContextNoun(parsed, index);

  const pending = content.match(/谁(改|修改|更新|补充|补|整理|做|写|负责|跟进|确认|处理|准备|提交|输出)/);
  if (pending) {
    const noun = extractLooseNoun(content) || contextNoun;
    push(makeTask(meeting, {
      title: looseTaskTitle(pending[1], noun),
      owner: "待定",
      due: "",
      confidence: "needs",
      sourceQuote: raw,
      sourceSpeaker: speaker,
      sourceTime
    }));
    return;
  }

  const segments = content.split(/[，,。；;]/).map((part) => part.trim()).filter(Boolean);
  const candidates = [];
  for (const segment of segments) {
    for (const name of knownNames) {
      if (!segment.startsWith(name)) continue;
      let rest = segment.slice(name.length).trim();
      rest = rest
        .replace(/^(?:你|您)(?:那个|你的|这边|那边)?/, "")
        .replace(/^(?:那个|你的)/, "")
        .trim();
      if (!rest) continue;
      if (/^(?:好|行|可以|知道|明白|收到|嗯|哦|对|没问题|我|我们)/.test(rest)) continue;
      if (/还没|没改|没做|没弄|没有|不清楚/.test(rest)) continue;
      if (/[?？]/.test(rest)) continue;
      const action = rest.match(/(改|修改|更新|补充|补|整理|做|写|跑|准备|提交|输出|确认|对接|跟进|处理)/);
      if (!action) continue;
      const due = resolveChineseDate(rest, meeting.date);
      const noun = extractLooseNoun(rest) || contextNoun;
      const title = looseTaskTitle(action[1], noun);
      let score = 0;
      if (due) score += 6;
      if (/发我|给我|交给我|提交|输出|同步/.test(rest)) score += 3;
      if (noun) score += 2;
      if (rest.length >= 4) score += 1;
      candidates.push({ title, due, score, owner: name });
    }
  }

  if (!candidates.length) return;
  const best = candidates.sort((a, b) => b.score - a.score)[0];
  push(makeTask(meeting, {
    title: best.title,
    owner: best.owner,
    due: best.due?.date || "",
    inferred: Boolean(best.due?.inferred),
    sourceQuote: raw,
    sourceSpeaker: speaker,
    sourceTime
  }));
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function buildMinutes(meeting, tasks = []) {
  const parsed = parseTranscript(meeting.transcript);
  const sentences = parsed.map((line) => line.content);
  const decisions = sentences.filter((line) => /决定|拍板|确定|通过|互斥|叠加|沿用|统一/.test(line)).slice(0, 5);
  const risks = sentences.filter((line) => /风险|担心|压力|来不及|不够|延期|投诉|时间紧/.test(line)).slice(0, 4);
  const unresolved = sentences.filter((line) => /待定|回头|再分|再定|还没|没有明确|看情况/.test(line)).slice(0, 4);
  const pending = tasks.filter((task) => task.owner === "待定" || !task.due).length;
  return {
    overview: `${meeting.title}围绕当前进度、分工与后续节点展开。系统从转写中提取 ${tasks.length} 条待办，其中 ${pending} 条需要人工补齐负责人或截止时间。`,
    conclusions: decisions.length ? decisions : ["本次会议已形成可执行待办，详见结构化任务清单。"],
    risks: risks.length ? risks : ["未从原文识别到明确风险表述。"],
    unresolved: unresolved.length ? unresolved : ["原文未识别到悬而未决事项。"],
    tasks
  };
}

export function buildMeetingResult(meeting, options = {}) {
  const tasks = options.tasks || extractTasks(meeting);
  const minutes = options.minutes || buildMinutes(meeting, tasks);
  const needs = tasks.filter((task) => task.confidence === "needs").length;
  return {
    ...meeting,
    tasks,
    minutes,
    confirmed: Boolean(options.confirmed),
    engine: options.engine || "local",
    durationSec: options.durationSec ?? 3,
    processedAt: options.processedAt || new Date().toISOString(),
    resultSummary: needs
      ? `纪要文档已生成；${tasks.length - needs} 条记录已写入台账，其中 ${needs} 个负责人或截止时间需要确认。`
      : `纪要文档已生成；${tasks.length} 条记录已写入台账，负责人和截止时间均可回溯。`
  };
}

export function buildMarkdown(meeting) {
  const lines = [];
  lines.push(`# ${meeting.title}`);
  lines.push("");
  lines.push(`- 会议日期：${formatDate(meeting.date)}`);
  lines.push(`- 参会人：${(meeting.participants || []).join("、") || "未填写"}`);
  lines.push(`- 生成方式：${meeting.engine === "coze" ? "Coze Agent" : "本地演示引擎"}`);
  lines.push("");
  lines.push("## 会议摘要");
  lines.push("");
  lines.push(meeting.minutes?.overview || meeting.resultSummary || "暂无摘要。");
  lines.push("");
  lines.push("## 关键结论");
  (meeting.minutes?.conclusions || []).forEach((item) => lines.push(`- ${item}`));
  lines.push("");
  lines.push("## 待办事项");
  lines.push("");
  lines.push("| 事项 | 负责人 | 截止时间 | 状态 | 依据 |");
  lines.push("| --- | --- | --- | --- | --- |");
  (meeting.tasks || []).forEach((task) => {
    lines.push(`| ${task.title} | ${task.owner} | ${task.due || "待定"} | ${statusLabel(task.status)} | ${String(task.sourceQuote || "").replace(/\|/g, "｜")} |`);
  });
  lines.push("");
  lines.push("## 风险与待定");
  (meeting.minutes?.risks || []).forEach((item) => lines.push(`- 风险：${item}`));
  (meeting.minutes?.unresolved || []).forEach((item) => lines.push(`- 待定：${item}`));
  lines.push("");
  lines.push(`> 本文由会议行动助手根据原始转写整理。相对日期以 ${formatDate(meeting.date)} 为唯一锚点。`);
  return lines.join("\n");
}

export function statusLabel(status) {
  return { todo: "待开始", doing: "进行中", done: "已完成" }[status] || "待开始";
}

export function confidenceLabel(confidence) {
  return { clear: "明确", inferred: "推断", needs: "需补", edited: "人工确认" }[confidence] || "明确";
}

export function flattenTasks(meetings) {
  return (meetings || []).flatMap((meeting) => (meeting.tasks || []).map((task) => ({ ...task, meetingTitle: meeting.title, meetingDate: meeting.date })));
}

export function taskStats(meetings, today = new Date()) {
  const tasks = flattenTasks(meetings);
  return {
    total: tasks.length,
    open: tasks.filter((task) => task.status !== "done").length,
    done: tasks.filter((task) => task.status === "done").length,
    overdue: tasks.filter((task) => task.status !== "done" && isOverdue(task.due, today)).length,
    thisWeek: tasks.filter((task) => task.status !== "done" && isThisWeek(task.due, today)).length,
    pending: tasks.filter((task) => task.owner === "待定" || !task.due).length,
    high: tasks.filter((task) => task.status !== "done" && task.priority === "high").length
  };
}

export function answerQuery(query, meetings, today = new Date()) {
  const text = String(query || "").trim();
  const tasks = flattenTasks(meetings);
  const open = tasks.filter((task) => task.status !== "done");
  if (!text) return { html: "可以问我：谁有哪些任务、本周到期什么、谁还没负责人，或直接说“关闭 问卷数据”。" };

  if (/(帮助|能做什么|怎么用)/.test(text)) {
    return {
      html: "我能做四件事：<ul><li>按负责人查询未完成任务</li><li>查看本周到期、逾期或待补字段</li><li>关闭唯一命中的待办并读回执</li><li>汇总当前任务状态</li></ul>"
    };
  }

  if (/(关闭|关掉|完成|标记为已完成|标记完成)/.test(text)) {
    let keyword = text
      .replace(/^(?:请|帮我|麻烦)?\s*/, "")
      .replace(/^(?:把|将)\s*/, "")
      .replace(/^(?:关闭|关掉|完成|标记为已完成|标记完成)\s*/, "")
      .replace(/(?:标记为|设为|改成)?\s*(?:已完成|完成|关掉|关闭)$/g, "")
      .replace(/[“”"'《》\s]/g, "")
      .trim();
    if (/^(?:所有|全部|这些|那些)$/.test(keyword)) {
      return { html: "批量关单属于高风险操作。当前版本只允许一次关闭一条，请说出具体任务名。" };
    }
    if (!keyword) return { html: "请告诉我要关闭哪条待办，例如“关闭 问卷数据”。" };
    const matches = open.filter((task) => task.title.includes(keyword) || task.owner.includes(keyword) || (task.meetingTitle || "").includes(keyword));
    if (matches.length === 0) return { html: `没有找到与“${escapeHtml(keyword)}”匹配的未完成待办。` };
    if (matches.length > 1) {
      return { html: `“${escapeHtml(keyword)}”匹配到 ${matches.length} 条，请说得更具体：<ul>${matches.slice(0, 5).map((task) => `<li>${escapeHtml(task.title)} · ${escapeHtml(task.owner)} · ${escapeHtml(task.due || "待定")}</li>`).join("")}</ul>` };
    }
    return {
      html: `准备把《${escapeHtml(matches[0].title)}》标记为已完成。`,
      confirmTaskId: matches[0].id,
      confirmLabel: "确认关闭并读回执"
    };
  }

  if (/(本周|这周)/.test(text) && /(到期|任务|截止|哪些|什么|事情|待办|安排|呢)/.test(text)) {
    const list = open.filter((task) => isThisWeek(task.due, today));
    return { html: list.length ? `本周还有 <strong>${list.length}</strong> 条待办：<ul>${list.map((task) => `<li>${escapeHtml(task.title)} · ${escapeHtml(task.owner)} · ${formatMonthDay(task.due)}</li>`).join("")}</ul>` : "本周没有到期未完成的待办。" };
  }

  if (/(下周|下星期|下个星期)/.test(text) && /(到期|任务|截止|哪些|什么|事情|待办|安排|呢)/.test(text)) {
    const list = open.filter((task) => isNextWeek(task.due, today));
    const start = addDays(startOfWeek(today), 7);
    const end = addDays(start, 6);
    return { html: list.length ? `下周（${formatMonthDay(start)}–${formatMonthDay(end)}）有 <strong>${list.length}</strong> 条待办：<ul>${list.map((task) => `<li>${escapeHtml(task.title)} · ${escapeHtml(task.owner)} · ${formatMonthDay(task.due)}</li>`).join("")}</ul>` : `下周（${formatMonthDay(start)}–${formatMonthDay(end)}）没有到期未完成的待办。` };
  }

  if (/(逾期|过期|超期)/.test(text)) {
    const list = open.filter((task) => isOverdue(task.due, today));
    return { html: list.length ? `当前有 <strong>${list.length}</strong> 条逾期：<ul>${list.map((task) => `<li>${escapeHtml(task.title)} · ${escapeHtml(task.owner)} · 原定 ${escapeHtml(task.due)}</li>`).join("")}</ul>` : "当前没有逾期未完成的任务。" };
  }

  if (/(谁.*负责人|待定|没.*人|缺.*人)/.test(text)) {
    const list = open.filter((task) => task.owner === "待定" || !task.due);
    return { html: list.length ? `有 <strong>${list.length}</strong> 条待补：<ul>${list.map((task) => `<li>${escapeHtml(task.title)} · ${task.owner === "待定" ? "负责人待定" : escapeHtml(task.owner)} · ${task.due ? escapeHtml(task.due) : "截止待定"}</li>`).join("")}</ul>` : "目前没有负责人或截止时间待补的待办。" };
  }

  if (/(周报|总结|概览|状态)/.test(text)) {
    const stats = taskStats(meetings, today);
    return { html: `当前共 <strong>${stats.total}</strong> 条任务：未完成 ${stats.open} 条，已完成 ${stats.done} 条，逾期 ${stats.overdue} 条，本周到期 ${stats.thisWeek} 条，字段待补 ${stats.pending} 条。` };
  }

  const owners = [...new Set(tasks.map((task) => task.owner).filter((owner) => owner && owner !== "待定"))];
  const owner = owners.find((name) => text.includes(name));
  if (owner) {
    const list = open.filter((task) => task.owner === owner);
    if (list.length) {
      return { html: `${escapeHtml(owner)}当前有 <strong>${list.length}</strong> 条未完成：<ul>${list.map((task) => `<li>${escapeHtml(task.title)} · ${task.due ? formatMonthDay(task.due) : "截止待定"} · ${statusLabel(task.status)}</li>`).join("")}</ul>` };
    }
    return `${escapeHtml(owner)}当前没有未完成任务。`;
  }

  const direct = open.filter((task) => task.title.includes(text) || text.includes(task.title));
  if (direct.length === 1) {
    const task = direct[0];
    return { html: `找到《${escapeHtml(task.title)}》：负责人 ${escapeHtml(task.owner)}，截止 ${task.due || "待定"}，状态 ${statusLabel(task.status)}。` };
  }

  return { html: "我还不能确定你指的是哪条任务。试试“李娜有什么任务”“本周到期什么”“谁还没负责人”，或直接说“关闭 问卷数据”。" };
}

function escapeHtml(value) {
  return String(value || "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;" }[char]));
}

export function makeId(prefix = "m") {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}
