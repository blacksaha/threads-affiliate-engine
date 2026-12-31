import { prisma } from '@/lib/prisma';

const REFRESH_SOURCE = 'TOKEN_REFRESH';
const REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1000;
const REFRESH_TIMEOUT_MS = 10000;

export interface TokenRefreshResult {
  userId: string;
  status: 'refreshed' | 'skipped' | 'failed';
  expiresInDays?: number;
  error?: string;
}

/**
 * Extends stored Threads long-lived tokens (60 day lifetime) before they expire.
 * Runs at most once per day per user; the last TOKEN_REFRESH SystemLog entry is the
 * marker, so no schema change is needed. Failures also log, which keeps a broken
 * token from being retried on every tick.
 */
export async function refreshThreadsTokensIfDue(): Promise<TokenRefreshResult[]> {
  const results: TokenRefreshResult[] = [];
  const accounts = await prisma.automationSettings.findMany({
    where: { threadsAccessToken: { not: null } },
    select: { userId: true, threadsAccessToken: true },
  });

  for (const acc of accounts) {
    const token = acc.threadsAccessToken;
    if (!token) continue;

    const lastRun = await prisma.systemLog.findFirst({
      where: { userId: acc.userId, source: REFRESH_SOURCE },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    });
    if (lastRun && Date.now() - lastRun.createdAt.getTime() < REFRESH_INTERVAL_MS) {
      results.push({ userId: acc.userId, status: 'skipped' });
      continue;
    }

    try {
      const res = await fetch(
        `https://graph.threads.net/refresh_access_token?grant_type=th_refresh_token&access_token=${encodeURIComponent(token)}`,
        { signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS) }
      );
      const data = await res.json();

      if (!data.access_token) {
        const error = String(data?.error?.message || 'unknown error').slice(0, 200);
        await prisma.systemLog.create({
          data: { userId: acc.userId, level: 'ERROR', source: REFRESH_SOURCE, message: `Threads token refresh failed: ${error}` },
        });
        results.push({ userId: acc.userId, status: 'failed', error });
        continue;
      }

      const expiresInDays = Math.round((data.expires_in || 0) / 86400);
      await prisma.automationSettings.update({
        where: { userId: acc.userId },
        data: { threadsAccessToken: data.access_token, threadsConnected: true },
      });
      await prisma.systemLog.create({
        data: { userId: acc.userId, level: 'INFO', source: REFRESH_SOURCE, message: `Threads token refreshed, valid for ~${expiresInDays} more days` },
      });
      results.push({ userId: acc.userId, status: 'refreshed', expiresInDays });
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      results.push({ userId: acc.userId, status: 'failed', error });
      await prisma.systemLog
        .create({ data: { userId: acc.userId, level: 'ERROR', source: REFRESH_SOURCE, message: `Threads token refresh error: ${error.slice(0, 200)}` } })
        .catch(() => {});
    }
  }

  return results;
}
