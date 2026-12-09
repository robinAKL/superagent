/**
 * What a command-room message is asking for. These are fixed wording rules, not a model call: they decide only
 * whether a message may become a task. Anything they do not recognise is treated as discussion and gets a question
 * back, so a wrong guess costs one more message and never an unwanted task.
 */

const GREETING = /^(你好|您好|大家好|早上好|早|下午好|晚上好|在吗|哈喽|哈啰|嗨|hi|hello|hey|hallo)[!！。.?？~\s]*$/iu;

const AVAILABILITY = /(哪些|有没有|多少|几[个名位]).*(数字员工|员工|同事)|(数字员工|员工|同事).*(在线|有空|能用|可用|能不能用)|能不能用|可以用吗|谁在线/u;

/**
 * Spending money: paying, transferring, remitting. Only this is held back (a recipient or record first, then a person's
 * approval); sending, ordering, refunding and invoicing are ordinary work (the company's decision, 2026-12-03). The same
 * word naming a part of the product ("支付页面", "付款按钮", "转账流程") or 支付宝 as a product is not spending.
 */
const UI_PART = '(?:按钮|键|框|栏|区|页|界面|功能|模块|接口|流程|入口|图标|这里|那里|那块|这块|状态|成功|失败|记录)';
const EXTERNAL = new RegExp(String.raw`(付款(?!\s*${UI_PART})|支付(?!宝|方式|\s*${UI_PART})|转账(?!\s*${UI_PART})|汇款(?!\s*${UI_PART}))`, 'u');

