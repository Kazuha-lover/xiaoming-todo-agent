import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createAgent } from "./agent.ts";
import { createResilientTaskStore } from "./resilient-store.ts";
import { createJsonTaskStore } from "./task-store.ts";
import type { Task } from "./task-model.ts";

const FIXED_NOW = new Date("2026-11-28T16:45:00+08:00");

async function tempStore(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "xiaoming-resilient-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const filename = join(directory, "tasks.json");
  const store = createResilientTaskStore(filename, createJsonTaskStore(filename));
  return { directory, filename, store, tasks: () => store.list() as Task[] };
}

test("tasks.json 被改坏时备份坏文件并继续可用", async (t) => {
  const { directory, filename, store, tasks } = await tempStore(t);
  await writeFile(filename, '{"id": "x", "title": ', "utf8"); // 半截 JSON

  assert.deepEqual(tasks(), [], "坏文件应该按空清单处理，而不是抛错");

  const files = await readdir(directory);
  assert.ok(
    files.some((name) => name.startsWith("tasks.json.broken-")),
    `应该生成备份文件，实际目录内容：${files.join(", ")}`,
  );

  const created = store.create("买牛奶");
  assert.equal(created.title, "买牛奶");
  assert.deepEqual(
    tasks().map((task) => task.title),
    ["买牛奶"],
    "恢复后仍然可以正常写入",
  );
});

test("坏文件备份不影响智能体继续对话", async (t) => {
  const { filename, store } = await tempStore(t);
  await writeFile(filename, "not json at all", "utf8");

  const agent = createAgent(store, { mode: "offline", now: () => FIXED_NOW });
  const reply = await agent([{ role: "user", content: "帮我记一下买牛奶" }]);
  assert.match(reply, /买牛奶/);
  assert.deepEqual(
    (store.list() as Task[]).map((task) => task.title),
    ["买牛奶"],
  );
});

test("只给时段没说钟点时使用默认钟点", async (t) => {
  const { store } = await tempStore(t);
  const agent = createAgent(store, { mode: "offline", now: () => FIXED_NOW });

  await agent([{ role: "user", content: "明天上午交实验报告" }]);
  await agent([{ role: "user", content: "下周一下午和导师开会" }]);

  const tasks = store.list() as Task[];
  assert.equal(tasks.length, 2);
  const report = tasks.find((task) => task.title.includes("实验报告"));
  const meeting = tasks.find((task) => task.title.includes("开会"));
  assert.ok(report && meeting);
  assert.equal(report.dueAt?.slice(0, 10), "2026-11-29");
  assert.equal(report.dueAt?.slice(11, 16), "09:00", "「上午」默认 9 点");
  assert.equal(meeting.dueAt?.slice(0, 10), "2026-11-30", "11-28 是周六，下周一是 11-30");
  assert.equal(meeting.dueAt?.slice(11, 16), "14:00", "「下午」默认 14 点");
});
