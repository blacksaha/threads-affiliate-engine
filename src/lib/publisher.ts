import { prisma } from './prisma';
import { publishThreadChain } from './threads';
import { getPublicImageUrl } from './public-image';

// External APIs can stall; never let a single call hold a cron tick open.
function fetchWithTimeout(input: RequestInfo | URL, init: RequestInit = {}, ms = 20000) {
  return fetch(input, { ...init, signal: init.signal ?? AbortSignal.timeout(ms) });
}

export interface MultiPlatformResult {
  threads?: { success: boolean; id?: string; error?: string };
  facebook?: { success: boolean; id?: string; error?: string };
  x?: { success: boolean; id?: string; error?: string };
}

/**
 * Publishes content to Facebook Page using Graph API
 */
export async function publishToFacebook(
  pageId: string,
  accessToken: string,
  message: string,
  imageUrl?: string | null,
  commentLink?: string | null
) {
  try {
    if (!pageId || !accessToken) {
      return { success: false, error: "Facebook Page ID atau Token belum diisi." };
    }

    // Coba extend Page Access Token ke long-lived jika App ID & App Secret tersedia
    const appId = process.env.FACEBOOK_APP_ID;
    const appSecret = process.env.FACEBOOK_APP_SECRET;
    let activeToken = accessToken;
    if (appId && appSecret) {
      try {
        const exchangeRes = await fetchWithTimeout(`https://graph.facebook.com/v19.0/oauth/access_token?grant_type=fb_exchange_token&client_id=${appId}&client_secret=${appSecret}&fb_exchange_token=${accessToken}`);
        const exchangeData = await exchangeRes.json();
        if (exchangeData.access_token) {
          activeToken = exchangeData.access_token;
        }
      } catch (err) {
        console.warn('[FACEBOOK] Gagal extend token saat posting:', err);
      }
    }

    // Validasi token ke Graph API sebelum posting (mengembalikan error jika expired/invalid)
    const tokenDebugRes = await fetchWithTimeout(`https://graph.facebook.com/v19.0/me?access_token=${activeToken}&fields=id`);
    const tokenDebugData = await tokenDebugRes.json();
    if (tokenDebugData.error) {
      return { success: false, error: `Token invalid/expired: ${tokenDebugData.error.message}` };
    }

    accessToken = activeToken;

    // Determine posting endpoint: use /photos if an image is available so it renders as a real photo post.
    let url: string;
    const body: Record<string, string> = {
      message,
      access_token: accessToken,
    };

    if (imageUrl && imageUrl.startsWith("http")) {
      // Post as a real photo post (visible in the Photos tab and as a large image in the feed).
      url = `https://graph.facebook.com/v19.0/${pageId}/photos`;
      body.url = imageUrl;
      body.caption = message;
      // published=1 ensures it goes to the Page feed rather than a draft album.
      body.published = "1";
    } else {
      // Plain text post when no image is available.
      url = `https://graph.facebook.com/v19.0/${pageId}/feed`;
    }

    const res = await fetchWithTimeout(url, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(body),
    });

    const data = await res.json();
    let createdPostId = data.post_id || data.id;

    // Graceful fallback: If photo upload failed (e.g. invalid/expired image URL), fallback to plain text feed post!
    if (!createdPostId && imageUrl && imageUrl.startsWith("http")) {
      console.warn(`[FACEBOOK] Photo post failed (${JSON.stringify(data)}). Retrying as plain text feed post.`);
      const fallbackUrl = `https://graph.facebook.com/v19.0/${pageId}/feed`;
      const fallbackBody = { message, access_token: accessToken };
      const fallbackRes = await fetchWithTimeout(fallbackUrl, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(fallbackBody),
      });
      const fallbackData = await fallbackRes.json();
      createdPostId = fallbackData.post_id || fallbackData.id;
      if (!createdPostId) {
        return { success: false, error: JSON.stringify(fallbackData) };
      }
    } else if (!createdPostId) {
      return { success: false, error: JSON.stringify(data) };
    }

    // 🎯 FASE 1: Post Affiliate Link in First Comment
    let commentId: string | undefined = undefined;
    if (commentLink) {
      try {
        // Beri jeda 3 detik agar FB selesai memproses gambar dan post ID tersedia di server mereka
        await new Promise(resolve => setTimeout(resolve, 3000));
        
        const commentMsg = `Beli di mana? Link produk promo official ada di sini ya kak: 👇\n${commentLink}`;
        const commentRes = await fetchWithTimeout(`https://graph.facebook.com/v19.0/${createdPostId}/comments`, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            message: commentMsg,
            access_token: accessToken,
          }),
        });
        const commentData = await commentRes.json();
        
        if (commentData.id) {
          commentId = commentData.id;
        } else {
          console.error("FB Comment Error Data:", JSON.stringify(commentData));
        }
      } catch (cErr) {
        console.error("Failed to post FB first comment:", cErr);
      }
    }

    return { success: true, id: createdPostId, commentId };
  } catch (err: any) {
    return { success: false, error: err.message };
  }
}

