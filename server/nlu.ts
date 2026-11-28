// 无模型时的规则解析。
//
// 智能体的默认路径是「模型 + 工具调用」；当没有配置 DEEPSEEK_API_KEY，
// 或模型调用失败时，用这套规则保证验收对话依然可用。
// 它只处理单轮消息，输出与模型路径相同的工具调用结果。

import type { TaskTools } from "./task-tools.ts";
import {
  extractCompletedTitle,
  extractCreateTitle,
  extractDeletedTitle,
  extractPriorityEffort,
  extractSchedule,
  removePhrases,
  splitTitles,
  trimFiller,
} from "./task-text.ts";
import type { ChatMessage } from "../shared/chat.ts";

const HELP = [
  "我可以帮你：",
  "· 记任务：「帮我记一下买牛奶」「明天下午三点交报告」",
  "· 看清单：「我有哪些任务？」「今天有哪些任务到期？」",
  "· 标完成：「牛奶买好了」「把取快递标记为完成」",
  "· 删任务：「取快递这条删掉吧」",
  "· 其他：「全部完成」「撤销」「统计一下」",
].join("\n");

const CREATE_VERBS =
  /(记一下|记一记|记下|记得|帮我记|帮我加|帮我建|记录|添加|新建|创建|加一条|加一个|加个|加一下|提醒我|别忘了|待办事项|待办[:：])/;
const DELETE_VERBS = /(删掉|删除|删了|删|移除|去掉|不要了|取消掉)/;
const COMPLETION =
  /(好了|好啦|完了|完成|做完|搞定|弄好|办好|洗好|写好|已经.{0,8}了|标记|打勾|勾掉|办完|看完)/;

function lastUserText(messages: ChatMessage[]): string {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role === "user") return message.content.trim();
  }
  return "";
}

export function isGreeting(text: string): boolean {
  return /^(你好|您好|hi|hello|嗨|在吗|在不在)[！!。.~～\s]*$/i.test(text.trim());
}

export function offlineReply(messages: ChatMessage[], tools: TaskTools, now: Date): string {
  const text = lastUserText(messages);
  if (text.length === 0) return HELP;

  if (isGreeting(text)) return "你好，我是小明。想记点什么？比如「帮我记一下买牛奶」。";
  if (/^(帮助|help|你能做什么|怎么用|用法|你是谁)$/i.test(text.trim())) return HELP;

  // 1. 撤销
  if (/(撤销|撤回|反悔|恢复上一步|undo)/i.test(text)) return tools.undo().reply;

  // 2. 全部完成 / 全部删除
  const wantsAll = /(全部|所有|都|通通|统统)/.test(text);
  if (wantsAll && DELETE_VERBS.test(text)) return tools.deleteTask({ all: true }).reply;
  if (wantsAll && COMPLETION.test(text)) return tools.completeTask({ all: true }).reply;

  // 3. 统计
  if (/(统计|几条|多少个|多少条|概览|总结一下)/.test(text) && !CREATE_VERBS.test(text)) {
    return tools.summary().reply;
  }

  // 4. 删除：优先于新建，避免「删掉记一下的…」被当成新建
  if (DELETE_VERBS.test(text) && !/(提醒我|添加|新建)/.test(text)) {
    const title = extractDeletedTitle(text);
    return tools.deleteTask({ titles: title ? splitTitles(title) : [] }).reply;
  }

  // 5. 明确的新建动词优先于完成，避免「帮我记一下写完数学作业」被当成完成
  if (CREATE_VERBS.test(text)) return createFromText(text, tools, now);

  // 6. 完成
  if (COMPLETION.test(text) && !/(删|移除|添加|新建)/.test(text)) {
    const title = extractCompletedTitle(text);
    return tools.completeTask({ titles: title ? splitTitles(title) : [] }).reply;
  }

  // 7. 查看清单
  const askList =
    /(清单|列表|待办|任务)/.test(text) &&
    /(有哪些|看看|看下|查看|显示|列出|给我看|还有什么|有哪|多少|几条|呢)/.test(text);
  const askDue = /(到期|截止|deadline)/i.test(text);
  if (askList || askDue) {
    const due = /今天|今日/.test(text)
      ? "today"
      : /明天|明日/.test(text)
        ? "tomorrow"
        : /逾期|过期|超期/.test(text)
          ? "overdue"
          : /这周|本周|一周|最近/.test(text)
            ? "week"
            : undefined;
    const status =
      /已完成|做完的|完成的/.test(text) && !/没完成|未完成/.test(text)
        ? "done"
        : /待办|没做|还没做|未完成/.test(text)
          ? "pending"
          : "all";
    return tools.listTasks({ due, status }).reply;
  }

  // 8. 改名
  const rename = text.match(/把(.+?)改(?:名|成|为|叫)(?:成|为)?(.+)/);
  if (rename) {
    return tools.updateTask({ title: trimFiller(rename[1]), newTitle: trimFiller(rename[2]) })
      .reply;
  }

  // 9. 兜底：可能是「买牛奶」这样的裸短语，当新任务处理
  const bare = trimFiller(text);
  if (bare.length > 0 && bare.length <= 30 && !/[?？]/.test(text))
    return createFromText(text, tools, now);

  return `我没太懂这句话。\n${HELP}`;
}

function createFromText(text: string, tools: TaskTools, now: Date): string {
  const parentMatch = text.match(/(?:给|为)(.+?)(?:加|添加|新建)?(?:一个)?子任务[:：]?(.*)/);
  if (parentMatch && parentMatch[2].trim()) {
    const schedule = extractSchedule(parentMatch[2], now);
    const priority = extractPriorityEffort(parentMatch[2]);
    const title = extractCreateTitle(
      removePhrases(removePhrases(parentMatch[2], schedule.phrases), priority.phrases),
    );
    return tools.createTask({
      title,
      dueAt: schedule.dueAt,
      priority: priority.priority,
      effort: priority.effort,
      parent: trimFiller(parentMatch[1]),
    }).reply;
  }

  const schedule = extractSchedule(text, now);
  const priority = extractPriorityEffort(text);
  const stripped = removePhrases(removePhrases(text, schedule.phrases), priority.phrases);
  const rawTitle = extractCreateTitle(stripped);
  const titles = splitTitles(rawTitle).filter((part) => part.length > 0);

  if (titles.length === 0) {
    return "想记点什么？把要做的事说给我就行，比如「帮我记一下买牛奶」。";
  }
  // 一句话里有多条任务时，时间/优先级只挂在第一条上，避免给「买牛奶」也加上「周六上午」。
  const replies = titles.map(
    (title, index) =>
      tools.createTask({
        title,
        dueAt: index === 0 ? schedule.dueAt : undefined,
        priority: index === 0 ? priority.priority : undefined,
        effort: index === 0 ? priority.effort : undefined,
      }).reply,
  );
  if (replies.length === 1) return replies[0];
  // 多条任务：前面只留「已记下」那行，最后一条保留完整回复（含清单和重复提示）。
  return [...replies.slice(0, -1).map((reply) => reply.split("\n")[0]), replies.at(-1)].join("\n");
}
