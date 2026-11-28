// 智能体的「手」：所有对任务清单的读写都经过这里。
//
// 规则解析（nlu.ts）和模型工具调用（agent.ts）共用同一套执行函数，
// 保证两条路径的行为、文案和边界处理完全一致。

import { renderCandidates, renderTaskList, formatDue, isDueOn, isOverdue } from "./task-format.ts";
import {
  parseEffort,
  parsePriority,
  type DueFilter,
  type Task,
  type TaskStatusFilter,
} from "./task-model.ts";
import {
  matchTasks,
  normalize,
  parseOrdinal,
  rankTasks,
  similarity,
  MATCH_THRESHOLD,
} from "./task-text.ts";
import type { TaskStore } from "./task-store.ts";

export interface ToolOutcome {
  ok: boolean;
  reply: string;
}

export interface ListTasksInput {
  status?: TaskStatusFilter;
  due?: DueFilter;
}

export interface CreateTaskInput {
  title: string;
  dueAt?: string;
  priority?: string;
  effort?: string;
  parent?: string;
  notes?: string;
}

export interface BulkInput {
  titles?: string[];
  all?: boolean;
}

export interface UpdateTaskInput {
  title: string;
  newTitle?: string;
  dueAt?: string | null;
  priority?: string | null;
  effort?: string | null;
  done?: boolean;
}

export interface TaskTools {
  listTasks(input?: ListTasksInput): ToolOutcome;
  createTask(input: CreateTaskInput): ToolOutcome;
  completeTask(input: BulkInput): ToolOutcome;
  deleteTask(input: BulkInput): ToolOutcome;
  updateTask(input: UpdateTaskInput): ToolOutcome;
  summary(): ToolOutcome;
  undo(): ToolOutcome;
  run(name: string, args: Record<string, unknown>): ToolOutcome;
}

const MAX_TITLE_LENGTH = 200;

// 模板的 TaskStore 只声明 title / done 两个可更新字段；运行时是 Object.assign，
// 扩展字段同样会被写进 JSON。这里用一个窄化的类型声明，避免改动模板实现。
type WritableStore = TaskStore & {
  update(id: string, changes: Record<string, unknown>): Task | undefined;
};

function asWritable(store: TaskStore): WritableStore {
  return store as unknown as WritableStore;
}

function childrenOf(tasks: Task[], id: string): Task[] {
  return tasks.filter((task) => task.parentId === id);
}

