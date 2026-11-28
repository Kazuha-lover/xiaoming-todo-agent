import { useEffect, useState } from "react";
import { priorityLabel, type Task } from "../shared/task.ts";

const WEEKDAY = ["一", "二", "三", "四", "五", "六", "日"];

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

/** 侧边栏里的截止时间：今天 / 明天 / 本周五 / 10月8日，再带钟点。 */
function formatDue(
  dueAt: string | undefined,
  now: Date,
): { text: string; overdue: boolean } | undefined {
  if (!dueAt) return undefined;
  const due = new Date(dueAt);
  if (Number.isNaN(due.getTime())) return undefined;

  const startOfDay = (value: Date) =>
    Date.UTC(value.getFullYear(), value.getMonth(), value.getDate());
  const days = Math.round((startOfDay(due) - startOfDay(now)) / 86_400_000);
  let text: string;
  if (days === 0) text = "今天";
  else if (days === 1) text = "明天";
  else if (days === 2) text = "后天";
  else if (days < 0) text = `逾期 ${-days} 天`;
  else if (days < 7) text = `本周${WEEKDAY[(due.getDay() + 6) % 7]}`;
  else text = `${due.getMonth() + 1}月${due.getDate()}日`;

  if (due.getHours() !== 0 || due.getMinutes() !== 0) {
    text += ` ${pad(due.getHours())}:${pad(due.getMinutes())}`;
  }
  return { text, overdue: days < 0 };
}

interface TaskPanelProps {
  tasks: Task[];
  loading: boolean;
  onToggle: (task: Task) => void;
  onRefresh: () => void;
}

export function TaskPanel({ tasks, loading, onToggle, onRefresh }: TaskPanelProps) {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 60_000);
    return () => clearInterval(timer);
  }, []);

  const pending = tasks.filter((task) => !task.done);
  const done = tasks.filter((task) => task.done);
  const dueToday = pending.filter((task) =>
    formatDue(task.dueAt, now)?.text.startsWith("今天"),
  ).length;

  function renderItem(task: Task) {
    const due = formatDue(task.dueAt, now);
    return (
      <li key={task.id} className={`task ${task.done ? "task--done" : ""}`}>
        <button
          type="button"
          className="task__check"
          aria-label={
            task.done ? `把「${task.title}」重新标记为待办` : `把「${task.title}」标记为完成`
          }
          aria-pressed={task.done}
          onClick={() => onToggle(task)}
        >
          <span className="task__box" aria-hidden="true" />
        </button>
        <div className="task__body">
          <span className="task__title">{task.title}</span>
          <span className="task__meta">
            {task.parentId && <span className="task__tag">子任务</span>}
            {task.priority === "high" && (
              <span className="task__tag task__tag--high">{priorityLabel.high}</span>
            )}
            {task.priority === "low" && <span className="task__tag">{priorityLabel.low}</span>}
            {due && (
              <span className={`task__due ${due.overdue ? "task__due--overdue" : ""}`}>
                {due.text}
              </span>
            )}
          </span>
        </div>
      </li>
    );
  }

  return (
    <aside className="panel" aria-label="任务清单">
      <header className="panel__header">
        <div>
          <h2>清单</h2>
          <p>
            待办 {pending.length} 条{dueToday > 0 && ` · 今天到期 ${dueToday} 条`}
            {done.length > 0 && ` · 已完成 ${done.length} 条`}
          </p>
        </div>
        <button type="button" className="panel__refresh" onClick={onRefresh} disabled={loading}>
          {loading ? "刷新中…" : "刷新"}
        </button>
      </header>

      {tasks.length === 0 ? (
        <p className="panel__empty">还没有任务。在左边跟小明说「帮我记一下买牛奶」试试。</p>
      ) : (
        <>
          {pending.length > 0 && <ul className="task-list">{pending.map(renderItem)}</ul>}
          {done.length > 0 && (
            <>
              <p className="panel__section">已完成</p>
              <ul className="task-list task-list--done">{done.slice(0, 30).map(renderItem)}</ul>
            </>
          )}
        </>
      )}
      <p className="panel__hint">点左边的方框可以直接标记完成或恢复待办。</p>
    </aside>
  );
}
