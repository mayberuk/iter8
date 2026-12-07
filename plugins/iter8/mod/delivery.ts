export type RoundPointer = { roundId: string; pageId: string; noteCount: number };

export type AgentDelivery =
  | { kind: 'round'; pointer: RoundPointer; text: string; label?: string }
  | { kind: 'page-message'; messageId: string; pageId: string; text: string };

const POINTER_LINE =
  /^Review round (?<id>R[1-9][0-9]*) from (?<page>[a-z][a-z0-9-]{1,30}) · (?<count>[1-9][0-9]*) (?:(?<= 1 )note|(?<! 1 )notes) — run `iter8 show \k<id>`$/;

const MESSAGE_ID = /^M[1-9][0-9]*$/;
const PAGE_ID = /^[a-z][a-z0-9-]{1,30}$/;
const PAGE_MESSAGE_CLOSE = '</page-message>';
const RECENT_ROUND_LIMIT = 100;

export function isPointerLine(line: string): boolean {
  return typeof line === 'string' && POINTER_LINE.test(line);
}

function pointerLineId(line: string): string | null {
  return POINTER_LINE.exec(line)?.groups?.id ?? null;
}

export function isWellFormed(delivery: AgentDelivery): boolean {
  if (typeof delivery.text !== 'string') return false;
  if (delivery.kind === 'round') {
    return isPointerLine(delivery.text) && pointerLineId(delivery.text) === delivery.pointer.roundId;
  }
  if (!MESSAGE_ID.test(delivery.messageId) || !PAGE_ID.test(delivery.pageId)) return false;
  const open = `<page-message id="${delivery.messageId}" page="${delivery.pageId}">`;
  const at = delivery.text.indexOf(open);
  return at !== -1 && delivery.text.indexOf(PAGE_MESSAGE_CLOSE, at + open.length) !== -1;
}

type OwnerScoped = { session?: { owner: string } };

function submitKey(delivery: AgentDelivery & OwnerScoped & { kind: 'round' }): string {
  const { roundId } = delivery.pointer;
  const owner = delivery.session?.owner;
  if (owner === undefined && delivery.label === undefined) return roundId;
  return JSON.stringify([owner ?? null, delivery.label ?? null, roundId]);
}

export type SubmitQueue<T extends AgentDelivery & OwnerScoped = AgentDelivery> = {
  waiting: readonly T[];
  inFlight: T | null;
  recentlySubmitted: readonly string[];
};

export const emptyQueue: SubmitQueue<never> = { waiting: [], inFlight: null, recentlySubmitted: [] };

export function enqueue<T extends AgentDelivery & OwnerScoped>(
  queue: SubmitQueue<T>,
  deliveries: readonly T[],
): { queue: SubmitQueue<T>; dropped: T[]; reconfirm: string[] } {
  const waiting = [...queue.waiting];
  const pending = new Set<string>();
  const queuedAt = new Map<string, number>();
  waiting.forEach((delivery, index) => {
    if (delivery.kind !== 'round') return;
    pending.add(delivery.pointer.roundId);
    queuedAt.set(delivery.pointer.roundId, index);
  });
  if (queue.inFlight?.kind === 'round') pending.add(queue.inFlight.pointer.roundId);

  const dropped: T[] = [];
  const reconfirm = new Set<string>();
  for (const delivery of deliveries) {
    if (!isWellFormed(delivery)) {
      dropped.push(delivery);
      continue;
    }
    if (delivery.kind === 'round') {
      const { roundId } = delivery.pointer;
      if (pending.has(roundId)) {
        // A queued copy belongs to the owner it was offered to; after a reattach the service re-offers
        // the round to the new owner, so the queued copy must take that owner or its confirmation goes nowhere.
        const index = queuedAt.get(roundId);
        const queued = index === undefined ? undefined : waiting[index];
        if (index !== undefined && queued?.session?.owner !== delivery.session?.owner) waiting[index] = delivery;
        continue;
      }
      if (queue.recentlySubmitted.includes(submitKey(delivery))) {
        reconfirm.add(roundId);
        continue;
      }
      pending.add(roundId);
    }
    waiting.push(delivery);
  }
  return { queue: { ...queue, waiting }, dropped, reconfirm: [...reconfirm] };
}

export function startNext<T extends AgentDelivery & OwnerScoped>(queue: SubmitQueue<T>): { queue: SubmitQueue<T>; submit: T | null } {
  const [head, ...rest] = queue.waiting;
  if (queue.inFlight !== null || head === undefined) return { queue, submit: null };
  return { queue: { ...queue, waiting: rest, inFlight: head }, submit: head };
}

export function finishCurrent<T extends AgentDelivery & OwnerScoped>(queue: SubmitQueue<T>, accepted: boolean): SubmitQueue<T> {
  const recentlySubmitted = accepted && queue.inFlight?.kind === 'round'
    ? [...queue.recentlySubmitted, submitKey(queue.inFlight)].slice(-RECENT_ROUND_LIMIT)
    : queue.recentlySubmitted;
  return { ...queue, inFlight: null, recentlySubmitted };
}
