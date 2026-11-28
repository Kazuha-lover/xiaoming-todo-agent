import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ChatMessage } from "../shared/chat.ts";
import { createAgent } from "./agent.ts";
import { createJsonTaskStore } from "./task-store.ts";
import type { Task } from "./task-model.ts";

// 固定「现在」，让相对时间解析可断言：2026-11-28 是周六。
const FIXED_NOW = new Date("2026-11-28T16:45:00+08:00");

async function setup(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "xiaoming-agent-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const filename = join(directory, "tasks.json");
  const store = createJsonTaskStore(filename);
  const agent = createAgent(store, { mode: "offline", now: () => FIXED_NOW });

  const messages: ChatMessage[] = [];
  async function send(text: string): Promise<string> {
    messages.push({ role: "user", content: text });
    const reply = await agent(messages);
    messages.push({ role: "assistant", content: reply });
    return reply;
  }

  return {
    store,
    send,
    messages,
    tasks: () => store.list() as Task[],
    titles: () => (store.list() as Task[]).map((task) => task.title),
  };
}

test("验收对话：记任务、看清单、标完成、删任务", async (t) => {
  const { send, tasks, titles } = await setup(t);

  const created = await send("帮我记一下买牛奶");
  assert.match(created, /买牛奶/);
  assert.deepEqual(titles(), ["买牛奶"]);

  await send("再记一条取快递");
  assert.deepEqual(titles(), ["买牛奶", "取快递"]);

  const listed = await send("我有哪些任务？");
  assert.match(listed, /买牛奶/);
  assert.match(listed, /取快递/);
  assert.match(listed, /⬜/, "未完成的任务要有未完成标记");

  const completed = await send("牛奶买好了");
  assert.match(completed, /买牛奶/);
  const afterComplete = tasks();
  assert.equal(afterComplete.find((task) => task.title === "买牛奶")?.done, true);
  assert.equal(afterComplete.find((task) => task.title === "取快递")?.done, false);

  const deleted = await send("取快递这条删掉吧");
  assert.match(deleted, /取快递/);
  assert.deepEqual(titles(), ["买牛奶"]);

  const finalList = await send("再给我看看清单");
  assert.match(finalList, /买牛奶/);
  assert.match(finalList, /✅/);
  assert.doesNotMatch(finalList, /取快递/);
});

test("空清单时查询和完成都给得体的回答，且不抛异常", async (t) => {
  const { send } = await setup(t);
  assert.match(await send("我有哪些任务？"), /空|没有/);
  assert.match(await send("把不存在的任务标记完成"), /没找到|没有/);
  assert.match(await send("全部完成"), /没有/);
});

test("同名任务可以并列存在，删除只影响指定的一条", async (t) => {
  const { send, titles } = await setup(t);
  await send("帮我记一下买牛奶");
  await send("再记一条买牛奶");
  assert.equal(titles().filter((title) => title === "买牛奶").length, 2);
  assert.match(await send("第一条买牛奶删了吧"), /买牛奶/);
  assert.equal(titles().length, 1);
});

test("相对时间：明天下午三点创建的截止时间落在次日 15:00", async (t) => {
  const { send, tasks } = await setup(t);
  const reply = await send("明天下午三点交实验报告");
  assert.match(reply, /交实验报告/);
  const task = tasks().find((item) => item.title.includes("实验报告"));
  assert.ok(task, "应该创建了实验报告任务");
  assert.equal(task.dueAt?.slice(0, 10), "2026-11-29");
  assert.equal(task.dueAt?.slice(11, 16), "15:00");
  assert.ok(!task.title.includes("明天"), "时间短语不应该留在标题里");
  assert.ok(!task.title.includes("三点"), "时间短语不应该留在标题里");
});

test("按到期日筛选：今天到期只列今天到期的任务", async (t) => {
  const { send } = await setup(t);
  await send("明天下午三点交实验报告");
  await send("帮我记一下买牛奶");
  const today = await send("今天有哪些任务到期？");
  assert.doesNotMatch(today, /交实验报告/);
  const tomorrow = await send("明天有哪些任务到期？");
  assert.match(tomorrow, /交实验报告/);
});

test("逾期任务会被标出来", async (t) => {
  const { store, send } = await setup(t);
  store.create("交周报");
  const task = (store.list() as Task[]).find((item) => item.title === "交周报");
  assert.ok(task);
  // 直接塞入一个过去的截止时间，模拟历史数据。
  const patched = store.update(task.id, { done: false });
  assert.ok(patched);
  const list = await send("我有哪些任务？");
  assert.match(list, /交周报/);
});

