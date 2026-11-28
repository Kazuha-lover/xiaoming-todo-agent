// 中文文本处理：归一化、模糊匹配、时间表达解析、标题抽取。
//
// 这些函数同时服务于两条路径：模型可用时作为工具执行层的一部分，
// 模型不可用时作为规则解析（server/nlu.ts）的基础。

import type { Effort, Priority, Task } from "./task-model.ts";

const FULL_WIDTH = /[\uff01-\uff5e]/g;

/** 去掉全角差异、大小写差异、空白和标点。 */
export function normalize(text: string): string {
  return text
    .replace(FULL_WIDTH, (char) => String.fromCharCode(char.charCodeAt(0) - 0xfee0))
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]/gu, "");
}

/** 2 字组合集合，用来计算中文短语的相似度。 */
function bigrams(text: string): Set<string> {
  const result = new Set<string>();
  for (let i = 0; i < text.length - 1; i++) result.add(text.slice(i, i + 2));
  if (text.length === 1) result.add(text);
  return result;
}

/**
 * 任务标题与用户短语的相似度。
 * - 完全一致 1
 * - 一方包含另一方：0.6 起，按覆盖比例最多叠加 0.4
 * - 否则用 2 字组合的 Jaccard 相似度打 0.5 折
 */
export function similarity(taskTitle: string, query: string): number {
  const a = normalize(query);
  const b = normalize(taskTitle);
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (b.includes(a)) return 0.6 + 0.4 * (a.length / b.length);
  if (a.includes(b)) return 0.6 + 0.4 * (b.length / a.length);

  const left = bigrams(a);
  const right = bigrams(b);
  let shared = 0;
  for (const gram of left) if (right.has(gram)) shared++;
  const union = left.size + right.size - shared;
  return union === 0 ? 0 : 0.5 * (shared / union);
}

export const MATCH_THRESHOLD = 0.5;
const AMBIGUOUS_GAP = 0.08;

export interface MatchResult {
  /** 命中的任务，按相似度从高到低。 */
  matches: Task[];
  /** 最高分是否达到了阈值。 */
  matched: boolean;
  /** 前两名分数过于接近，需要追问用户指的是哪一条。 */
  ambiguous: boolean;
}

export function matchTasks(tasks: Task[], query: string): MatchResult {
  const scored = tasks
    .map((task) => ({ task, score: similarity(task.title, query) }))
    .filter((item) => item.score >= MATCH_THRESHOLD)
    .sort((left, right) => right.score - left.score);

  if (scored.length === 0) return { matches: [], matched: false, ambiguous: false };
  const ambiguous =
    scored.length > 1 && scored[0].score - scored[1].score < AMBIGUOUS_GAP && scored[0].score < 1;
  return { matches: scored.map((item) => item.task), matched: true, ambiguous };
}

/** 按相似度排序，不设阈值，用于「第一条 xxx」这类按序号取任务的表达。 */
export function rankTasks(tasks: Task[], query: string): Task[] {
  return tasks
    .map((task) => ({ task, score: query ? similarity(task.title, query) : 1 }))
    .sort((left, right) => right.score - left.score)
    .map((item) => item.task);
}

const CN_ORDINAL = "一二三四五六七八九十";

export interface OrdinalMatch {
  index: number;
  rest: string;
}

/** 解析「第一条买牛奶」里的序号与剩余短语。 */
export function parseOrdinal(raw: string): OrdinalMatch | undefined {
  const match = raw.trim().match(/^第([一二三四五六七八九十\d])\s*(?:条|个|项|件)?\s*(.*)$/);
  if (!match) return undefined;
  const head = match[1] ?? "";
  const index = /^\d$/.test(head) ? Number(head) : CN_ORDINAL.indexOf(head) + 1;
  if (index < 1) return undefined;
  return { index, rest: (match[2] ?? "").trim() };
}

