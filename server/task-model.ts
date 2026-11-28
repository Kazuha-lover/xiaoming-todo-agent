// 任务的数据模型。
//
// 模板提供的任务接口只保证 id / title / done 三个字段，这里用可选字段扩展出
// 截止时间、优先级、工作量和子任务关系。task-store 使用 z.looseObject 读取，
// 因此新增字段会被原样保留，不需要改动模板的存储实现。

export type Priority = "low" | "medium" | "high";
export type Effort = "small" | "medium" | "large";

export interface Task {
  id: string;
  title: string;
  done: boolean;
  /** ISO 时间字符串，精确到分钟。 */
  dueAt?: string;
  priority?: Priority;
  effort?: Effort;
  /** 子任务指向父任务的 id。 */
  parentId?: string;
  notes?: string;
  createdAt?: string;
  completedAt?: string;
}

export type TaskStatusFilter = "all" | "pending" | "done";
export type DueFilter = "today" | "tomorrow" | "week" | "overdue";

export const priorityLabel: Record<Priority, string> = {
  high: "高优先级",
  medium: "中优先级",
  low: "低优先级",
};

export const effortLabel: Record<Effort, string> = {
  large: "工作量大",
  medium: "工作量中",
  small: "工作量小",
};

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