/**
 * Refreshes an expired X (Twitter) OAuth 2.0 Access Token using its Refresh Token
 */
export async function refreshXAccessToken(account: {
  id: string;
  accountId: string;
  refreshToken?: string | null;
}): Promise<string | null> {
  if (!account.refreshToken) return null;

  try {
    const clientId = process.env.TWITTER_CLIENT_ID || process.env.X_CLIENT_ID || account.accountId;
    const clientSecret = process.env.TWITTER_CLIENT_SECRET || process.env.X_CLIENT_SECRET;

    const headers: Record<string, string> = {
      "Content-Type": "application/x-www-form-urlencoded",
    };

    if (clientId && clientSecret) {
      const basic = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
      headers["Authorization"] = `Basic ${basic}`;
    }

    const bodyParams = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: account.refreshToken,
      client_id: clientId,
    });

    const res = await fetchWithTimeout("https://api.twitter.com/2/oauth2/token", {
      method: "POST",
      headers,
      body: bodyParams,
    });

    const data = await res.json();
    if (data.access_token) {
      const newExpires = new Date(Date.now() + (data.expires_in || 7200) * 1000);
      await prisma.socialAccount.update({
        where: { id: account.id },
        data: {
          accessToken: data.access_token,
          refreshToken: data.refresh_token || account.refreshToken,
          tokenExpiresAt: newExpires,
        },
      });
      return data.access_token;
    } else {
      console.error("Gagal refresh token X:", JSON.stringify(data));
    }
  } catch (err) {
    console.error("Error refreshing X token:", err);
  }
  return null;
}

/**
 * Publishes content to X (Twitter) using Twitter API v2
 */
export async function publishToX(
  accessToken: string,
  text: string
): Promise<{ success: boolean; id?: string; error?: string }> {
  try {
    if (!accessToken) {
      return { success: false, error: "Access token X belum diisi." };
    }

    // Twitter standard post endpoint (API v2)
    const res = await fetchWithTimeout("https://api.twitter.com/2/tweets", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ text }),
    });

    const data = await res.json();
    if (data.data?.id) {
      return { success: true, id: data.data.id };
    }

    return {
      success: false,
      error: data.detail || data.title || JSON.stringify(data),
    };
  } catch (err: any) {
    return { success: false, error: err.message };
  }
}

/**
 * Master Multi-Platform Dispatcher
 */