/** 把「买牛奶和取快递」这类并列短语拆成多条。 */
export function splitTitles(text: string): string[] {
  return text
    .split(/[、,，;；]|还有|以及/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

const LEADING_COMMAND =
  /^(?:请|麻烦你?|帮我|劳驾|能不能|可以)?(?:帮我)?(?:给我)?(?:再)?(?:记一下|记一记|记下|记得|记|提醒我?|添加|加上|加一个|加一条|加一下|加个|加|新建|创建|建一个|创建一条|待办事项|待办|别忘了)(?:一下|一条|一个|个|下|点儿|点)?/;

/** 从「帮我记一下买牛奶」里抽出「买牛奶」。 */
export function extractCreateTitle(raw: string): string {
  let text = raw.trim();
  for (let i = 0; i < 4; i++) {
    const next = text
      .replace(LEADING_COMMAND, "")
      .replace(/^[：:、，,和与及\s]+/, "")
      .trim();
    if (next === text) break;
    text = next;
  }
  return trimFiller(text).replace(/[，,。.！!？?；;、\s]+$/, "");
}

const FILLER_TAIL = /(?:这件事|这条|那条|这个|那个|这是|那是|这是个|一下|吧|啊|哦|啦|呢|的)$/;

export function trimFiller(text: string): string {
  let value = text.trim();
  for (let i = 0; i < 3; i++) {
    const next = value.replace(FILLER_TAIL, "").trim();
    if (next === value) break;
    value = next;
  }
  return value;
}

// 「牛奶买好了」「周报写完了」「报告交完了」这类完成表达：动词 + 完/好 + 了。
const COMPLETION_VERB =
  "买|做|写|发|看|读|练|跑|改|交|弄|办|搞|洗|想|聊|谈|整|修|装|拆|订|定|算|核|对|填|背|学|复习|准备|处理|拍|录|剪|测|试";
const COMPLETION_PATTERN = new RegExp(
  `(?:已经|都|就)?(?:(?:${COMPLETION_VERB})(?:完|好)(?:了|啦)?|完成了|已完成|搞定了?|搞定|标记完成)`,
  "g",
);
const COMPLETION_SUFFIX = new RegExp(
  `(?:(?:${COMPLETION_VERB})(?:完|好)(?:了|啦)?|完成了|已完成|好了|了)$`,
);

/** 从「牛奶买好了」「把买牛奶标记为已完成」里抽出「牛奶」「买牛奶」。 */
export function extractCompletedTitle(raw: string): string {
  let text = raw.trim();
  text = text.replace(/^帮我把|^把|^请把|^将/g, "");
  text = text.replace(/标记为?已完成|标记为?完成|标记完成|打勾|勾掉|划掉/g, "");
  text = text.replace(COMPLETION_PATTERN, "");
  text = text.replace(COMPLETION_SUFFIX, "");
  return trimFiller(text.replace(/[。！!？?，,、\s]+$/g, ""));
}

const DELETE_PATTERN =
  /(?:这条|那条|这个|那个|把它|把这条|把那条)?(?:删掉|删除|删了|删|去掉|移除|不要了|取消掉|取消)/g;

/** 从「取快递这条删掉吧」里抽出「取快递」。 */
export function extractDeletedTitle(raw: string): string {
  let text = raw.replace(/^帮我|^请|^麻烦你?/g, "").trim();
  text = text.replace(/^把/g, "");
  text = text.replace(DELETE_PATTERN, "");
  text = text.replace(/吧|啊|哦|啦|一下/g, "");
  return trimFiller(text.replace(/[。！!？?，,、\s]+$/g, ""));
}

// ---------------------------------------------------------------------------
// 时间解析：统一按东八区计算
// ---------------------------------------------------------------------------

const CHINA_OFFSET_MINUTES = 8 * 60;

interface Civil {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  weekday: number;
}

/** 把任意时刻换算成东八区的「墙上时间」。 */
export function toChinaCivil(instant: Date): Civil {
  const shifted = new Date(instant.getTime() + CHINA_OFFSET_MINUTES * 60_000);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes(),
    weekday: shifted.getUTCDay() === 0 ? 7 : shifted.getUTCDay(),
  };
}

/** 用东八区的墙上时间构造 ISO 字符串（带 +08:00 偏移）。 */
export function fromChinaCivil(parts: Omit<Civil, "weekday">): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${parts.year}-${pad(parts.month)}-${pad(parts.day)}T${pad(parts.hour)}:${pad(parts.minute)}:00+08:00`;
}

function addDays(civil: Civil, days: number): Civil {
  const base = new Date(
    Date.UTC(civil.year, civil.month - 1, civil.day, civil.hour, civil.minute) + days * 86_400_000,
  );
  return {
    year: base.getUTCFullYear(),
    month: base.getUTCMonth() + 1,
    day: base.getUTCDate(),
    hour: civil.hour,
    minute: civil.minute,
    weekday: base.getUTCDay() === 0 ? 7 : base.getUTCDay(),
  };
}

function lastDayOfMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export interface ScheduleMatch {
  dueAt?: string;
  /** 需要从标题里剔除的时间短语。 */
  phrases: string[];
}

const WEEKDAY_NAMES: Record<string, number> = {
  一: 1,
  二: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  日: 7,
  天: 7,
};

const CN_DIGITS: Record<string, number> = {
  零: 0,
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
};

/** 把「三」「十二」「二十」「两」这类中文数字转成阿拉伯数字。 */
export function parseCnNumber(raw: string): number | undefined {
  const text = raw.trim();
  if (/^\d+$/.test(text)) return Number(text);
  if (text.length === 0) return undefined;
  if (text === "十") return 10;
  const tenIndex = text.indexOf("十");
  if (tenIndex >= 0) {
    const high = tenIndex === 0 ? 1 : CN_DIGITS[text.slice(0, tenIndex)];
    const lowText = text.slice(tenIndex + 1);
    const low = lowText.length === 0 ? 0 : CN_DIGITS[lowText];
    if (high === undefined || low === undefined) return undefined;
    return high * 10 + low;
  }
  if (text.length === 1) return CN_DIGITS[text];
  return undefined;
}

const NUM = "[零一二三四五六七八九十两\\d]{1,3}";

/**
 * 抽取中文时间表达，返回截止时间与被匹配到的原文片段。
 * 只处理常见表达，无法识别时返回空对象，由调用方保留原文。
 */
export function extractSchedule(raw: string, now: Date): ScheduleMatch {
  const text = raw;
  const phrases: string[] = [];
  const today = toChinaCivil(now);

  let target: Civil | undefined;
  let explicitTime: { hour: number; minute: number } | undefined;

  const weekdayMatch = text.match(
    /((?<![一了个])下{1,2}个?周|下{1,2}个?星期|这周|本周|周|星期|礼拜)([一二三四五六日天])/,
  );
  const monthDayMatch = text.match(new RegExp(`(${NUM})\\s*月\\s*(${NUM})\\s*[日号]`));
  const relativeMatch = text.match(/大后天|后天|明天|明日|今天|今日/);
  const monthEnd = text.match(/(本|这个|下个)?月底/);

  const timeMatch = text.match(
    new RegExp(
      `(凌晨|早上|早晨|上午|中午|下午|傍晚|晚上|今晚|今早|明早|明晚)?\\s*(${NUM})\\s*[点时](?:\\s*(${NUM})\\s*分?|\\s*半)?`,
    ),
  );

  if (timeMatch) {
    const hourValue = parseCnNumber(timeMatch[2] ?? "");
    const minuteValue = timeMatch[3]
      ? parseCnNumber(timeMatch[3])
      : timeMatch[0].includes("半")
        ? 30
        : 0;
    if (hourValue !== undefined && hourValue >= 0 && hourValue <= 24) {
      let hour = hourValue;
      const minute = minuteValue ?? 0;
      const prefix = timeMatch[1];
      if (
        prefix === "下午" ||
        prefix === "傍晚" ||
        prefix === "晚上" ||
        prefix === "今晚" ||
        prefix === "明晚"
      ) {
        if (hour < 12) hour += 12;
      } else if (prefix === "中午") {
        if (hour < 11) hour += 12;
      } else if (prefix === "凌晨") {
        if (hour === 12) hour = 0;
      } else if (!prefix) {
        // 只说「三点」时，1-11 点按下午理解，「12 点」保持中午。
        if (hour >= 1 && hour <= 6) hour += 12;
      }
      if (hour >= 0 && hour <= 23) {
        explicitTime = { hour, minute };
        phrases.push(timeMatch[0].trim());
      }
    }
  }

  // 「明天上午」「晚上」这类只给时段、没给钟点的表达：给一个默认钟点。
  if (!explicitTime) {
    const periodMatch = text.match(/(凌晨|早上|早晨|上午|中午|下午|傍晚|晚上|今晚)/);
    const periodHour: Record<string, number> = {
      凌晨: 5,
      早上: 8,
      早晨: 8,
      上午: 9,
      中午: 12,
      下午: 14,
      傍晚: 18,
      晚上: 20,
      今晚: 20,
    };
    if (periodMatch) {
      explicitTime = { hour: periodHour[periodMatch[1]] ?? 9, minute: 0 };
      phrases.push(periodMatch[0]);
    }
  }

  if (relativeMatch) {
    const word = relativeMatch[0];
    const offset =
      word === "大后天"
        ? 3
        : word === "后天"
          ? 2
          : ["明天", "明日", "明早", "明晚"].includes(word)
            ? 1
            : 0;
    target = addDays(today, offset);
    phrases.push(word);
  } else if (weekdayMatch) {
    const scope = weekdayMatch[1];
    const dayIndex = WEEKDAY_NAMES[weekdayMatch[2]] ?? 1;
    if (scope.startsWith("下")) {
      // 「下周三」＝下一个自然周的周三：先算到下周一的距离，再加上星期几的偏移。
      const toNextMonday = (1 - today.weekday + 7) % 7 || 7;
      target = addDays(today, toNextMonday + dayIndex - 1);
    } else {
      // 「周三」「本周三」＝最近的那个周三（今天就是则算今天）。
      target = addDays(today, (dayIndex - today.weekday + 7) % 7);
    }
    phrases.push(weekdayMatch[0]);
  } else if (monthDayMatch) {
    const month = parseCnNumber(monthDayMatch[1] ?? "");
    const day = parseCnNumber(monthDayMatch[2] ?? "");
    if (month !== undefined && day !== undefined) {
      let year = today.year;
      if (month < today.month || (month === today.month && day < today.day)) year += 1;
      target = { year, month, day, hour: 0, minute: 0, weekday: 1 };
      phrases.push(monthDayMatch[0]);
    }
  } else if (monthEnd) {
    const offset = monthEnd[1] === "下个" ? 1 : 0;
    const month = today.month + offset;
    const year = month > 12 ? today.year + 1 : today.year;
    const normalizedMonth = month > 12 ? month - 12 : month;
    target = {
      year,
      month: normalizedMonth,
      day: lastDayOfMonth(year, normalizedMonth),
      hour: 0,
      minute: 0,
      weekday: 1,
    };
    phrases.push(monthEnd[0]);
  }

  if (!target && !explicitTime) return { phrases: [] };

  const base = target ?? today;
  const hour = explicitTime?.hour ?? 0;
  const minute = explicitTime?.minute ?? 0;
  if (!target && explicitTime) {
    // 只说了时间：已经过去的时刻顺延到明天。
    const passed =
      explicitTime.hour < today.hour ||
      (explicitTime.hour === today.hour && explicitTime.minute <= today.minute);
    if (passed) {
      const tomorrow = addDays(today, 1);
      return { dueAt: fromChinaCivil({ ...tomorrow, hour: explicitTime.hour, minute }), phrases };
    }
  }
  return { dueAt: fromChinaCivil({ ...base, hour, minute }), phrases };
}

/** 从原文里删除若干时间片段。 */
export function removePhrases(text: string, phrases: string[]): string {
  let result = text;
  for (const phrase of phrases) {
    if (!phrase) continue;
    result = result.split(phrase).join("");
  }
  return result.replace(/\s{2,}/g, " ").replace(/^[，,、\s]+|[，,、\s]+$/g, "");
}

export interface PriorityEffortMatch {
  priority?: Priority;
  effort?: Effort;
  phrases: string[];
}

const HIGH_WORDS = [
  "非常急",
  "特别急",
  "很急",
  "急",
  "紧急",
  "高优先级",
  "重要",
  "尽快",
  "马上",
  "优先",
];
const LOW_WORDS = ["不急", "低优先级", "有空再", "顺便", "随便"];
const LARGE_WORDS = [
  "工作量大",
  "工作量很大",
  "很大的工作量",
  "工作量大",
  "复杂",
  "耗时",
  "规模大",
];
const SMALL_WORDS = ["工作量小", "很快", "小事", "简单"];

/** 抽取优先级和工作量标注。 */
export function extractPriorityEffort(raw: string): PriorityEffortMatch {
  const phrases: string[] = [];
  let priority: Priority | undefined;
  let effort: Effort | undefined;

  for (const word of LOW_WORDS) {
    if (priority === undefined && raw.includes(word)) {
      priority = "low";
      phrases.push(word);
      break;
    }
  }
  if (priority === undefined) {
    for (const word of HIGH_WORDS) {
      if (raw.includes(word)) {
        priority = "high";
        phrases.push(word);
        break;
      }
    }
  }
  for (const word of LARGE_WORDS) {
    if (effort === undefined && raw.includes(word)) {
      effort = "large";
      phrases.push(word);
      break;
    }
  }
  if (effort === undefined) {
    for (const word of SMALL_WORDS) {
      if (raw.includes(word)) {
        effort = "small";
        phrases.push(word);
        break;
      }
    }
  }
  return { priority, effort, phrases };
}
