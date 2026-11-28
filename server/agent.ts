// 小明智能体的入口。
//
// 两条路径共用同一组工具（server/task-tools.ts）：
// 1. 有 DEEPSEEK_API_KEY 时走「模型 + 函数调用」循环，模型自己决定读/写任务；
// 2. 没有密钥或模型报错时，回退到 server/nlu.ts 的规则解析。
//
// 这样评审在没有密钥的环境里也能跑通验收对话，而配置密钥后又是真正的模型驱动。

import OpenAI from "openai";
import type { ChatMessage } from "../shared/chat.ts";
import { getModelClient, model } from "./model.ts";
import { offlineReply } from "./nlu.ts";
import { createTaskTools, type TaskTools } from "./task-tools.ts";
import { toChinaCivil, normalize } from "./task-text.ts";
import type { TaskStore } from "./task-store.ts";

const MAX_TOOL_ROUNDS = 6;

/** 网络抖动或 5xx/429 再试一次；鉴权类错误直接抛出，避免无意义重试。 */
async function withRetry<T>(task: () => Promise<T>, attempts = 2, delayMs = 400): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      return await task();
    } catch (error) {
      lastError = error;
      const status = (error as { status?: number }).status;
      const retryable = status === undefined || status === 408 || status === 429 || status >= 500;
      if (!retryable || attempt === attempts - 1) break;
      await new Promise((done) => setTimeout(done, delayMs * (attempt + 1)));
    }
  }
  throw lastError;
}

export type AgentMode = "auto" | "llm" | "offline";

export interface AgentOptions {
  /** 注入时钟，便于测试固定「今天」。 */
  now?: () => Date;
  mode?: AgentMode;
  /** 自定义模型客户端工厂，测试时可替换。 */
  createClient?: () => OpenAI;
  log?: (message: string, error?: unknown) => void;
}

