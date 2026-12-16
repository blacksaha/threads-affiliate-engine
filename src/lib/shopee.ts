/**
 * Shopee product metadata resolver.
 * Resolves Shopee short links, extracts shopId/itemId from the redirected URL,
 * then fetches product details via Shopee public API.
 */

export interface ShopeeScrapeResult {
  name?: string;
  price?: string;
  imageUrl?: string;
  platform?: "SHOPEE" | "TIKTOK" | "TOKOPEDIA" | "UNKNOWN";
}

function formatPrice(value: number | string | undefined): string {
  if (value == null) return "";
  const num = typeof value === "number" ? value : Number(value);
  if (isNaN(num)) return String(value);
  return num.toLocaleString("id-ID");
}

// Shopee serves the server-rendered product page (og:title / og:image) only to
// a real mobile browser agent. A social-crawler UA such as facebookexternalhit
// now gets a 403, which is why product names silently came back empty.
const SHOPEE_MOBILE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1";

// Shopee's share-preview renderer only serves product og tags to messaging-app
// crawlers. This UA gets the real product title/image straight from the short
// link page, with no product-page request at all.
const SHARE_PREVIEW_UA = "TelegramBot (like TwitterBot)";

function readOgTag(html: string, property: string): string {
  const re = new RegExp(
    `<meta[^>]+(?:property=["']${property}["'][^>]+content=["']([^"']+)["']|content=["']([^"']+)["'][^>]+property=["']${property}["'])`,
    "i"
  );
  const match = html.match(re);
  return match ? match[1] || match[2] || "" : "";
}

function extractIdsFromRedirectUrl(url: string, htmlContent?: string): { shopId?: string; itemId?: string } | null {
  try {
    // 1. Try URL path matching
    const matchLoc = url.match(/\/(\d+)\/(\d+)/);
    if (matchLoc) {
      return { shopId: matchLoc[1], itemId: matchLoc[2] };
    }

    // 2. Try standard /a-i.shopid.itemid
    const matchAi = url.match(/a-i\.(\d+)\.(\d+)/);
    if (matchAi) {
      return { shopId: matchAi[1], itemId: matchAi[2] };
    }

    // 3. Try parsing from HTML body (httpUrl or deepLinkUrl inside Shopee redirect page)
    if (htmlContent) {
      const matchBody = htmlContent.match(/shopee\.co\.id[\\\/]+[a-zA-Z0-9_-]+[\\\/]+(\d+)[\\\/]+(\d+)/i) ||
                        htmlContent.match(/navigate_url=https%3A%2F%2Fshopee\.co\.id%2F[^%]+%2F(\d+)%2F(\d+)/i) ||
                        htmlContent.match(/\/product[\\\/]+(\d+)[\\\/]+(\d+)/i);
      if (matchBody) {
        return { shopId: matchBody[1], itemId: matchBody[2] };
      }
    }
  } catch {
    // ignore
  }
  return null;
}