export async function publishToAllPlatforms(postId: string): Promise<MultiPlatformResult> {
  const post = await prisma.contentPost.findUnique({
    where: { id: postId },
    include: { product: true }
  });

  if (!post) {
    throw new Error("Post not found");
  }

  // CRITICAL IDEMPOTENCY: Don't republish if already published on a platform
  const results: MultiPlatformResult = {};
  const settings = await prisma.automationSettings.findUnique({ where: { userId: post.userId } });

  // 1. Publish to Primary Threads
  if (settings?.threadsUserId && settings?.threadsAccessToken) {
    if (post.threadsPostId) {
      console.log(`[PUBLISHER] Threads already published for post ${postId}. Skipping.`);
      results.threads = { success: true, id: post.threadsPostId };
    } else {
      let chain: string[] = [];
      try {
        const parsed = JSON.parse(post.content || "[]");
        if (Array.isArray(parsed) && parsed.length > 0) {
          chain = parsed;
        } else {
          chain = [post.hook || "", post.body || "", post.cta || ""].filter(Boolean);
        }
      } catch {
        chain = [post.hook || "", post.body || "", post.cta || ""].filter(Boolean);
      }
      const resolvedImageUrl = getPublicImageUrl(post.product?.imageUrl, post.product?.id);
      const tRes = await publishThreadChain(
        settings.threadsUserId,
        settings.threadsAccessToken,
        chain,
        resolvedImageUrl
      );
      results.threads = { success: tRes.success, id: tRes.publishedId, error: tRes.error };
    }
  }

  // 2. Publish to Extra Connected Accounts (Multi-Threads / Facebook / X)
  const extraAccounts = await prisma.socialAccount.findMany({
    where: { userId: post.userId, isActive: true }
  });

  const resolvedImageUrl = getPublicImageUrl(post.product?.imageUrl, post.product?.id);

  for (const acc of extraAccounts) {
    if (acc.platform === "THREADS") {
      if (post.threadsPostId) {
        console.log(`[PUBLISHER] Threads already published for post ${postId}. Skipping extra account.`);
        continue;
      }
      let chain: string[] = [];
      try {
        const parsed = JSON.parse(post.content || "[]");
        if (Array.isArray(parsed) && parsed.length > 0) {
          chain = parsed;
        } else {
          chain = [post.hook || "", post.body || "", post.cta || ""].filter(Boolean);
        }
      } catch {
        chain = [post.hook || "", post.body || "", post.cta || ""].filter(Boolean);
      }
      await publishThreadChain(acc.accountId, acc.accessToken, chain, resolvedImageUrl);
    } else if (acc.platform === "FACEBOOK") {
      if (post.facebookPostId) {
        console.log(`[PUBLISHER] Facebook already published for post ${postId}. Skipping.`);
        continue;
      }
      const fbText = post.fbContent || `${post.hook}\n\n${post.body}\n\n${post.cta}`;
      const fbComment = post.fbComment || post.product?.affiliateUrl;
      const fbRes = await publishToFacebook(acc.accountId, acc.accessToken, fbText, resolvedImageUrl, fbComment);
      results.facebook = fbRes;
      // Update post with FB id if success
      if (fbRes.success && fbRes.id) {
        await prisma.contentPost.update({
          where: { id: post.id },
          data: { facebookPostId: fbRes.id },
        });
      }
    } else if (acc.platform === "X") {
      if (post.xPostId) {
        console.log(`[PUBLISHER] X already published for post ${postId}. Skipping.`);
        continue;
      }
      let activeToken = acc.accessToken;

      // Auto-refresh token jika mendekati kadaluarsa (sisa 5 menit) atau sudah expired
      if (
        acc.refreshToken &&
        acc.tokenExpiresAt &&
        new Date(acc.tokenExpiresAt).getTime() - Date.now() < 5 * 60 * 1000
      ) {
        const refreshed = await refreshXAccessToken(acc);
        if (refreshed) activeToken = refreshed;
      }

      // Prioritize explicit X content, fallback to generated blocks. Include Affiliate URL!
      let xText = post.xContent;
      if (!xText) {
        xText = `${post.hook}\n\n${post.cta}\n${post.product?.affiliateUrl || ""}`;
      }
      
      // Strict 280 character limit handling for X free tier
      if (xText.length > 280) {
        const linkStr = post.product?.affiliateUrl ? `\n${post.product.affiliateUrl}` : "";
        const maxLen = 280 - linkStr.length - 3;
        xText = xText.substring(0, maxLen) + "..." + linkStr;
      }

      const xRes = await publishToX(activeToken, xText);
      results.x = xRes;
      // Update post with X id if success
      if (xRes.success && xRes.id) {
        await prisma.contentPost.update({
          where: { id: post.id },
          data: { xPostId: xRes.id },
        });
      }
    }
  }

  return results;
}
