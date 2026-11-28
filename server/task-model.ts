// 任务的数据模型。
//
// 模板提供的任务接口只保证 id / title / done 三个字段，这里用可选字段扩展出
// 截止时间、优先级、工作量和子任务关系。task-store 使用 z.looseObject 读取，
// 因此新增字段会被原样保留，不需要改动模板的存储实现。
//
// 类型定义放在 shared/task.ts，前端侧边栏复用同一份，避免前后端各写一套。

export type { Effort, Priority, Task } from "../shared/task.ts";
export { priorityLabel, effortLabel } from "../shared/task.ts";

import type { Effort, Priority } from "../shared/task.ts";

export type TaskStatusFilter = "all" | "pending" | "done";
export type DueFilter = "today" | "tomorrow" | "week" | "overdue";

export function parsePriority(value: string | undefined | null): Priority | undefined {
  if (!value) return undefined;
  const text = value.trim().toLowerCase();
  if (text === "high" || text === "高" || text === "高优先级" || text === "急") return "high";
  if (text === "medium" || text === "中" || text === "中优先级") return "medium";
  if (text === "low" || text === "低" || text === "低优先级") return "low";
  return undefined;
}

export function parseEffort(value: string | undefined | null): Effort | undefined {
  if (!value) return undefined;
  const text = value.trim().toLowerCase();
  if (text === "large" || text === "大" || text === "工作量大") return "large";
  if (text === "medium" || text === "中" || text === "工作量中") return "medium";
  if (text === "small" || text === "小" || text === "工作量小") return "small";
  return undefined;
}
