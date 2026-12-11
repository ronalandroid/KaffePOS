// src/components/report/useReportTransactions.ts — the transactions a report period
// needs, loaded in full from the server. The store only keeps the newest 500 sales,
// which cuts monthly and custom reports short on a busy outlet or a fresh device.
import { useEffect, useMemo, useState } from 'react';
import { getAllTransactionsInRange } from '@/lib/backendApi';
import { mergeById } from '@/store/merge';
import type { Transaction } from '@/types';
import type { Period } from './reportFormat';

export type ReportTransactionsStatus = 'local' | 'loading' | 'complete' | 'truncated' | 'failed';

function startOfLocalDay(date: Date) {
  const copy = new Date(date);
  copy.setHours(0, 0, 0, 0);
  return copy;
}

/**
 * Date range to load for a report period. It also covers the trend chart, which looks
 * back further than the period itself (8 days for "Hari Ini", 14 days for "Bulan Ini").
 */
export function getReportFetchRange(
  period: Period,
  customStart: string,
  customEnd: string,
  now = new Date(),
): { from: string | null; to: string | null } {
  const daysAgo = (days: number) => {
    const date = startOfLocalDay(now);
    date.setDate(date.getDate() - days);
    return date;
  };

  if (period === 'harian' || period === 'mingguan') {
    return { from: daysAgo(7).toISOString(), to: null };
  }
  if (period === 'bulanan') {
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
    const trendStart = daysAgo(13);
    const from = monthStart < trendStart ? monthStart : trendStart;
    return { from: from.toISOString(), to: null };
  }
  if (period === 'custom') {
    const from = new Date(`${customStart}T00:00:00`);
    const to = new Date(`${customEnd}T23:59:59.999`);
    return {
      from: Number.isFinite(from.getTime()) ? from.toISOString() : null,
      to: Number.isFinite(to.getTime()) ? to.toISOString() : null,
    };
  }
  return { from: null, to: null };
}

export function useReportTransactions(input: {
  storeId: string | null;
  isOnline: boolean;
  localTransactions: Transaction[];
  period: Period;
  customStart: string;
  customEnd: string;
}) {
  const { storeId, isOnline, localTransactions, period, customStart, customEnd } = input;
  const range = useMemo(
    () => getReportFetchRange(period, customStart, customEnd),
    // Recompute when the period inputs change, not on every render's new Date().
    [period, customStart, customEnd],
  );
  const [remote, setRemote] = useState<{ key: string; items: Transaction[]; truncated: boolean } | null>(null);
  const [failedKey, setFailedKey] = useState<string | null>(null);
  const requestKey = `${storeId ?? ''}|${range.from ?? ''}|${range.to ?? ''}`;

  useEffect(() => {
    if (!storeId || !isOnline) return;
    let cancelled = false;
    getAllTransactionsInRange(storeId, range)
      .then((result) => {
        if (cancelled) return;
        setRemote({ key: requestKey, items: result.items, truncated: result.truncated });
        setFailedKey(null);
      })
      .catch(() => {
        if (!cancelled) setFailedKey(requestKey);
      });
    return () => {
      cancelled = true;
    };
  }, [isOnline, range, requestKey, storeId]);

  const current = remote?.key === requestKey ? remote : null;
  // Server rows win; local rows fill in sales still waiting in the offline queue.
  const transactions = useMemo(
    () => (current ? mergeById(current.items, localTransactions) : localTransactions),
    [current, localTransactions],
  );

  let status: ReportTransactionsStatus;
  if (!storeId || !isOnline) status = 'local';
  else if (failedKey === requestKey) status = 'failed';
  else if (!current) status = 'loading';
  else status = current.truncated ? 'truncated' : 'complete';

  return { transactions, status };
}
