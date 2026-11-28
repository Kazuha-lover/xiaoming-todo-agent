// 服务端和前端共用的任务类型与文案。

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