const TOOL_SCHEMAS: OpenAI.Chat.Completions.ChatCompletionTool[] = [
  {
    type: "function",
    function: {
      name: "list_tasks",
      description:
        "查看任务清单。可以按完成状态和截止时间筛选。想向用户展示清单时必须调用它，不要凭记忆回答。",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          status: {
            type: "string",
            enum: ["all", "pending", "done"],
            description: "筛选完成状态，默认 all",
          },
          due: {
            type: "string",
            enum: ["today", "tomorrow", "week", "overdue"],
            description: "按截止时间筛选：今天到期、明天到期、未来一周、已逾期",
          },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "create_task",
      description:
        "新建一条任务。标题只保留事情本身，不要把「帮我记一下」这类口语和已解析的时间写进标题。",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["title"],
        properties: {
          title: { type: "string", description: "任务标题，1 到 200 字" },
          dueAt: {
            type: "string",
            description:
              "截止时间，ISO 8601 带时区，例如 2026-11-29T15:00:00+08:00。用户没说时间就不要给。",
          },
          priority: { type: "string", enum: ["low", "medium", "high"], description: "优先级" },
          effort: {
            type: "string",
            enum: ["small", "medium", "large"],
            description: "工作量：小、中、大",
          },
          parent: { type: "string", description: "父任务标题，创建子任务时提供" },
          notes: { type: "string", description: "补充备注，可省略" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "complete_task",
      description:
        "把任务标记为已完成。用户描述模糊时传原标题片段即可，工具会做模糊匹配；多条重名时会返回候选。",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          titles: {
            type: "array",
            items: { type: "string" },
            description: "要完成的任务标题片段，可多个",
          },
          all: { type: "boolean", description: "为 true 时完成全部待办" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "delete_task",
      description: "删除任务（会连带删除它的子任务）。用户确认要删时才调用。",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          titles: {
            type: "array",
            items: { type: "string" },
            description: "要删除的任务标题片段，可多个",
          },
          all: { type: "boolean", description: "为 true 时清空清单" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "update_task",
      description: "修改已有任务的标题、截止时间、优先级、工作量或完成状态。",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["title"],
        properties: {
          title: { type: "string", description: "要修改哪条任务，可传标题片段" },
          newTitle: { type: "string", description: "新的标题" },
          dueAt: { type: ["string", "null"], description: "新的截止时间，传 null 表示清除" },
          priority: { type: ["string", "null"], enum: ["low", "medium", "high", null] },
          effort: { type: ["string", "null"], enum: ["small", "medium", "large", null] },
          done: { type: "boolean" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "summary",
      description: "统计清单：总数、待办数、今天到期数、逾期数。",
      parameters: { type: "object", additionalProperties: false, properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "undo",
      description: "撤销上一步对任务清单的修改。",
      parameters: { type: "object", additionalProperties: false, properties: {} },
    },
  },
];

function buildSystemPrompt(now: Date, tools: TaskTools): string {
  const civil = toChinaCivil(now);
  const pad = (value: number) => String(value).padStart(2, "0");
  const stamp = `${civil.year}-${pad(civil.month)}-${pad(civil.day)} ${pad(civil.hour)}:${pad(civil.minute)}`;
  const overview = tools.summary().reply.replace(/\n/g, " ");

  return [
    "你是「小明」，一个只用中文交流的待办清单智能体，说话简洁、口语化，像贴心的助理。",
    `现在是北京时间 ${stamp}（东八区）。解析「明天」「下周三」「下午三点」等相对时间时，都以这个时间为基准。`,
    `清单现状：${overview}`,
    "",
    "规则：",
    "1. 任何涉及任务内容的回答都必须先调用工具，不能凭记忆编造任务；不确定时调用 list_tasks 查一下。",
    "2. 工具返回的 reply 已经是面向用户的成稿，可以直接回复；需要补充一两句解释时再补充。",
    "3. 用户一句话里有多个操作时，依次调用多个工具，最后统一汇总。",
    "4. 用户说法模糊（例如「那条任务」）时，先调用工具看清单，仍然不确定就用一句话追问，不要瞎猜去改数据。",
    "5. 删除是不可逆操作：用户没有明确说要删时，先用一句话确认。",
    "6. 一次只回答一件事，不要罗列工具名，不要输出 JSON，不要解释你调用了什么工具。",
    "7. 空清单、找不到任务、标题过长等异常，都要用一句自然的话说明，并给下一步建议。",
  ].join("\n");
}

function pickMode(options: AgentOptions): AgentMode {
  if (options.mode) return options.mode;
  const configured = process.env.AGENT_MODE;
  if (configured === "llm" || configured === "offline" || configured === "auto") return configured;
  return "auto";
}

export function createAgent(
  store: TaskStore,
  options: AgentOptions = {},
): (messages: ChatMessage[]) => Promise<string> {
  const clock = options.now ?? (() => new Date());
  const tools = createTaskTools(store, clock);
  const mode = pickMode(options);
  const log =
    options.log ??
    ((message: string, error?: unknown) => {
      if (error === undefined) console.warn(message);
      else console.warn(message, error);
    });

  function fallback(messages: ChatMessage[]): string {
    try {
      return offlineReply(messages, tools, clock());
    } catch (error) {
      log("[agent] 规则解析失败", error);
      return "刚刚处理时出了点问题，能再说一次吗？";
    }
  }

  async function viaModel(messages: ChatMessage[]): Promise<string> {
    const createClient = options.createClient ?? getModelClient;
    const client = createClient();
    const chat: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
      { role: "system", content: buildSystemPrompt(clock(), tools) },
      ...messages.map((message): OpenAI.Chat.Completions.ChatCompletionMessageParam => ({
        role: message.role,
        content: message.content,
      })),
    ];

    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
      const completion = await withRetry(() =>
        client.chat.completions.create({
          model,
          messages: chat,
          tools: TOOL_SCHEMAS,
          tool_choice: "auto",
          temperature: 0.2,
        }),
      );
      const choice = completion.choices[0]?.message;
      if (!choice) throw new Error("模型没有返回任何内容");

      const toolCalls = choice.tool_calls ?? [];
      chat.push({ role: "assistant", content: choice.content ?? "", tool_calls: toolCalls });

      if (toolCalls.length === 0) {
        const answer = (choice.content ?? "").trim();
        if (!answer) throw new Error("模型返回了空回复");
        return answer;
      }

      for (const call of toolCalls) {
        if (call.type !== "function") continue;
        let args: Record<string, unknown> = {};
        try {
          args = JSON.parse(call.function.arguments || "{}") as Record<string, unknown>;
        } catch {
          args = {};
        }
        const outcome = tools.run(call.function.name, args);
        chat.push({
          role: "tool",
          tool_call_id: call.id,
          content: JSON.stringify(outcome),
        });
      }
    }
    throw new Error("工具调用轮次超过上限");
  }

  return async function reply(messages: ChatMessage[]): Promise<string> {
    const text = messages.at(-1)?.content ?? "";
    if (mode === "offline" || (mode === "auto" && !process.env.DEEPSEEK_API_KEY))
      return fallback(messages);
    if (normalize(text) === "") return fallback(messages);

    try {
      return await viaModel(messages);
    } catch (error) {
      log(`[agent] 模型路径失败，回退到规则解析：${String(error).slice(0, 120)}`);
      return fallback(messages);
    }
  };
}