export async function scrapeShopeePage(url: string): Promise<ShopeeScrapeResult> {
  const startTime = Date.now();

  try {
    console.log(`[SHOPEE SCRAPER] Resolving short link: ${url}...`);

    // Fast path: Shopee renders the product's og tags on the short-link page
    // itself for messaging-app crawlers (Telegram/WhatsApp/Twitter). This is a
    // ~2KB response, needs no product-page visit, and keeps working where the
    // product page is blocked. facebookexternalhit is NOT in that allowlist.
    try {
      const previewRes = await fetch(url, {
        headers: { "User-Agent": SHARE_PREVIEW_UA },
        signal: AbortSignal.timeout(10000),
      });
      if (previewRes.ok) {
        const previewHtml = await previewRes.text();
        const previewTitle = readOgTag(previewHtml, "og:title");
        const previewDescription = readOgTag(previewHtml, "og:description");
        const previewImage = readOgTag(previewHtml, "og:image");
        const titleName = cleanTitleFromOG(previewTitle);
        const descriptionName = cleanNameFromDescription(previewDescription);
        // Prefer the description when it carries the untruncated name.
        const bestName = descriptionName.length > titleName.length ? descriptionName : titleName;
        const isGenericPreview = !bestName || bestName.includes("Situs Belanja Online Terlengkap");
        console.log(`[SHOPEE SCRAPER] Share preview HTTP ${previewRes.status} | title="${previewTitle.slice(0, 80)}"`);
        if (!isGenericPreview) {
          const cleanName = bestName;
          console.log(`[SHOPEE SCRAPER SUCCESS] Share preview: "${cleanName}" | Image: ${previewImage}`);
          return {
            name: cleanName,
            price: "Cek Promo",
            imageUrl: previewImage || undefined,
            platform: "SHOPEE",
          };
        }
      }
    } catch (e: any) {
      console.warn("[SHOPEE SCRAPER] Share preview failed:", e.message);
    }

    let targetUrl = url;
    let initialHtml = "";

    try {
      const initRes = await fetch(url, {
        redirect: "manual",
        headers: {
          "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1",
        },
        signal: AbortSignal.timeout(6000),
      });

      const loc = initRes.headers.get("location");
      if (loc) {
        targetUrl = loc.startsWith("http") ? loc : new URL(loc, "https://shopee.co.id").toString();
      } else {
        initialHtml = await initRes.text();
        const aMatch = initialHtml.match(/<a[^>]+href=["']([^"']+)["']/i);
        if (aMatch?.[1]) {
          targetUrl = aMatch[1].startsWith("http") ? aMatch[1] : new URL(aMatch[1], "https://shopee.co.id").toString();
        }
      }
    } catch (e: any) {
      console.warn("[SHOPEE SCRAPER] Redirect check failed:", e.message);
    }

    console.log(`[SHOPEE SCRAPER] Target URL after redirect: ${targetUrl}`);

    // Step 2: Extract shopId & itemId
    const ids = extractIdsFromRedirectUrl(targetUrl, initialHtml);

    // Step 3: Fetch the product page with a real mobile browser agent.
    // /product/{shopId}/{itemId} is server-rendered for mobile Safari and
    // carries og:title + og:image, unlike the old a-i. URL fetched as a
    // social crawler (which Shopee now answers with 403).
    if (ids?.itemId && ids.shopId) {
      console.log(`[SHOPEE SCRAPER] Extracted ShopID=${ids.shopId}, ItemID=${ids.itemId}`);
      const canonicalUrl = `https://shopee.co.id/product/${ids.shopId}/${ids.itemId}`;

      try {
        const socialRes = await fetch(canonicalUrl, {
          headers: {
            "User-Agent": SHOPEE_MOBILE_UA,
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            "Accept-Language": "id-ID,id;q=0.9,en-US;q=0.8",
          },
          signal: AbortSignal.timeout(10000),
        });

        const socialHtml = await socialRes.text();
        const realTitle = readOgTag(socialHtml, "og:title");
        const realImage = readOgTag(socialHtml, "og:image");

        const isGenericTitle = !realTitle || realTitle.includes("Situs Belanja Online Terlengkap");
        const isGenericImage = !realImage || realImage.includes("ios_icon") || realImage.includes("splash_screen");

        console.log(`[SHOPEE SCRAPER] Product page HTTP ${socialRes.status} | title="${realTitle.slice(0, 80)}"`);

        if (!isGenericTitle || !isGenericImage) {
          const cleanName = cleanTitleFromOG(realTitle);
          console.log(`[SHOPEE SCRAPER SUCCESS] Scraped: "${cleanName}" | Image: ${realImage}`);
          return {
            name: isGenericTitle ? undefined : cleanName,
            // Shopee does not server-render the price; it is loaded by JS after
            // the page boots. A real price can only come from the share caption
            // or the official Affiliate API.
            price: "Cek Promo",
            imageUrl: isGenericImage ? undefined : realImage,
            platform: "SHOPEE",
          };
        }
      } catch (e: any) {
        console.warn("[SHOPEE SCRAPER] Social fetch failed:", e.message);
      }
    }

    const elapsed = Date.now() - startTime;
    console.log(`[SHOPEE SCRAPER] Completed in ${elapsed}ms without specific product metadata.`);
    return { platform: "SHOPEE", name: "", price: "Cek Promo", imageUrl: "" };
  } catch (err: any) {
    console.warn(`[SHOPEE SCRAPER FATAL]`, err.message);
    return { platform: "SHOPEE" };
  }
}