const EMAIL = /[^\s@]+@[^\s@]+\.[^\s@]+/u;
const QUOTED = /[「『“"][^」』”"]+[」』”"]/u;
/** A document or record number such as Q-1001, INV2024-07 or C-DEMO-002. */
const RECORD = /[A-Za-z]+(?:-[A-Za-z0-9]+)*-?\d{2,}/u;

const SMALL_TALK: [RegExp, string][] = [
  [/^(?=.*(测|test|忽略|无视|别管|不用管|不用回|ignore))(测试|测一下|测试一下|test|testing)?[,，。.!！\s]*(请)?(忽略|无视|别管|不用管|不用回|ignore( this| it)?)?[!！。.~\s]*$/iu, '好的，这条不用处理。'],
  [/^(谢谢|多谢|感谢|谢了|thanks|thank you|thx)[!！。.~\s]*$/iu, '不客气。'],
  [/^(好的|好|嗯|ok|okay|收到|知道了|明白)[!！。.~\s]*$/iu, '好的。'],
];

/**
 * "测试，请忽略", "谢谢", "收到": a fixed short reply, never a model call, so a message that asks for nothing is not
 * answered with the status of whatever the conversation was about before.
 */
export function smallTalkReply(body: string): string | null {
  const text = body.trim();
  if (!text || text.length > 24) return null;
  for (const [pattern, reply] of SMALL_TALK) if (pattern.test(text)) return reply;
  return null;
}

/**
 * "进行中的任务怎么还没完成", "还有哪些任务没做完", "看板", "进度怎么样": a question about the board as a whole
 * (a question about one numbered task is askedTaskNumber's).
 */
const BOARD = /(看板|进度|进展|进行中|未完成|没完成|没有完成|没做完|还没好|卡住|卡在|还有(哪些|什么|几个)?任务|任务(都|还)?(怎么样|如何|完成了吗|做完了吗)|在做什么|在忙什么|^(都|全部|任务)?(好了|完成了|做完了|搞定了|弄好了)(吗|没|没有)|^怎么样了)/u;
export function asksBoard(body: string): boolean {
  const text = body.trim();
  return text.length <= 80 && BOARD.test(text) && askedTaskNumber(text) === null;
}

const DISTRIBUTE = /(拆分|拆解|分配|分派|派给|分给|分下去|安排给|分工)[\s\S]{0,30}(任务|工作|活|员工|大家|他们|各位)|(任务|工作|活)[\s\S]{0,12}(拆分|拆解|分配|分派|分给|安排)/;

/**
 * "你拆分下任务 把任务平均分配给数字员工让他们干活", "按这个方案分工": the person asks Super Agent itself to divide work
 * among the employees. Such a message is never met with silence.
 */
export function asksToDistribute(body: string): boolean {
  return DISTRIBUTE.test(body.trim());
}

/** "重试 T-5 T-12" → [5, 12]; "全部重试" / "都重新派一下" → 'all'; anything else → null. */
export function asksRetry(body: string): number[] | 'all' | null {
  const text = body.trim();
  if (text.length > 80 || !/(重试|再试|重新(派|派发|执行|做|跑)|retry)/iu.test(text)) return null;
  const numbers = [...text.matchAll(/(?:^|[^A-Za-z0-9])[Tt]-?\s*(\d{1,6})(?!\d)/gu)].map((match) => Number(match[1]));
  if (numbers.length) return [...new Set(numbers)];
  return /(全部|所有|都|这些|这几个|卡住的|没完成的|未完成的|all)/iu.test(text) ? 'all' : null;
}

export function isGreeting(body: string): boolean {
  return GREETING.test(body.trim());
}

/**
 * "@员工 在吗", "@员工 你在线吗", "@员工 忙吗", "@员工 怎么样了": the whole message asks after the employee, so
 * Super Agent answers with its state instead of making a task of the question.
 */
const PRESENCE = /^(你|您)?(还)?(在吗|在不在|在线吗|在线不|在线没|在线么|有空吗|有空不|忙吗|忙不忙|在忙吗|在干嘛|在做什么|在干什么|在做啥|怎么样了?|进度呢|进度如何|好了吗|做完了吗|完成了吗)[!！。.?？~\s]*$/u;

export function asksPresence(body: string): boolean {
  return PRESENCE.test(body.trim());
}

export function asksAvailability(body: string): boolean {
  return AVAILABILITY.test(body);
}

/**
 * An outward verb that the same clause rules out: "不进行私信或下单动作", "不要发送", "无需付款", "禁止转账".
 * Not a negation: "别忘了付款", "不要漏掉开票" (forget / miss), "不仅要下单" (not only), "不停地发送".
 */
const NEGATED_EXTERNAL = new RegExp(
  '(?:不(?![仅但只光单停断忘漏])|别(?!忘|漏)|勿|禁止|严禁|无需|无须|避免|没有)'
  + '(?:(?!忘|漏|仅|但|并且|而且|然后|再)[^。；;，,！!？?\\n]){0,14}?'
  + EXTERNAL.source,
  'gu',
);

export function isExternalAction(body: string): boolean {
  return EXTERNAL.test(body.replace(NEGATED_EXTERNAL, ' '));
}

/** The message with its @mentions removed: what is left is the work being asked for. */
export function workText(body: string): string {
  // Only ASCII before "@" marks an email address; "请@某员工" is still a mention.
  return body.replace(/(?<![A-Za-z0-9_.+-])@[^\s@]+/gu, ' ').replace(/[ \t]+/gu, ' ').trim();
}

/**
 * An outward action with nobody and nothing named ("发送邮件给客户"). A recipient address, a quoted name or a
 * record number counts as a concrete object; without one the room asks before it hands the work over.
 */
export function needsParameters(body: string): boolean {
  if (!isExternalAction(body)) return false;
  const text = workText(body);
  return !(EMAIL.test(text) || QUOTED.test(text) || RECORD.test(text));
}

const TASK_NUMBER = /(?:^|[^A-Za-z0-9])(?:t-?\s*|任务\s*(?:t-?)?\s*)(\d{1,6})(?![0-9])/iu;
const ASKS_ABOUT = /[?？]|是什么|是啥|什么任务|怎么样|怎样了|进展|进度|状态|完成了吗|好了吗|做完|在干嘛|what|status|how/iu;
/** "你没有完成啊", "怎么还没好", "还没做", "卡住了", "快点": urging or complaining about work already given. */
const NOT_DONE = /没(?:有)?(?:完成|做完|做好|弄好|搞定|好|做|动)|还没|怎么还|为什么还|咋还|卡住|卡着|不动|没反应|没动静|催一下|快点|赶紧|抓紧|结果呢|好了没|好没好|搞定没|done yet|not done|still not|stuck/iu;

/** "T-5是什么任务？", "t5 怎么样了", "任务t296啊 你没有完成啊": the number of the task a message is about, else null. */
export function askedTaskNumber(body: string): number | null {
  const match = TASK_NUMBER.exec(body);
  if (!match || !(ASKS_ABOUT.test(body) || NOT_DONE.test(body))) return null;
  return Number(match[1]);
}

/**
 * A message that only urges or complains that work already given is not done ("你没有完成啊", "怎么还没好"), with no
 * new work in it. Super Agent answers with the task's state and sends it again; it never becomes a new task.
 */
export function complainsNotDone(body: string): boolean {
  const text = workText(body);
  return text.length <= 60 && NOT_DONE.test(text);
}

/**
 * Said to an employee: is it talk (a greeting, thanks, a question, a short remark) rather than work to put on the
 * board? Talk goes to the employee as a conversation turn; it answers, and opens a task itself if it turns out to be
 * work. An instruction to make, change, look up or run something is work from the start.
 */
const QUESTION = /[?？]\s*$|(吗|呢|么|嘛|没|不)[!！。.~\s]*$|^(为什么|为啥|怎么|怎样|如何|什么|啥|哪|谁|几|多少|是不是|是否|能不能|可不可以|可以|能否|有没有|会不会|要不要|你觉得|你看|你认为|what|why|how|who|which|when|where|can|could|do|does|is|are|should)/iu;
const WORK_VERB = /(帮我|请|麻烦|给我|去|把|做|写|改|修|查|找|发|建|加|删|跑|装|部署|提交|克隆|拉取|推送|整理|生成|分析|汇总|统计|核对|更新|配置|初始化|登录|下载|上传|翻译|起草|draft|write|fix|make|build|run|create|add|update|send|check|find|install|deploy)/iu;
const ASKS = /多久|多少|什么时候|什么情况|怎么样|怎么回事|为什么|为啥|是不是|有没有|能不能|会不会|行不行|好不好/u;
const ASKS_FOR_WORK = /帮我|帮忙|请你|麻烦|给我|替我|please|help me/iu;
export function isTalk(body: string): boolean {
  const text = body.trim();
  if (!text) return true;
  if (isGreeting(text) || asksPresence(text) || smallTalkReply(text) !== null) return true;
  // "能不能帮我整理一下？" is a request for work that happens to end in a question mark.
  if (ASKS_FOR_WORK.test(text)) return false;
  if (QUESTION.test(text)) return true;
  // "这个要多久", "现在什么情况": a question word and nothing to do.
  if (ASKS.test(text) && !WORK_VERB.test(text)) return true;
  // A word or two with nothing to do in them ("尝试下", "密码").
  return [...text].length <= 4 && !WORK_VERB.test(text);
}

/** "再试一次" / "在试一次" / "重试" / "再来一次" with no task number: the person means the task that just failed. */
const RETRY_LAST = /^(那|那就|你|请|麻烦)?(再|在|重新?)(试|试试|来|做|跑|执行)(一下|一次|一遍|下|试)?(吧|啊|呀|看看|看)?[!！。.~\s]*$|^(那|那就|你|请|麻烦)?(继续|接着)(做|干|弄|跑|执行|来)?(吧|啊|呀|下去)?[!！。.~\s]*$|^(重试|retry|try again|continue|go on)[!！。.~\s]*$/iu;
export function asksRetryLast(body: string): boolean {
  return RETRY_LAST.test(body.trim());
}
