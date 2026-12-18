import type {
  Group,
  Message,
  Seat,
  WakeDecision,
  WakeRules,
} from './types.js';

/** §9.1.1 defaults — ordinary chat stays quiet. */
export const DEFAULT_WAKE_RULES: WakeRules = {
  mentions: true,
  tasks: true,
  turns: true,
  leadUndirected: false,
  discussion: true,
  everyMessages: 0,
  systemEvents: false,
};

export function resolveWakeRules(
  seat: Pick<Seat, 'wakeRules' | 'isLead'>,
  groupDefaults?: Partial<WakeRules>,
): WakeRules {
  const base: WakeRules = {
    ...DEFAULT_WAKE_RULES,
    ...groupDefaults,
    ...(seat.wakeRules ?? {}),
  };
  // Lead gets undirected human messages unless explicitly disabled.
  if (seat.isLead && seat.wakeRules?.leadUndirected === undefined && groupDefaults?.leadUndirected === undefined) {
    return { ...base, leadUndirected: true };
  }
  return base;
}

function nameVariants(name: string): string[] {
  const trimmed = name.trim();
  const base = trimmed.replace(/\s*\(\d+\)\s*$/, '').trim();
  return base && base !== trimmed ? [trimmed, base] : [trimmed];
}

/** Names mentioned as `@Name` in roster order. */
export function mentionedNames(text: string, names: readonly string[]): string[] {
  if (!text) return [];
  const lower = text.toLowerCase();
  return names.filter(
    (name) => text.includes(`@${name}`) || lower.includes(`@${name.toLowerCase()}`),
  );
}

export function hasMentionSyntax(text: string): boolean {
  if (!text) return false;
  return /(^|[\s(（[【{<"'“‘*_>])@[\p{L}\p{N}]/u.test(text);
}

export function messageMentionsSeat(
  message: Pick<Message, 'text' | 'mentions'>,
  seat: Pick<Seat, 'id' | 'displayName'>,
): boolean {
  if (message.mentions?.includes(seat.id) || message.mentions?.includes(seat.displayName)) {
    return true;
  }
  return mentionedNames(message.text ?? '', nameVariants(seat.displayName)).length > 0;
}

export function messageIsAddressed(
  message: Pick<Message, 'text' | 'mentions' | 'replyTo' | 'targetSeatId' | 'targetDisplayName' | 'kind'>,
  seat: Pick<Seat, 'id' | 'displayName'>,
  opts: { replyAuthorSeatId?: string } = {},
): boolean {
  if (message.targetSeatId === seat.id) return true;
  if (
    message.targetDisplayName
    && nameVariants(seat.displayName).some(
      (v) => v.toLowerCase() === message.targetDisplayName!.toLowerCase(),
    )
  ) {
    return true;
  }
  if (message.replyTo?.authorSeatId === seat.id) return true;
  if (opts.replyAuthorSeatId && message.replyTo?.id && opts.replyAuthorSeatId === seat.id) {
    return true;
  }
  return messageMentionsSeat(message, seat);
}

export type WakeEvent =
  | { type: 'message'; message: Message; ordinaryIndex?: number }
  | { type: 'task'; seatIds: string[] }
  | { type: 'turn'; seatId: string }
  | { type: 'discussion'; seatIds: string[] }
  | { type: 'system'; namedSeatIds?: string[] };

function isOrdinaryChat(message: Message): boolean {
  return message.kind === 'chat' || message.kind === 'status';
}

/**
 * Who should wake for an event under §9.1.1.
 * Undirected human chat with no Lead → nobody.
 */
export function whoWakes(event: WakeEvent, group: Group): WakeDecision[] {
  return group.seats.map((seat) => decideWake(event, seat, group));
}

export function wakesSeat(event: WakeEvent, seat: Seat, group: Group): boolean {
  return decideWake(event, seat, group).wake;
}

function decideWake(event: WakeEvent, seat: Seat, group: Group): WakeDecision {
  const rules = resolveWakeRules(
    { ...seat, isLead: seat.isLead || seat.id === group.leadSeatId },
    undefined,
  );
  const base = { seatId: seat.id, displayName: seat.displayName };

  if (event.type === 'task') {
    const hit = event.seatIds.includes(seat.id);
    return { ...base, reason: 'task', wake: hit && rules.tasks };
  }
  if (event.type === 'turn') {
    const hit = event.seatId === seat.id;
    return { ...base, reason: 'turn', wake: hit && rules.turns };
  }
  if (event.type === 'discussion') {
    const hit = event.seatIds.includes(seat.id);
    return { ...base, reason: 'discussion', wake: hit && rules.discussion };
  }
  if (event.type === 'system') {
    const named = event.namedSeatIds?.includes(seat.id) ?? false;
    return { ...base, reason: named ? 'target' : 'none', wake: named || rules.systemEvents };
  }

  const message = event.message;
  if (message.kind === 'system') {
    const named =
      message.targetSeatId === seat.id
      || messageMentionsSeat(message, seat);
    return { ...base, reason: named ? 'target' : 'none', wake: named || rules.systemEvents };
  }

  if (message.targetSeatId === seat.id || messageIsAddressed(message, seat)) {
    const reason =
      message.replyTo?.authorSeatId === seat.id
        ? 'reply_to'
        : messageMentionsSeat(message, seat)
          ? 'mention'
          : 'target';
    return { ...base, reason, wake: rules.mentions };
  }

  // Undirected human message → Lead only (§9.3 #1–2).
  // Agent chat must stay quiet even when kind is 'chat'.
  const undirected =
    !hasMentionSyntax(message.text)
    && !(message.mentions && message.mentions.length)
    && !message.targetSeatId
    && !message.replyTo
    && message.authorIsHuman === true;

  if (undirected && (seat.isLead || seat.id === group.leadSeatId) && rules.leadUndirected) {
    return { ...base, reason: 'lead_undirected', wake: true };
  }

  if (
    rules.everyMessages > 0
    && typeof event.ordinaryIndex === 'number'
    && isOrdinaryChat(message)
    && event.ordinaryIndex > 0
    && event.ordinaryIndex % rules.everyMessages === 0
  ) {
    return { ...base, reason: 'every_messages', wake: true };
  }

  return { ...base, reason: 'none', wake: false };
}

/** Seat ids woken for a listen batch under wakeOn. */
export function filterAddressedMessages(
  messages: Message[],
  seat: Seat,
  group: Group,
  wakeOn: 'any' | 'addressed',
): { early: Message[]; held: Message[] } {
  if (wakeOn === 'any') return { early: messages, held: [] };
  const early: Message[] = [];
  const held: Message[] = [];
  for (const message of messages) {
    if (wakesSeat({ type: 'message', message }, seat, group)) early.push(message);
    else held.push(message);
  }
  return { early, held };
}
