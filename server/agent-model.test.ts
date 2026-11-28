import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type OpenAI from "openai";
import type { ChatMessage } from "../shared/chat.ts";
import { createAgent } from "./agent.ts";
import { createJsonTaskStore } from "./task-store.ts";
import type { Task } from "./task-model.ts";

// 这里不真的调用 DeepSeek：用一个假的客户端按脚本返回「工具调用 → 最终回复」，
// 验证模型路径的循环、工具执行和消息拼装是否正确。
const FIXED_NOW = new Date("2026-11-28T16:45:00+08:00");

interface ScriptedReply {
  content?: string | null;
  toolCalls?: Array<{ id: string; name: string; arguments: string }>;
}

function fakeClient(script: ScriptedReply[], seen: unknown[] = []) {
  let index = 0;
  const client = {
    chat: {
      completions: {
        async create(params: unknown) {
          seen.push(params);
          const step = script[Math.min(index, script.length - 1)];
          index++;
          return {
            choices: [
              {
                message: {
                  role: "assistant",
                  content: step.content ?? null,
                  tool_calls: (step.toolCalls ?? []).map((call) => ({
                    id: call.id,
                    type: "function",
                    function: { name: call.name, arguments: call.arguments },
                  })),
                },
              },
            ],
          };
        },
      },
    },
  };
  return { client: client as unknown as OpenAI, seen, calls: () => index };
}

async function setup(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "xiaoming-model-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = createJsonTaskStore(join(directory, "tasks.json"));
  return { store, tasks: () => store.list() as Task[] };
}

test("模型路径：先调用 create_task，再用工具结果生成最终回复", async (t) => {
  const { store, tasks } = await setup(t);
  const seen: unknown[] = [];
  const { client } = fakeClient(
    [
      { toolCalls: [{ id: "call_1", name: "create_task", arguments: '{"title":"买牛奶"}' }] },
      { content: "好的，已经记下「买牛奶」。" },
    ],
    seen,
  );

  const agent = createAgent(store, {
    mode: "llm",
    now: () => FIXED_NOW,
    createClient: () => client,
  });
  const reply = await agent([{ role: "user", content: "帮我记一下买牛奶" }]);

  assert.equal(reply, "好的，已经记下「买牛奶」。");
  assert.deepEqual(
    tasks().map((task) => task.title),
    ["买牛奶"],
  );

  // 第一次请求带上了用户消息；第二次请求里应该能看到工具执行结果。
  const second = seen[1] as { messages: Array<{ role: string; content: string }> };
  const toolMessage = second.messages.find((message) => message.role === "tool");
  assert.ok(toolMessage, "应该把工具结果回填给模型");
  assert.match(toolMessage.content, /买牛奶/);
  assert.match(toolMessage.content, /true/, "工具结果里应包含 ok: true");
});

test("模型路径：模型先查询清单再回答，不会凭空编造任务", async (t) => {
  const { store } = await setup(t);
  store.create("交实验报告");
  const { client } = fakeClient([
    { toolCalls: [{ id: "call_1", name: "list_tasks", arguments: '{"status":"pending"}' }] },
    { content: "你现在有 1 条待办：交实验报告。" },
  ]);

  const agent = createAgent(store, {
    mode: "llm",
    now: () => FIXED_NOW,
    createClient: () => client,
  });
  const reply = await agent([{ role: "user", content: "我有哪些任务？" }]);
  assert.match(reply, /交实验报告/);
});

test("模型路径：工具参数不是合法 JSON 时不会崩溃", async (t) => {
  const { store, tasks } = await setup(t);
  const { client } = fakeClient([
    { toolCalls: [{ id: "call_1", name: "create_task", arguments: "{这不是 JSON" }] },
    { content: "我这边没解析出要记的内容，能再说一次吗？" },
  ]);

  const agent = createAgent(store, {
    mode: "llm",
    now: () => FIXED_NOW,
    createClient: () => client,
  });
  const reply = await agent([{ role: "user", content: "帮我记一下" }]);
  assert.match(reply, /再说一次|解析/);
  assert.equal(tasks().length, 0, "空标题不应该写出任务");
});

test("模型路径：模型一直要求调用工具时会在轮次上限处停住并回退", async (t) => {
  const { store, tasks } = await setup(t);
  const seen: unknown[] = [];
  const { client, calls } = fakeClient(
    [{ toolCalls: [{ id: "call_x", name: "list_tasks", arguments: "{}" }] }],
    seen,
  );

  const agent = createAgent(store, {
    mode: "llm",
    now: () => FIXED_NOW,
    createClient: () => client,
    log: () => {},
  });
  const reply = await agent([{ role: "user", content: "帮我记一下买牛奶" }]);
  assert.equal(calls(), 6, "最多 6 轮函数调用");
  assert.match(reply, /买牛奶/, "超过轮次后应回退到规则解析并完成任务");
  assert.deepEqual(
    tasks().map((task) => task.title),
    ["买牛奶"],
  );
});

test("模型路径：客户端抛错时回退到规则解析", async (t) => {
  const { store, tasks } = await setup(t);
  const failing = {
    chat: {
      completions: {
        async create() {
          throw new Error("network down");
        },
      },
    },
  } as unknown as OpenAI;

  const agent = createAgent(store, {
    mode: "llm",
    now: () => FIXED_NOW,
    createClient: () => failing,
    log: () => {},
  });
  const reply = await agent([{ role: "user", content: "帮我记一下买牛奶" }]);
  assert.match(reply, /买牛奶/);
  assert.deepEqual(
    tasks().map((task) => task.title),
    ["买牛奶"],
  );
});

test("离线模式不会调用模型客户端", async (t) => {
  const { store, tasks } = await setup(t);
  let called = false;
  const client = {
    chat: {
      completions: {
        async create() {
          called = true;
          return { choices: [] };
        },
      },
    },
  } as unknown as OpenAI;

  const agent = createAgent(store, {
    mode: "offline",
    now: () => FIXED_NOW,
    createClient: () => client,
  });
  await agent([{ role: "user", content: "帮我记一下买牛奶" } as ChatMessage]);
  assert.equal(called, false);
  assert.deepEqual(
    tasks().map((task) => task.title),
    ["买牛奶"],
  );
});

test("模型路径：5xx 这类瞬时错误会自动重试一次", async (t) => {
  const { store, tasks } = await setup(t);
  let attempts = 0;
  const flaky = {
    chat: {
      completions: {
        async create() {
          attempts++;
          if (attempts === 1) {
            const error = new Error("upstream 503") as Error & { status: number };
            error.status = 503;
            throw error;
          }
          // 第 2 次：给出工具调用；第 3 次：拿到工具结果后给最终回复。
          const toolCall = {
            id: "call_1",
            type: "function" as const,
            function: { name: "create_task", arguments: '{"title":"买牛奶"}' },
          };
          return {
            choices: [
              {
                message: {
                  role: "assistant",
                  content: attempts === 2 ? null : "好的，已经记下「买牛奶」。",
                  tool_calls: attempts === 2 ? [toolCall] : [],
                },
              },
            ],
          };
        },
      },
    },
  } as unknown as OpenAI;

  const agent = createAgent(store, {
    mode: "llm",
    now: () => FIXED_NOW,
    createClient: () => flaky,
    log: () => {},
  });
  const reply = await agent([{ role: "user", content: "帮我记一下买牛奶" }]);
  assert.equal(attempts, 3, "第一次 503 → 重试一次拿到工具调用 → 再调一次拿最终回复");
  assert.match(reply, /买牛奶/);
  assert.deepEqual(
    tasks().map((task) => task.title),
    ["买牛奶"],
  );
});
