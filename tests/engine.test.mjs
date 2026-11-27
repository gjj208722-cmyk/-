import test from "node:test";
import assert from "node:assert/strict";
import { answerQuery, buildMarkdown, buildMeetingResult, compactTaskTitle, extractTasks, formatDate, isNextWeek, isThisWeek, resolveChineseDate } from "../js/engine.js";

const anchor = "2026-10-14";

test("相对日期以会议日期为唯一锚点", () => {
  assert.equal(resolveChineseDate("本周五前给我", anchor).date, "2026-10-16");
  assert.equal(resolveChineseDate("下周三前给我", anchor).date, "2026-10-21");
  assert.equal(resolveChineseDate("这月底前更新完", anchor).date, "2026-10-31");
  assert.equal(resolveChineseDate("下下周一预演", anchor).date, "2026-10-26");
  assert.equal(resolveChineseDate("10 月 27 号", anchor).date, "2026-10-27");
  assert.equal(resolveChineseDate("两周内给我", anchor).date, "2026-10-28");
  assert.equal(resolveChineseDate("大后天", anchor).date, "2026-10-17");
  assert.equal(resolveChineseDate("下下周内", anchor).date, "2026-11-01");
});

test("短会转写可抽取负责人、日期、来源与待定项", () => {
  const meeting = {
    id: "m-test",
    title: "问卷与底图进度会",
    date: anchor,
    participants: ["张伟", "李娜", "王强", "赵敏"],
    transcript: [
      "张伟：今天把后续两周的分工定一下。李娜，问卷数据本周五前给我。",
      "李娜：好，周五前。",
      "张伟：王强，底图下周三前。",
      "王强：可以。",
      "张伟：赵敏，总图这月底前更新完。",
      "赵敏：行。",
      "张伟：公众参与分析谁做？回头再分。"
    ].join("\n")
  };
  const tasks = extractTasks(meeting);
  assert.ok(tasks.length >= 3);
  assert.equal(tasks[0].owner, "李娜");
  assert.equal(tasks[0].due, "2026-10-16");
  assert.match(tasks[0].title, /问卷数据/);
  assert.match(tasks[0].sourceQuote, /李娜，问卷数据/);
  assert.equal(tasks.at(-1).owner, "待定");
  assert.equal(tasks.at(-1).confidence, "needs");
});

