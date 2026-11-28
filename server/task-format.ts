// 把任务渲染成中文对话里好读的形式。

import { effortLabel, priorityLabel, type Task } from "./task-model.ts";
import { toChinaCivil } from "./task-text.ts";

const WEEKDAY_TEXT = ["一", "二", "三", "四", "五", "六", "日"];

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

/** 把 ISO 时间渲染成「明天 15:00」「本周五」「逾期 2 天」这类相对说法。 */
export function formatDue(dueAt: string | undefined, now: Date): string | undefined {
  if (!dueAt) return undefined;
  const due = new Date(dueAt);
  if (Number.isNaN(due.getTime())) return undefined;

  const today = toChinaCivil(now);
  const target = toChinaCivil(due);
  const startOfToday = Date.UTC(today.year, today.month - 1, today.day);
  const startOfTarget = Date.UTC(target.year, target.month - 1, target.day);
  const dayDiff = Math.round((startOfTarget - startOfToday) / 86_400_000);

  let day: string;
  if (dayDiff === 0) day = "今天";
  else if (dayDiff === 1) day = "明天";
  else if (dayDiff === 2) day = "后天";
  else if (dayDiff === 3) day = "大后天";
  else if (dayDiff === -1) day = "昨天";
  else if (dayDiff < 0) day = `逾期 ${-dayDiff} 天`;
  else if (dayDiff > 0 && dayDiff < 7) day = `本周${WEEKDAY_TEXT[target.weekday - 1]}`;
  else if (target.year === today.year) day = `${target.month}月${target.day}日`;
  else day = `${target.year}年${target.month}月${target.day}日`;

  const hasTime = target.hour !== 0 || target.minute !== 0;
  const time = hasTime ? ` ${pad(target.hour)}:${pad(target.minute)}` : "";
  return day + time;
}

export function isOverdue(task: Task, now: Date): boolean {
  if (task.done || !task.dueAt) return false;
  const due = new Date(task.dueAt);
  return !Number.isNaN(due.getTime()) && due.getTime() < now.getTime();
}

export function isDueOn(task: Task, now: Date, offsetDays: number): boolean {
  if (!task.dueAt) return false;
  const today = toChinaCivil(now);
  const target = toChinaCivil(new Date(task.dueAt));
  const dayDiff = Math.round(
    (Date.UTC(target.year, target.month - 1, target.day) -
      Date.UTC(today.year, today.month - 1, today.day)) /
      86_400_000,
  );
  return dayDiff === offsetDays;
}

export function formatTaskLine(task: Task, index: number, now: Date): string {
  const parts: string[] = [];
  if (task.dueAt) {
    const due = formatDue(task.dueAt, now);
    if (due) parts.push(isOverdue(task, now) ? `${due}（已过期）` : due);
  }
  if (task.priority) parts.push(priorityLabel[task.priority]);
  if (task.effort) parts.push(effortLabel[task.effort]);
  if (task.notes) parts.push(task.notes);

  const mark = task.done ? "✅" : "⬜";
  const suffix = parts.length > 0 ? ` ｜ ${parts.join(" · ")}` : "";
  return `${index}. ${mark} ${task.title}${suffix}`;
}

export interface RenderListOptions {
  now: Date;
  /** 已筛选后的任务。 */
  tasks: Task[];
  /** 全部任务，用来算统计与子任务关系。 */
  allTasks: Task[];
  emptyHint?: string;
  title?: string;
}

/** 渲染清单：先列待办，再列已完成，子任务缩进在父任务下面。 */
export function renderTaskList(options: RenderListOptions): string {
  const { now, tasks, allTasks } = options;
  const pending = tasks.filter((task) => !task.done);
  const done = tasks.filter((task) => task.done);
  const pendingTotal = allTasks.filter((task) => !task.done).length;
  const doneTotal = allTasks.filter((task) => task.done).length;

  if (tasks.length === 0) {
    return options.emptyHint ?? "清单还是空的。跟我说「帮我记一下 xxx」就能加一条。";
  }

  const lines: string[] = [];
  const header = options.title ?? "清单";
  const dueToday = pending.filter((task) => isDueOn(task, now, 0)).length;
  const overdue = pending.filter((task) => isOverdue(task, now)).length;
  const notes: string[] = [`待办 ${pendingTotal} 条`];
  if (dueToday > 0) notes.push(`今天到期 ${dueToday} 条`);
  if (overdue > 0) notes.push(`已逾期 ${overdue} 条`);
  notes.push(`已完成 ${doneTotal} 条`);
  lines.push(`📋 ${header}：共 ${allTasks.length} 条（${notes.join(" · ")}）`);

  const byParent = new Map<string, Task[]>();
  for (const task of tasks) {
    if (!task.parentId) continue;
    const siblings = byParent.get(task.parentId) ?? [];
    siblings.push(task);
    byParent.set(task.parentId, siblings);
  }

  let index = 0;
  const order = [...pending, ...done];
  const rendered = new Set<string>();
  for (const task of order) {
    if (task.parentId && tasks.some((item) => item.id === task.parentId)) continue;
    index++;
    lines.push(formatTaskLine(task, index, now));
    rendered.add(task.id);
    for (const child of byParent.get(task.id) ?? []) {
      index++;
      lines.push(`   ↳ ${formatTaskLine(child, index, now).replace(/^\d+\. /, "")}`);
      rendered.add(child.id);
    }
  }
  // 父任务不在当前视图里的孤儿子任务，单独列出。
  for (const task of order) {
    if (rendered.has(task.id)) continue;
    index++;
    lines.push(formatTaskLine(task, index, now));
  }
  return lines.join("\n");
}

/** 完成/删除后的简短确认。 */
export function formatTaskSummary(task: Task, now: Date): string {
  const parts: string[] = [];
  if (task.dueAt) {
    const due = formatDue(task.dueAt, now);
    if (due) parts.push(due);
  }
  if (task.priority) parts.push(priorityLabel[task.priority]);
  if (task.effort) parts.push(effortLabel[task.effort]);
  return parts.length > 0 ? `（${parts.join(" · ")}）` : "";
}

/** 找不到任务时给出候选，方便用户复制。 */
export function renderCandidates(tasks: Task[], now: Date): string {
  if (tasks.length === 0) return "清单里现在没有任务。";
  const pending = tasks.filter((task) => !task.done);
  const pool = pending.length > 0 ? pending : tasks;
  return pool
    .slice(0, 8)
    .map((task, index) => formatTaskLine(task, index + 1, now))
    .join("\n");
}