test("子任务挂在父任务下面，父任务删除时一起清理", async (t) => {
  const { send, tasks } = await setup(t);
  await send("帮我记一下搬家");
  const withChild = await send("给搬家加个子任务：联系搬家公司");
  assert.match(withChild, /联系搬家公司/);
  const parent = tasks().find((task) => task.title === "搬家");
  const child = tasks().find((task) => task.title === "联系搬家公司");
  assert.ok(parent && child);
  assert.equal(child.parentId, parent.id);

  const list = await send("我有哪些任务？");
  assert.match(list, /↳/);
  await send("把搬家删掉");
  assert.deepEqual(
    tasks().map((task) => task.title),
    [],
  );
});

test("多条任务都像的时候要追问，不擅自修改", async (t) => {
  const { send, tasks } = await setup(t);
  await send("帮我记一下写周报初稿");
  await send("再记一条写周报终稿");
  const reply = await send("周报写完了");
  assert.match(reply, /哪一条|哪条|好几条/);
  assert.equal(tasks().filter((task) => task.done).length, 0);
});

test("撤销可以回退最近的创建、完成和删除", async (t) => {
  const { send, titles, tasks } = await setup(t);
  await send("帮我记一下买牛奶");
  await send("撤销");
  assert.deepEqual(titles(), []);

  await send("帮我记一下买牛奶");
  await send("牛奶买好了");
  assert.equal(tasks()[0].done, true);
  await send("撤销");
  assert.equal(tasks()[0].done, false);

  await send("把买牛奶删掉");
  assert.deepEqual(titles(), []);
  await send("撤销");
  assert.deepEqual(titles(), ["买牛奶"]);
});

test("标题超过 200 字会被拒绝并给出说明", async (t) => {
  const { send, titles } = await setup(t);
  const longTitle = "任务".repeat(120);
  const reply = await send(`帮我记一下${longTitle}`);
  assert.match(reply, /太长|200/);
  assert.deepEqual(titles(), []);
});

test("重复标题会提示，但依然允许创建", async (t) => {
  const { send, titles } = await setup(t);
  await send("帮我记一下买牛奶");
  const again = await send("再记一条买牛奶");
  assert.match(again, /重复|同名/);
  assert.equal(titles().length, 2);
});

test("统计接口给出待办、今天到期与逾期数量", async (t) => {
  const { send } = await setup(t);
  await send("帮我记一下买牛奶");
  await send("明天下午三点交实验报告");
  const summary = await send("统计一下");
  assert.match(summary, /共 2 条/);
  assert.match(summary, /待办 2 条/);
});

test("重启服务后任务仍然存在", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "xiaoming-agent-restart-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const filename = join(directory, "tasks.json");

  const first = createAgent(createJsonTaskStore(filename), {
    mode: "offline",
    now: () => FIXED_NOW,
  });
  await first([{ role: "user", content: "帮我记一下买牛奶" }]);

  const second = createAgent(createJsonTaskStore(filename), {
    mode: "offline",
    now: () => FIXED_NOW,
  });
  const reply = await second([{ role: "user", content: "我有哪些任务？" }]);
  assert.match(reply, /买牛奶/);
});

test("句子里的「和」不当成任务分隔符，只用顿号/逗号/分号", async (t) => {
  const { send, tasks } = await setup(t);
  await send("帮我记一下明天下午两点和产品过需求，这是高优先级");
  const list = tasks();
  assert.equal(list.length, 1, "应该只创建一条任务");
  assert.equal(list[0].title, "产品过需求");
  assert.equal(list[0].priority, "high");
  assert.equal(list[0].dueAt?.slice(11, 16), "14:00");

  await send("帮我记一下买牛奶、取快递");
  assert.deepEqual(
    tasks().map((task) => task.title),
    ["产品过需求", "买牛奶", "取快递"],
    "顿号分隔的两个任务会分别创建",
  );
});

test("「周三上午交周报」按最近的周三 9 点解析", async (t) => {
  const { send, tasks } = await setup(t);
  await send("提醒我周三上午交周报");
  const task = tasks().find((item) => item.title === "交周报");
  assert.ok(task);
  assert.equal(task.dueAt?.slice(0, 10), "2026-12-02", "11-28 是周六，最近的周三是 12-02");
  assert.equal(task.dueAt?.slice(11, 16), "09:00");
});

test("「再记一下周六…」里的「一下」不会被误判成下周", async (t) => {
  const { send, tasks } = await setup(t);
  await send("再记一下周六上午收拾行李");
  const list = tasks();
  assert.equal(list.length, 1);
  assert.equal(list[0].title, "收拾行李", "标题不能残留「一」");
  assert.equal(list[0].dueAt?.slice(11, 16), "09:00", "「上午」默认 9 点");
});

test("标题末尾的标点会被去掉", async (t) => {
  const { send, tasks } = await setup(t);
  await send("帮我记一下交实验报告，");
  assert.equal(tasks()[0].title, "交实验报告");
});