test("三件一致所需的数据可以生成导出文档", () => {
  const meeting = buildMeetingResult({
    id: "m-export",
    title: "评审准备",
    date: anchor,
    participants: ["张伟", "李娜"],
    transcript: "张伟：李娜，调研摘要后天给我。\n李娜：好，后天。"
  });
  assert.ok(meeting.tasks.length >= 1);
  const markdown = buildMarkdown(meeting);
  assert.match(markdown, /# 评审准备/);
  assert.match(markdown, /2026-10-16/);
  assert.match(markdown, /来源会议|待办事项/);
});

test("对话查询能唯一命中并给出关单确认", () => {
  const meetings = [{
    id: "m-query",
    title: "测试会议",
    date: anchor,
    participants: ["李娜"],
    tasks: [{
      id: "task-query",
      title: "提交问卷数据",
      owner: "李娜",
      due: "2026-10-16",
      status: "todo",
      confidence: "clear",
      priority: "high",
      sourceQuote: "李娜，问卷数据本周五前给我。",
      sourceSpeaker: "张伟",
      sourceTime: "00:12"
    }]
  }];
  const result = answerQuery("关闭 问卷数据", meetings, new Date("2026-10-14T12:00:00"));
  assert.equal(result.confirmTaskId, "task-query");
  assert.match(result.html, /准备把/);
});

test("日期格式化与会议日期切换", () => {
  assert.equal(formatDate(new Date(2026, 9, 14, 12)), "2026-10-14");
  assert.equal(resolveChineseDate("本周五前", "2026-10-21").date, "2026-10-23");
  assert.equal(isThisWeek("2026-11-27", new Date(2026, 10, 27)), true);
  assert.equal(isThisWeek("2026-11-29", new Date(2026, 10, 27)), true);
  assert.equal(isThisWeek("2026-11-30", new Date(2026, 10, 27)), false);
  assert.equal(isThisWeek("2026-12-02", new Date(2026, 10, 27)), false);
  assert.equal(isNextWeek("2026-11-29", new Date(2026, 10, 27)), false);
  assert.equal(isNextWeek("2026-11-30", new Date(2026, 10, 27)), true);
  assert.equal(isNextWeek("2026-12-06", new Date(2026, 10, 27)), true);
  assert.equal(isNextWeek("2026-12-07", new Date(2026, 10, 27)), false);
});

test("下周呢按自然周返回待办，不按未来7天猜", () => {
  const meetings = [{
    id: "m-next-week",
    title: "下周待办",
    date: "2026-11-27",
    tasks: [
      { id: "t-this", title: "本周任务", owner: "李娜", due: "2026-11-29", status: "todo" },
      { id: "t-next", title: "下周任务", owner: "王强", due: "2026-12-02", status: "todo" },
      { id: "t-later", title: "再下周任务", owner: "赵敏", due: "2026-12-07", status: "todo" }
    ]
  }];
  const result = answerQuery("下周呢", meetings, new Date(2026, 10, 27));
  assert.match(result.html, /11月30日–12月6日/);
  assert.match(result.html, /下周任务/);
  assert.doesNotMatch(result.html, /本周任务|再下周任务/);
});

test("口语化短会能抽出明确分工并生成非空纪要", () => {
  const meeting = {
    id: "m-casual",
    title: "方案修改碰头",
    date: "2026-11-02",
    participants: ["张伟", "李娜", "王强", "赵敏"],
    transcript: [
      "张伟：那个，我们简单碰一下，那个方案的事。",
      "李娜：哪个方案？",
      "张伟：就赵敏那个。",
      "赵敏：我那个还没改完呢。",
      "王强：你不是说昨天给我看吗？",
      "赵敏：我说的是今天。",
      "王强：哦。",
      "李娜：那到底谁改？",
      "张伟：赵敏改，赵敏你那个今天改完发我。",
      "赵敏：行吧。"
    ].join("\n")
  };

  const result = buildMeetingResult(meeting);
  assert.equal(result.tasks.length, 1);
  assert.equal(result.tasks[0].owner, "赵敏");
  assert.equal(result.tasks[0].due, "2026-11-02");
  assert.match(result.tasks[0].title, /方案/);
  assert.match(result.minutes.overview, /1 条待办/);
  assert.ok(result.minutes.conclusions.length >= 1);
});
test("任务标题压缩为动作加对象，原文保持完整", () => {
  assert.equal(compactTaskTitle("提交吧 你手头有现状数据"), "提交现状数据");
  assert.equal(compactTaskTitle("确认版权问题 如果不行 我们换用免费数据"), "确认版权问题");
  assert.equal(compactTaskTitle("汇总中期汇报的 PPT 之前把框架搭出来"), "搭建中期汇报PPT框架");
  assert.equal(compactTaskTitle("接下来定中期汇报的分工。中期汇报是下下周三，也就是 10 月 28 号。"), "确定中期汇报分工");
  assert.equal(compactTaskTitle("提交", "张伟：产业片区的混合比例，你自己再算几版，下周五前给我看看"), "提交产业片区混合比例");
  assert.match(compactTaskTitle("提交统筹 每个人把自己那部分的文字稿 我来汇总", "老师说要交一份 5000 字左右的书面报告"), /^(统筹|汇总)书面报告$/);

  const line = "张伟：李娜你做吧，你手头有现状数据，下周五之前给我。";
  const tasks = extractTasks({
    id: "m-title",
    title: "标题压缩",
    date: anchor,
    participants: ["张伟", "李娜"],
    transcript: line
  });
  assert.equal(tasks[0].title, "提交现状数据");
  assert.equal(tasks[0].sourceQuote, line);
  assert.equal(tasks[0].due, "2026-10-23");

  const conditionLine = "张伟：王强你确认一下版权问题，如果不行，我们换用免费数据。";
  const conditionTasks = extractTasks({
    id: "m-condition",
    title: "条件句",
    date: anchor,
    participants: ["张伟", "王强"],
    transcript: conditionLine
  });
  assert.equal(conditionTasks[0].title, "确认版权问题");
  assert.equal(conditionTasks[0].sourceQuote, conditionLine);
});

test("长句只保留首个完整分工，不把解释和日期带进标题", () => {
  const line = "张伟：接下来定中期汇报的分工。中期汇报是下下周三，也就是 10 月 28 号。谁做？回头再分。";
  const tasks = extractTasks({
    id: "m-long-title",
    title: "长句分工",
    date: anchor,
    participants: ["张伟", "李娜"],
    transcript: line
  });
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].title, "确定中期汇报分工");
  assert.equal(tasks[0].sourceQuote, line);
  assert.ok(tasks[0].title.length <= 24);
});