function decodeHtmlEntities(text: string): string {
  const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
  return text
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCharCode(parseInt(code, 16)))
    .replace(/&([a-z]+);/gi, (entity, name) => named[name.toLowerCase()] ?? entity);
}

function cleanTitleFromOG(title: string): string {
  return decodeHtmlEntities(title)
    .replace(/^Jual\s+/i, "")
    .replace(/\|\s*Shopee\s*Indonesia.*$/i, "")
    // Shopee truncates long titles: "NAME |...". Drop the marker so the
    // untruncated description can win the length comparison.
    .replace(/\s*\|?\s*\.{2,}$/, "")
    .trim();
}

// og:title is truncated by Shopee ("... | KERATIN..."), while the description
// carries the full product name as "Beli <name> Terbaru Harga Murah di Shopee".
function cleanNameFromDescription(description: string): string {
  const decoded = decodeHtmlEntities(description || "");
  const match = decoded.match(/^Beli\s+(.+?)\s+Terbaru Harga Murah di Shopee/i);
  return match ? match[1].trim() : "";
}

/**
 * Scrapes metadata from TikTok Shop product / showcase links.
 * Supports: vt.tiktok.com, shop.tiktok.com, tiktok.com/@user/live, etc.
 */
export async function scrapeTikTokShop(url: string): Promise<ShopeeScrapeResult> {
  try {
    const res = await fetch(url, {
      headers: {
        "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1",
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "id-ID,id;q=0.9,en-US;q=0.8,en;q=0.7",
      },
      redirect: "follow",
    });

    const finalUrl = res.url || url;
    const html = await res.text();
    
    let name = "";
    let imageUrl = "";
    let price = "";

    // 1. Try Open Graph tags
    const ogTitle = html.match(/<meta[^>]*property=["']og:title["'][^>]*content=["']([^"']+)["']/i);
    const ogImage = html.match(/<meta[^>]*property=["']og:image["'][^>]*content=["']([^"']+)["']/i);
    const ogDesc = html.match(/<meta[^>]*property=["']og:description["'][^>]*content=["']([^"']+)["']/i);

    if (ogTitle?.[1]) {
      name = ogTitle[1].replace(/\|\s*TikTok(\s*Shop)?/i, "").trim();
    }
    if (ogImage?.[1]) {
      imageUrl = ogImage[1];
    }

    // 2. Try JSON-LD schema if present
    const jsonLdMatch = html.match(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/i);
    if (jsonLdMatch?.[1]) {
      try {
        const parsedLd = JSON.parse(jsonLdMatch[1]);
        if (parsedLd.name && !name) name = parsedLd.name;
        if (parsedLd.image && !imageUrl) {
          imageUrl = Array.isArray(parsedLd.image) ? parsedLd.image[0] : parsedLd.image;
        }
        if (parsedLd.offers?.price) {
          price = formatPrice(parsedLd.offers.price);
        }
      } catch {
        // ignore json parse error
      }
    }

    // 3. Fallback: Search for price pattern in HTML or Description (e.g. Rp 45.000)
    if (!price && ogDesc?.[1]) {
      const priceMatch = ogDesc[1].match(/(?:Rp|IDR)\s*([\d.,]+)/i);
      if (priceMatch?.[1]) {
        price = priceMatch[1].trim();
      }
    }

    return {
      name: name || "Produk TikTok Shop",
      price: price || "",
      imageUrl: imageUrl || undefined,
      platform: "TIKTOK",
    };
  } catch (err: any) {
    console.warn("[TIKTOK SCRAPER] Error scraping TikTok Shop link:", err.message);
    return { platform: "TIKTOK" };
  }
}

/**
 * Universal Marketplace Scraper router (detects Shopee vs TikTok Shop).
 */
export async function scrapeMarketplaceProduct(url: string): Promise<ShopeeScrapeResult> {
  if (/tiktok\.com/i.test(url)) {
    return scrapeTikTokShop(url);
  }
  return scrapeShopeePage(url);
}
