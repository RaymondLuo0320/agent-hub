import type { HistoryPage, HistoryReadOptions, SessionMessage } from '../../shared/types.ts';

export type HubHistoryPage = HistoryPage & { offline: boolean; cached?: boolean };

export const recentTurns = 4;
export const recentLimit = 24;

export function validHistoryOptions({ beforeSeq, fromSeq, limit }: HistoryReadOptions): boolean {
  const validCursor = (value: number | undefined) => value === undefined || Number.isSafeInteger(value) && value >= 0;
  return validCursor(beforeSeq) && validCursor(fromSeq) && (beforeSeq === undefined || fromSeq === undefined)
    && (limit === undefined || Number.isSafeInteger(limit) && limit >= 1 && limit <= 500);
}

export function cachedHistory(
  recent: SessionMessage[], generation: string, throughSeq: number, offline: boolean, options: HistoryReadOptions,
): HubHistoryPage {
  const limit = options.limit ?? recentLimit;
  const { beforeSeq, fromSeq } = options;
  const matching = recent.filter(({ seq }) => (beforeSeq === undefined || seq < beforeSeq) && (fromSeq === undefined || seq > fromSeq));
  const messages = fromSeq === undefined ? matching.slice(-limit) : matching.slice(0, limit);
  const hasMore = matching.length > messages.length;
  const nextBeforeSeq = fromSeq === undefined && hasMore ? messages[0]?.seq : undefined;
  return { messages, generation, throughSeq, hasMore, nextBeforeSeq, offline, cached: recent.length > 0 };
}