export function createTaskTools(store: TaskStore, clock: () => Date = () => new Date()): TaskTools {
  const writable = asWritable(store);
  const undoStack: Array<{ label: string; run: () => void }> = [];

  function remember(label: string, run: () => void) {
    undoStack.push({ label, run });
    if (undoStack.length > 10) undoStack.shift();
  }

  function applyExtras(id: string, extras: Record<string, unknown>): Task | undefined {
    const clean: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(extras)) {
      if (value === undefined || value === null || value === "") continue;
      clean[key] = value;
    }
    if (Object.keys(clean).length === 0)
      return store.list().find((task) => task.id === id) as Task | undefined;
    return writable.update(id, clean);
  }

  function resolvedOne(
    pool: Task[],
    query: string,
    notFoundHint: string,
  ): { task?: Task; message?: string } {
    // 「第一条 xxx」：先按序号取，再校验标题片段。
    const ordinal = parseOrdinal(query);
    if (ordinal) {
      const ranked = rankTasks(pool, ordinal.rest);
      const target = ranked[ordinal.index - 1];
      if (!target) {
        return { message: `现在只有 ${pool.length} 条任务，「第${ordinal.index}条」超出了范围。` };
      }
      if (ordinal.rest && similarity(target.title, ordinal.rest) < MATCH_THRESHOLD) {
        return {
          message: `第${ordinal.index}条和「${ordinal.rest}」对不上，当前是「${target.title}」。`,
        };
      }
      return { task: target };
    }

    const { matches, matched, ambiguous } = matchTasks(pool, query);
    if (!matched) {
      return {
        message: `没找到和「${query}」对得上的任务。${notFoundHint}${renderCandidates(pool, clock())}`,
      };
    }
    if (ambiguous) {
      const candidates = matches
        .slice(0, 3)
        .map((task, index) => `${index + 1}. ${task.title}`)
        .join("\n");
      return { message: `「${query}」能对上好几条，你想操作哪一条？\n${candidates}` };
    }
    return { task: matches[0] };
  }

  function listTasks(input: ListTasksInput = {}): ToolOutcome {
    const now = clock();
    const tasks = store.list() as Task[];
    const status = input.status ?? "all";
    const due = input.due;

    let filtered = tasks.filter((task) => {
      if (status === "pending") return !task.done;
      if (status === "done") return task.done;
      return true;
    });

    let title = "清单";
    if (due === "today") {
      filtered = filtered.filter((task) => !task.done && isDueOn(task, now, 0));
      title = "今天到期的任务";
    } else if (due === "tomorrow") {
      filtered = filtered.filter((task) => !task.done && isDueOn(task, now, 1));
      title = "明天到期的任务";
    } else if (due === "overdue") {
      filtered = filtered.filter((task) => isOverdue(task, now));
      title = "已逾期的任务";
    } else if (due === "week") {
      filtered = filtered.filter(
        (task) => !task.done && [0, 1, 2, 3, 4, 5, 6].some((offset) => isDueOn(task, now, offset)),
      );
      title = "未来一周的任务";
    }

    const emptyHints: Record<string, string> = {
      today: "今天没有到期的任务，可以歇一会儿。",
      tomorrow: "明天没有到期的任务。",
      overdue: "没有逾期的任务，状态不错。",
      week: "未来一周没有安排。",
      done: "还没有完成过的任务。",
      pending: "待办清空了，全部做完了。",
    };

    return {
      ok: true,
      reply: renderTaskList({
        now,
        tasks: filtered,
        allTasks: tasks,
        title,
        emptyHint: input.due ? emptyHints[input.due] : emptyHints[status],
      }),
    };
  }

  function createTask(input: CreateTaskInput): ToolOutcome {
    const title = input.title.trim();
    if (title.length === 0) return { ok: false, reply: "任务标题不能为空，能再说一次要记什么吗？" };
    if (title.length > MAX_TITLE_LENGTH) {
      return {
        ok: false,
        reply: `标题太长了（${title.length} 字），请压缩到 ${MAX_TITLE_LENGTH} 字以内。`,
      };
    }

    const now = clock();
    const tasks = store.list() as Task[];
    const duplicate = tasks.find(
      (task) => !task.done && normalize(task.title) === normalize(title),
    );

    let parent: Task | undefined;
    if (input.parent) {
      const resolved = resolvedOne(
        tasks.filter((task) => !task.done),
        input.parent,
        "子任务要挂到哪条任务下面？\n",
      );
      if (!resolved.task) return { ok: false, reply: resolved.message ?? "没有找到父任务。" };
      parent = resolved.task;
    }

    const created = store.create(title);
    const dueAt = input.dueAt?.trim() || undefined;
    const task: Task =
      applyExtras(created.id, {
        dueAt,
        priority: parsePriority(input.priority),
        effort: parseEffort(input.effort),
        parentId: parent?.id,
        notes: input.notes?.trim() || undefined,
        createdAt: now.toISOString(),
      }) ?? created;

    remember(`添加「${title}」`, () => {
      store.remove(created.id);
    });

    const details: string[] = [];
    const due = formatDue(task.dueAt, now);
    if (due) details.push(`${due} 截止`);
    if (task.priority === "high") details.push("高优先级");
    if (task.priority === "low") details.push("低优先级");
    if (task.effort === "large") details.push("工作量大");

    const lines = [
      `✅ 已记下「${task.title}」${details.length > 0 ? `（${details.join(" · ")}）` : ""}`,
    ];
    if (parent) lines.push(`↳ 作为「${parent.title}」的子任务`);
    if (duplicate) lines.push(`提示：清单里已经有一条同名的待办，这条是新的重复项。`);
    lines.push(listTasks({ status: "pending" }).reply);
    return { ok: true, reply: lines.join("\n") };
  }

  function completeTask(input: BulkInput): ToolOutcome {
    const now = clock();
    const tasks = store.list() as Task[];
    const pending = tasks.filter((task) => !task.done);

    if (input.all) {
      if (pending.length === 0) return { ok: true, reply: "现在没有待办任务，不用标记啦。" };
      for (const task of pending)
        writable.update(task.id, { done: true, completedAt: now.toISOString() });
      remember(`全部完成 ${pending.length} 条`, () => {
        for (const task of pending)
          writable.update(task.id, { done: false, completedAt: undefined });
      });
      return {
        ok: true,
        reply: `✅ 已把 ${pending.length} 条待办全部标记为完成。\n${listTasks().reply}`,
      };
    }

    const queries = (input.titles ?? []).map((title) => title.trim()).filter(Boolean);
    if (queries.length === 0) return { ok: false, reply: "要完成哪一条？告诉我任务名就行。" };

    const completed: Task[] = [];
    const problems: string[] = [];
    for (const query of queries) {
      const resolved = resolvedOne(pending, query, "现在待完成的任务：\n");
      if (!resolved.task) {
        const finished = tasks.find(
          (task) => task.done && normalize(task.title).includes(normalize(query)),
        );
        problems.push(
          finished
            ? `「${finished.title}」之前已经标记完成了。`
            : (resolved.message ?? `没找到「${query}」。`),
        );
        continue;
      }
      const updated = writable.update(resolved.task.id, {
        done: true,
        completedAt: now.toISOString(),
      });
      if (updated) completed.push(updated);
    }

    if (completed.length === 0) return { ok: false, reply: problems.join("\n") };

    remember(`完成 ${completed.length} 条`, () => {
      for (const task of completed)
        writable.update(task.id, { done: false, completedAt: undefined });
    });

    const lines = completed.map((task) => `✅ 「${task.title}」已标记完成`);
    const remaining = store.list().filter((task) => !task.done).length;
    lines.push(remaining === 0 ? "待办清空了，漂亮。" : `还剩 ${remaining} 条待办。`);
    if (problems.length > 0) lines.push(...problems);
    return { ok: true, reply: lines.join("\n") };
  }

  function deleteTask(input: BulkInput): ToolOutcome {
    const tasks = store.list() as Task[];
    if (tasks.length === 0) return { ok: true, reply: "清单本来就是空的，没有可删的任务。" };

    const removed: Task[] = [];
    const problems: string[] = [];

    if (input.all) {
      removed.push(...tasks);
    } else {
      const queries = (input.titles ?? []).map((title) => title.trim()).filter(Boolean);
      if (queries.length === 0) return { ok: false, reply: "要删掉哪一条？说个任务名我就删。" };
      for (const query of queries) {
        const resolved = resolvedOne(tasks, query, "清单里现在有：\n");
        if (!resolved.task) {
          problems.push(resolved.message ?? `没找到「${query}」。`);
          continue;
        }
        removed.push(resolved.task);
        removed.push(...childrenOf(tasks, resolved.task.id));
      }
    }

    if (removed.length === 0) return { ok: false, reply: problems.join("\n") };

    const snapshot = removed.map((task) => ({ ...task }));
    for (const task of snapshot) store.remove(task.id);

    remember(`删除 ${snapshot.length} 条`, () => {
      // 重新创建会拿到新的 id，需要按旧 id 重建父子关系。
      const idMap = new Map<string, string>();
      for (const task of snapshot) {
        const created = store.create(task.title);
        idMap.set(task.id, created.id);
        writable.update(created.id, {
          done: task.done,
          dueAt: task.dueAt,
          priority: task.priority,
          effort: task.effort,
          notes: task.notes,
          createdAt: task.createdAt,
          completedAt: task.completedAt,
        });
      }
      for (const task of snapshot) {
        if (!task.parentId) continue;
        const nextId = idMap.get(task.id);
        const parentId = idMap.get(task.parentId);
        if (nextId && parentId) writable.update(nextId, { parentId });
      }
    });

    const lines = snapshot.map(
      (task) => `🗑 已删除「${task.title}」${task.parentId ? "（子任务）" : ""}`,
    );
    lines.push(`清单还剩 ${store.list().length} 条。`);
    if (problems.length > 0) lines.push(...problems);
    return { ok: true, reply: lines.join("\n") };
  }

  function updateTask(input: UpdateTaskInput): ToolOutcome {
    const now = clock();
    const tasks = store.list() as Task[];
    if (tasks.length === 0) return { ok: false, reply: "清单是空的，先记一条任务吧。" };

    const resolved = resolvedOne(tasks, input.title, "清单里现在有：\n");
    if (!resolved.task) return { ok: false, reply: resolved.message ?? "没有找到要修改的任务。" };

    const target = resolved.task;
    const changes: Record<string, unknown> = {};
    if (input.newTitle !== undefined) {
      const nextTitle = input.newTitle.trim();
      if (nextTitle.length === 0 || nextTitle.length > MAX_TITLE_LENGTH) {
        return { ok: false, reply: `新标题要在 1 到 ${MAX_TITLE_LENGTH} 字之间。` };
      }
      changes.title = nextTitle;
    }
    if (input.dueAt !== undefined) changes.dueAt = input.dueAt === null ? undefined : input.dueAt;
    if (input.priority !== undefined)
      changes.priority =
        parsePriority(input.priority) ?? (input.priority === null ? undefined : input.priority);
    if (input.effort !== undefined)
      changes.effort =
        parseEffort(input.effort) ?? (input.effort === null ? undefined : input.effort);
    if (input.done !== undefined) {
      changes.done = input.done;
      changes.completedAt = input.done ? now.toISOString() : undefined;
    }
    if (Object.keys(changes).length === 0)
      return { ok: false, reply: "想改哪一项？可以说标题、截止时间、优先级或工作量。" };

    const before = { ...target };
    const updated = writable.update(target.id, changes);
    if (!updated) return { ok: false, reply: "这条任务刚刚被删掉了，我再看一下清单。" };

    remember(`修改「${before.title}」`, () => {
      writable.update(before.id, {
        title: before.title,
        dueAt: before.dueAt,
        priority: before.priority,
        effort: before.effort,
        done: before.done,
        completedAt: before.completedAt,
      });
    });

    return { ok: true, reply: `✏️ 已更新「${updated.title}」。\n${listTasks().reply}` };
  }

  function summary(): ToolOutcome {
    const now = clock();
    const tasks = store.list() as Task[];
    if (tasks.length === 0)
      return { ok: true, reply: "清单还是空的。跟我说「帮我记一下 xxx」就能加一条。" };
    const pending = tasks.filter((task) => !task.done);
    const today = pending.filter((task) => isDueOn(task, now, 0));
    const overdue = pending.filter((task) => isOverdue(task, now));
    const lines = [
      `📋 清单里共 ${tasks.length} 条：待办 ${pending.length} 条，已完成 ${tasks.length - pending.length} 条。`,
      `今天到期 ${today.length} 条，已逾期 ${overdue.length} 条。`,
    ];
    if (overdue.length > 0) lines.push(`先处理：${overdue.map((task) => task.title).join("、")}`);
    return { ok: true, reply: lines.join("\n") };
  }

  function undo(): ToolOutcome {
    const last = undoStack.pop();
    if (!last) return { ok: false, reply: "没有可以撤销的操作了。" };
    last.run();
    return { ok: true, reply: `↩️ 已撤销：${last.label}。\n${listTasks().reply}` };
  }

  const tools: TaskTools = {
    listTasks,
    createTask,
    completeTask,
    deleteTask,
    updateTask,
    summary,
    undo,
    run(name, args) {
      switch (name) {
        case "list_tasks":
          return listTasks({
            status: args.status as TaskStatusFilter | undefined,
            due: args.due as DueFilter | undefined,
          });
        case "create_task":
          return createTask({
            title: String(args.title ?? ""),
            dueAt: args.dueAt ? String(args.dueAt) : undefined,
            priority: args.priority ? String(args.priority) : undefined,
            effort: args.effort ? String(args.effort) : undefined,
            parent: args.parent ? String(args.parent) : undefined,
            notes: args.notes ? String(args.notes) : undefined,
          });
        case "complete_task":
          return completeTask({
            titles: Array.isArray(args.titles)
              ? args.titles.map(String)
              : args.title
                ? [String(args.title)]
                : [],
            all: args.all === true,
          });
        case "delete_task": {
          const outcome = deleteTask({
            titles: Array.isArray(args.titles)
              ? args.titles.map(String)
              : args.title
                ? [String(args.title)]
                : [],
            all: args.all === true,
          });
          return outcome;
        }
        case "update_task":
          return updateTask({
            title: String(args.title ?? ""),
            newTitle: args.newTitle === undefined ? undefined : String(args.newTitle),
            dueAt:
              args.dueAt === undefined
                ? undefined
                : args.dueAt === null
                  ? null
                  : String(args.dueAt),
            priority:
              args.priority === undefined
                ? undefined
                : args.priority === null
                  ? null
                  : String(args.priority),
            effort:
              args.effort === undefined
                ? undefined
                : args.effort === null
                  ? null
                  : String(args.effort),
            done: typeof args.done === "boolean" ? args.done : undefined,
          });
        case "summary":
          return summary();
        case "undo":
          return undo();
        default:
          return { ok: false, reply: `我不认识这个操作：${name}` };
      }
    },
  };

  return tools;
}
