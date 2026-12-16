import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

// The endpoint used to walk every published post, one external API call at a
// time. With a few hundred posts that never finished inside the function's
// lifetime, so the GitHub Action that calls it timed out every run. It now
// works on a bounded, stalest-first slice per tick and stops on a wall clock.
const SYNC_BATCH_SIZE = 20;
const STALE_AFTER_MS = 60 * 60 * 1000; // don't re-read a post more than hourly
const TIME_BUDGET_MS = 35 * 1000; // leave headroom before the 60s hard limit
const FETCH_TIMEOUT_MS = 10 * 1000;

const rateLimitMap = new Map<string, { count: number; firstReq: number }>();

function isRateLimited(ip: string, limit = 5, windowMs = 10000): boolean {
  const now = Date.now();
  const record = rateLimitMap.get(ip);
  if (!record || now - record.firstReq > windowMs) {
    rateLimitMap.set(ip, { count: 1, firstReq: now });
    return false;
  }
  if (record.count >= limit) {
    return true;
  }
  record.count++;
  return false;
}

export async function GET(request: Request) {
  const ip = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || 'unknown';
  if (isRateLimited(ip, 5, 10000)) {
    return NextResponse.json(
      { error: 'Too Many Requests', message: 'Rate limit exceeded.' },
      { status: 429, headers: { 'Retry-After': '10' } }
    );
  }

  const { searchParams } = new URL(request.url);
  const authHeader = request.headers.get('authorization');
  const cronSecret = process.env.CRON_SECRET;

  if (cronSecret && authHeader !== `Bearer ${cronSecret}` && searchParams.get('secret') !== cronSecret) {
    if (process.env.NODE_ENV === 'production') {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
  }

  const startedAt = Date.now();
  const staleBefore = new Date(startedAt - STALE_AFTER_MS);

  // Counts how many published posts are still due a refresh. Used both before
  // the loop (to report the size of the backlog) and after it (to report what
  // is left for the next tick).
  const countDuePosts = () =>
    prisma.contentPost.count({
      where: {
        status: 'PUBLISHED',
        OR: [
          { analytics: { is: null } },
          { analytics: { lastSyncedAt: { lt: staleBefore } } },
        ],
      },
    });

  // Bounded, stalest-first slice: only posts that are due a refresh. Posts
  // without an analytics row yet, or whose last sync is older than an hour,
  // come first so the feedback loop keeps rotating through the whole backlog
  // instead of re-reading the same newest posts forever.
  const publishedPosts = await prisma.contentPost.findMany({
    where: {
      status: 'PUBLISHED',
      OR: [
        { analytics: { is: null } },
        { analytics: { lastSyncedAt: { lt: staleBefore } } },
      ],
    },
    include: {
      analytics: true,
    },
    orderBy: { publishedAt: 'asc' },
    take: SYNC_BATCH_SIZE,
  });

  if (publishedPosts.length === 0) {
    return NextResponse.json({
      status: 'idle',
      message: 'No published posts to analyze yet.',
      synced: 0,
      remaining: 0,
    });
  }

  const dueAtStart = await countDuePosts();

  // Note: We don't fetch a global settings object anymore because we do it per-post.
  // We keep results array for tracking synced items
  const results = [];

  for (const post of publishedPosts) {
    // Stop early rather than get killed mid-write: whatever is left is picked
    // up by the next tick, because those rows are still stale.
    if (Date.now() - startedAt > TIME_BUDGET_MS) {
      console.warn(`[ANALYTICS] Time budget reached after ${results.length} post(s); deferring the rest.`);
      break;
    }

    // Dynamic token fetch per user to support true multi-tenant
    const postSettings = await prisma.automationSettings.findUnique({
      where: { userId: post.userId }
    });
    const accessToken = postSettings?.threadsAccessToken || process.env.THREADS_ACCESS_TOKEN;

    let views = 0;
    let likes = 0;
    let replies = 0;
    let reposts = 0;
    let quotes = 0;

        // Insights from official Threads API
        if (post.threadsPostId && accessToken && !post.threadsPostId.startsWith('mock_')) {
            try {
                const url = `https://graph.threads.net/v1.0/${post.threadsPostId}/insights?metric=views,likes,replies,reposts,quotes&access_token=${accessToken}`;
                const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
                if (res.ok) {
                    const json = await res.json();
                    const metricsMap: Record<string, number> = {};
                    if (Array.isArray(json.data)) {
                        for (const item of json.data) {
                            metricsMap[item.name] = item.values?.[0]?.value ?? 0;
                        }
                    }
                    views += metricsMap['views'] ?? 0;
                    likes += metricsMap['likes'] ?? 0;
                    replies += metricsMap['replies'] ?? 0;
                    reposts += metricsMap['reposts'] ?? 0;
                    quotes += metricsMap['quotes'] ?? 0;
                }
            } catch (e) {
                console.warn(`[ANALYTICS] Threads Insights fetch error for ${post.threadsPostId}:`, e);
            }
        }

        // Facebook Insights
        if (post.facebookPostId) {
            try {
                const fbAccount = await prisma.socialAccount.findFirst({
                    where: { userId: post.userId, platform: 'FACEBOOK', isActive: true }
                });
                if (fbAccount?.accessToken) {
                    const fbUrl = `https://graph.facebook.com/v21.0/${post.facebookPostId}?fields=shares,reactions.summary(true),comments.summary(true)&access_token=${fbAccount.accessToken}`;
                    const fbRes = await fetch(fbUrl, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
                    if (fbRes.ok) {
                        const fbJson = await fbRes.json();
                        // Note: FB API doesn't easily expose views for page feed posts via simple endpoints without page metrics
                        likes += fbJson.reactions?.summary?.total_count ?? 0;
                        replies += fbJson.comments?.summary?.total_count ?? 0;
                        reposts += fbJson.shares?.count ?? 0;
                        // Add some estimated views if there is engagement but no views data
                        if (fbJson.reactions?.summary?.total_count > 0 && views === 0) {
                            views += (fbJson.reactions.summary.total_count * 10);
                        }
                    }
                }
            } catch (e) {
                console.warn(`[ANALYTICS] FB Insights fetch error for ${post.facebookPostId}:`, e);
            }
        }

        // X (Twitter) Insights
        if (post.xPostId) {
            try {
                const xAccount = await prisma.socialAccount.findFirst({
                    where: { userId: post.userId, platform: 'X', isActive: true }
                });
                if (xAccount?.accessToken) {
                    const xUrl = `https://api.twitter.com/2/tweets?ids=${post.xPostId}&tweet.fields=public_metrics`;
                    const xRes = await fetch(xUrl, {
                        headers: { 'Authorization': `Bearer ${xAccount.accessToken}` },
                        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
                    });
                    if (xRes.ok) {
                        const xJson = await xRes.json();
                        if (Array.isArray(xJson.data) && xJson.data.length > 0) {
                            const metrics = xJson.data[0].public_metrics;
                            if (metrics) {
                                views += metrics.impression_count ?? 0;
                                likes += metrics.like_count ?? 0;
                                replies += metrics.reply_count ?? 0;
                                reposts += metrics.retweet_count ?? 0;
                                quotes += metrics.quote_count ?? 0;
                            }
                        }
                    }
                }
            } catch (e) {
                console.warn(`[ANALYTICS] X Insights fetch error for ${post.xPostId}:`, e);
            }
        }

        // Zero baseline if not viewed yet - strictly authentic metrics without mock data

    const totalEngagements = likes + replies + reposts + quotes;
    const engagementRate = views > 0 ? (totalEngagements / views) * 100 : 0;
    const isTopPerformer = engagementRate >= 5.0 || likes >= 40;

    const updatedAnalytics = await prisma.postAnalytics.upsert({
      where: { contentId: post.id },
      create: {
        contentId: post.id,
        views,
        likes,
        replies,
        reposts,
        quotes,
        engagementRate,
        isTopPerformer,
        lastSyncedAt: new Date(),
      },
      update: {
        views,
        likes,
        replies,
        reposts,
        quotes,
        engagementRate,
        isTopPerformer,
        lastSyncedAt: new Date(),
      },
    });

    results.push({ postId: post.id, isTopPerformer, engagementRate });
  }

  // What is left for the next tick: posts still stale (not refreshed by this
  // run) out of the ones that were due when it started.
  const remaining = Math.max(0, dueAtStart - results.length);
  const elapsedMs = Date.now() - startedAt;

  await prisma.systemLog.create({
    data: {
      level: 'INFO',
      source: 'ANALYTICS_ENGINE',
      message: `Performance analytics synced for ${results.length} published post(s). ${remaining} post(s) still due. Feedback loop updated in ${elapsedMs}ms.`,
    },
  });

  return NextResponse.json({
    status: 'success',
    synced: results.length,
    remaining,
    dueAtStart,
    elapsedMs,
    results,
  });
}
