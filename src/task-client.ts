import type { Task } from "../shared/task.ts";

export async function fetchTasks(): Promise<Task[]> {
  const response = await fetch("/api/tasks");
  if (!response.ok) throw new Error("读取清单失败");
  const body: unknown = await response.json();
  return Array.isArray(body) ? (body as Task[]) : [];
}

export async function setTaskDone(id: string, done: boolean): Promise<Task> {
  const response = await fetch(`/api/tasks/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ done }),
  });
  const body: unknown = await response.json();
  if (!response.ok || typeof body !== "object" || body === null) throw new Error("更新任务失败");
  return body as Task;
}
