/**
 * "一起讨论": a question a few employees of a group think through together. It always ends. Round 1 each proposes on
 * its own, round 2 each looks for what is wrong with the others' proposals, then one of them sums up. When the time is
 * up without that, the proposals themselves are put to the people as the options to choose from.
 */
export interface TopicTurn { round: number; employeeId: string; taskId: string; text: string | null; absent?: boolean }

export interface TopicConclusion {
  kind: 'conclusion' | 'options';
  text: string;
  options: string[];
  /** The employee that summed up, the person who decided, or 'system' when the time ran out. */
  by: string;
  at: string;
}

export interface Topic {
  id: string;
  question: string;
  participants: string[];
  summarizer: string;
  rounds: number;
  round: number;
  stage: 'discussing' | 'summing' | 'closed';
  tenantId: string;
  createdByUserId: string;
  createdAt: string;
  dueAt: string;
  clientMessageId: string;
  turns: TopicTurn[];
  summaryTaskId: string | null;
  conclusion: TopicConclusion | null;
}

/** On a task: which discussion it is a turn in. round 0 is the summing up. */
export interface TopicRef { id: string; round: number }

export const TOPIC_ROUNDS = 2;
export const TOPIC_MAX_ROUNDS = 3;
export const TOPIC_MINUTES = 10;
export const TOPIC_MAX_MINUTES = 7 * 24 * 60;
export const TOPIC_MAX_PEOPLE = 6;
export const TOPIC_MAX_OPEN = 5;
/** Closed discussions kept on a group. */
export const TOPIC_KEEP = 50;
const TURN_CHARS = 3000;

/** The last part of the time is for summing up: a third of it, at most three minutes. */
export function summingStarts(topic: Pick<Topic, 'createdAt' | 'dueAt'>): number {
  const due = Date.parse(topic.dueAt);
  return due - Math.min(3 * 60_000, (due - Date.parse(topic.createdAt)) / 3);
}

/** Everyone who spoke in this round has nothing more to add. */
export function nothingToAdd(texts: readonly string[]): boolean {
  return texts.length > 0 && texts.every((text) => /^[\s*「]*(同意|跳过|没有(新|补充|异议)|无异议)/u.test(text));
}

const said = (topic: Topic, name: (id: string) => string, round?: number) => topic.turns
  .filter((turn) => turn.text && (round === undefined || turn.round === round))
  .map((turn) => `@${name(turn.employeeId)}（第 ${turn.round} 轮）：\n${turn.text!.slice(0, TURN_CHARS)}`).join('\n\n');

/** What the employee is asked in its turn. */
export function topicPrompt(topic: Topic, round: number, name: (id: string) => string): string {
  const head = `群里在一起讨论：「${topic.question}」`;
  const rule = '这是讨论，不是任务：只说看法，不要改文件、不要对外操作、不要 @ 别人、不要再开新的讨论。只发言这一次，简短、直接。';
  if (round === 0) {
    const missing = topic.turns.filter((turn) => turn.absent).map((turn) => `@${name(turn.employeeId)}（第 ${turn.round} 轮）`);
    return [
      `${head}。发言已经结束，由你汇总。`,
      `大家说的：\n\n${said(topic, name)}`,
      missing.length ? `没有按时发言，按缺席处理：${missing.join('、')}。` : '',
      '第一行必须以「结论：」或「待决：」开头。能定下来就写「结论：」，说明推荐方案、理由、保留的反对意见和下一步。仍有分歧就写「待决：」，一句话说明分歧，然后每行一个选项（1. 2. 3.），由群主选。不要为了一致而省略反对意见。',
      rule,
    ].filter(Boolean).join('\n\n');
  }
  if (round === 1) return [`${head}。第 1 轮，一共 ${topic.rounds} 轮。`, '请独立提出你的方案，写清依据、代价和最大的风险。不要等别人，也不用照顾别人的看法。', rule].join('\n\n');
  return [
    `${head}。第 ${round} 轮，一共 ${topic.rounds} 轮。`,
    `上一轮大家说的：\n\n${said(topic, name, round - 1)}`,
    '请只补充新的依据，或指出上面方案里的问题：同意什么、不同意什么、漏了什么。没有新内容就只回复「同意」并说明同意哪一个。',
    rule,
  ].join('\n\n');
}

const OPTION = /^\s*(?:[-*•]|\d{1,2}[.、)）]|[A-Da-d][.、:：)）])\s*(.+)$/u;

/** What the one summing up wrote, read as a conclusion or as options for the people to choose from. */
export function readConclusion(text: string, by: string, at: string, fallback: string[]): TopicConclusion {
  const open = /^[\s*#]*待决/u.test(text);
  const options = open ? text.split(/\r?\n/).flatMap((line) => OPTION.exec(line)?.[1]?.trim().slice(0, 400) ?? []) : [];
  return { kind: open ? 'options' : 'conclusion', text: text.trim().slice(0, 6000), options: open && !options.length ? fallback : options.slice(0, 8), by, at };
}

/** When nobody summed up in time: each one's last word is an option. There is always something to choose from. */
export function fallbackOptions(topic: Topic, name: (id: string) => string): string[] {
  const last = topic.participants.flatMap((id) => {
    const turns = topic.turns.filter((turn) => turn.employeeId === id && turn.text && !nothingToAdd([turn.text]));
    const text = turns.at(-1)?.text?.replace(/\s+/g, ' ').trim();
    return text ? [`@${name(id)}：${text.length > 200 ? `${text.slice(0, 199)}…` : text}`] : [];
  });
  return last.length ? last : ['重新开一次讨论，给更多时间', '由群主直接决定'];
}
