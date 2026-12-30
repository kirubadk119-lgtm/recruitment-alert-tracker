/* Recruitment Alert Tracker — consolidated Worker
 * Preserves existing D1 tables: subscriptions, seen_items, scan_status, page_snapshots.
 * Adds page_links and change_events automatically on first scheduled scan.
 */

const FIREBASE_CONFIG = {
  apiKey: "AIzaSyCH1YR660Za3jCLDkn98YzJOVe88oNOwB0",
  authDomain: "recruitment-alert-tracker.firebaseapp.com",
  projectId: "recruitment-alert-tracker",
  storageBucket: "recruitment-alert-tracker.firebasestorage.app",
  messagingSenderId: "909626420928",
  appId: "1:909626420928:web:554718658cff86f80c0725"
};

const VAPID_PUBLIC_KEY = "BDB_PHo-1vyZZ6O7wvjW3nDYejxVDIYdgplHRCQUUAzEdx5gM3sxdj9F8n9OwUOLbCBbYtgrzCjEQh_JAQCmwtE";

// Use official landing pages as configured. Avoid unverified API endpoints.
const SITES = [
  { id: "IBPS", name: "IBPS", url: "https://www.ibps.in/", extraUrls: ["https://www.ibps.in/recruitment/"] },
  { id: "SBI", name: "SBI Careers", url: "https://sbi.bank.in/web/careers/current-openings", extraUrls: ["https://sbi.bank.in/en/web/careers"] },
  { id: "RBI", name: "RBI", url: "https://opportunities.rbi.org.in/Scripts/Vacancies.aspx" },
  { id: "SSC", name: "SSC", url: "https://ssc.gov.in/" },
  { id: "TNPSC", name: "TNPSC", url: "https://www.tnpsc.gov.in/" },
  { id: "NABARD", name: "NABARD", url: "https://www.nabard.org/careers-notices1.aspx" },
  { id: "NIACL", name: "NIACL", url: "https://www.newindia.co.in/recruitment" },
  { id: "NICL", name: "NICL", url: "https://nationalinsurance.nic.co.in/recruitment" },
  { id: "OICL", name: "OICL", url: "https://orientalinsurance.org.in/careers" },
  { id: "UIIC", name: "UIIC", url: "https://uiic.co.in/recruitment" },
  { id: "GIC", name: "GIC Re", url: "https://www.gicre.in/en/career-en" },
  { id: "LIC", name: "LIC", url: "https://licindia.in/careers" },
  { id: "IRDAI", name: "IRDAI", url: "https://irdai.gov.in/careers" },
  { id: "AIC", name: "Agriculture Insurance Company", url: "https://www.aicofindia.com/" },
  { id: "ECGC", name: "ECGC", url: "https://www.ecgc.in/career-with-ecgc/" }
];

const CATEGORY_RULES = [
  ["Admit Cards", /admit[\s_-]*card|call[\s_-]*letter|hall[\s_-]*ticket/i],
  ["Interview", /interview|personality[\s_-]*test|document[\s_-]*verification|\bdv\b/i],
  ["Results", /\bresult(s)?\b|provisional[\s_-]*allotment|merit[\s_-]*list|score[\s_-]*card|short[\s_-]*list/i],
  ["Corrigendum", /corrigendum|addendum|revised[\s_-]*(notification|advertisement|schedule|date)|amendment[\s_-]*(notice|notification)/i],
  ["Recruitment", /recruitment[\s_-]*(notification|notice|advertisement|202[0-9])|\b(job|vacanc(y|ies)|notification|advertisement)\b|apply[\s_-]*online|online[\s_-]*application|engagement[\s_-]*of[\s_-]*(officers?|assistants?|staff)/i]
];

function categoryFor(value) {
  for (const [name, pattern] of CATEGORY_RULES) {
    const matcher = pattern instanceof RegExp ? pattern : new RegExp(pattern, "i");
    if (matcher.test(value || "")) return name;
  }
  return null;
}
function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
}
function cleanText(value) {
  return String(value || "")
    .replace(/<script\b[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript\b[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<!--([\s\S]*?)-->/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;|&#160;/gi, " ")
    .replace(/&amp;/gi, "&").replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<").replace(/&gt;/gi, ">")
    .replace(/\s+/g, " ").trim();
}
function extractLinks(html, base) {
  const results = [];
  const pattern = /<a\b[^>]*href\s*=\s*(["'])(.*?)\1[^>]*>([\s\S]*?)<\/a>/gi;
  let match;
  while ((match = pattern.exec(html)) !== null) {
    const title = cleanText(match[3]);
    if (title.length < 4 || title.length > 300) continue;
    try {
      const url = new URL(match[2], base);
      if (!["https:", "http:"].includes(url.protocol)) continue;
      if (/^(javascript:|mailto:|tel:)/i.test(match[2])) continue;
      results.push({ title, url: url.href });
    } catch (_) {}
  }
  return results;
}
function extractEmbeddedPdfLinks(source, base) {
  const html = String(source || "").replace(/\\\//g, "/").replace(/&amp;/gi, "&");
  const out = [];
  const seen = new Set();
  // Some recruitment pages place document URLs in script/JSON attributes rather
  // than in ordinary <a href="..."> elements. Capture only PDF URLs here.
  const pattern = /(?:https?:\/\/|\/|\.\/|\.\.\/)[^"'\s<>`\\]+?\.pdf(?:\?[^"'\s<>`\\]*)?/gi;
  let match;
  while ((match = pattern.exec(html)) !== null) {
    try {
      const url = new URL(match[0], base);
      if (!["https:", "http:"].includes(url.protocol) || seen.has(url.href)) continue;
      seen.add(url.href);
      const start = Math.max(0, match.index - 180);
      const context = cleanText(html.slice(start, Math.min(html.length, match.index + match[0].length + 80)));
      const filename = decodeURIComponent(url.pathname.split("/").pop() || "Official PDF document");
      const title = context.length >= 8 ? context.slice(-180) : filename;
      out.push({ title, url: url.href });
    } catch (_) {}
  }
  return out;
}

function extractJsonLinks(data, base) {
  const out = [];
  const seen = new Set();
  const visit = (value) => {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) { for (const item of value) visit(item); return; }
    const title = value.title || value.headline || value.name || value.subject || value.noticeTitle || value.displayName;
    const href = value.url || value.link || value.href || value.redirectUrl || value.documentUrl || value.fileUrl;
    if (typeof title === "string" && typeof href === "string") {
      try {
        const url = new URL(href, base);
        if (["https:", "http:"].includes(url.protocol)) {
          const key = url.href + "|" + title;
          if (!seen.has(key)) { seen.add(key); out.push({ title: cleanText(title), url: url.href }); }
        }
      } catch (_) {}
    }
    for (const child of Object.values(value)) if (child && typeof child === "object") visit(child);
  };
  visit(data);
  return out;
}
async function sha256(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
}

// Database additions are idempotent; existing user data is not dropped or altered.
async function ensureExtraTables(env) {
  await env.DB.batch([
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS page_links (
      site_id TEXT NOT NULL, page_url TEXT NOT NULL, item_url TEXT NOT NULL,
      title TEXT NOT NULL, first_seen TEXT NOT NULL,
      PRIMARY KEY (site_id, page_url, item_url)
    )`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS change_events (
      id TEXT PRIMARY KEY, site_id TEXT NOT NULL, organization TEXT NOT NULL,
      page_url TEXT NOT NULL, title TEXT NOT NULL, detail TEXT NOT NULL,
      detected_at TEXT NOT NULL, event_key TEXT NOT NULL UNIQUE
    )`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS monitor_pages (
      site_id TEXT NOT NULL, page_url TEXT NOT NULL, title TEXT NOT NULL,
      first_seen TEXT NOT NULL, last_attempt TEXT, last_success TEXT, last_error TEXT,
      PRIMARY KEY (site_id, page_url)
    )`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS queue_migrations (
      site_id TEXT PRIMARY KEY, completed_at TEXT NOT NULL
    )`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS scan_control (
      control_key TEXT PRIMARY KEY, next_index INTEGER NOT NULL
    )`)
  ]);
}

function base64url(input) {
  const bytes = input instanceof Uint8Array ? input : new TextEncoder().encode(input);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}
function pemToBytes(pem) {
  const body = pem.replace(/-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----|\s/g, "");
  const raw = atob(body);
  return Uint8Array.from(raw, c => c.charCodeAt(0));
}
async function getFCMAccessToken(serviceAccount) {
  const now = Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = base64url(JSON.stringify({ iss: serviceAccount.client_email, scope: "https://www.googleapis.com/auth/firebase.messaging", aud: serviceAccount.token_uri, iat: now, exp: now + 3600 }));
  const unsigned = header + "." + claims;
  const privateKey = await crypto.subtle.importKey("pkcs8", pemToBytes(serviceAccount.private_key), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const signature = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", privateKey, new TextEncoder().encode(unsigned)));
  const response = await fetch(serviceAccount.token_uri, {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: unsigned + "." + base64url(signature) })
  });
  if (!response.ok) throw new Error("Firebase authentication failed: HTTP " + response.status);
  return (await response.json()).access_token;
}
async function sendPushBatch(env, items) {
  const validItems = (items || []).filter(item => CATEGORY_RULES.some(([name]) => name === item.category));
  if (!validItems.length) return;
  if (!env.FIREBASE_SERVICE_ACCOUNT) throw new Error("Firebase service account secret is missing");
  const account = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT);
  const rows = await env.DB.prepare("SELECT fcm_token FROM subscriptions").all();
  if (!rows.results?.length) return;
  const accessToken = await getFCMAccessToken(account);
  const endpoint = "https://fcm.googleapis.com/v1/projects/" + account.project_id + "/messages:send";
  // Sequential sends keep outbound requests bounded and avoid burst failures.
  for (const item of validItems) {
    for (const row of rows.results) {
      const resp = await fetch(endpoint, {
        method: "POST", headers: { authorization: "Bearer " + accessToken, "content-type": "application/json" },
        body: JSON.stringify({ message: {
          token: row.fcm_token,
          notification: { title: item.organization + " — " + item.category, body: item.title },
          data: { url: item.url, organization: item.organization, category: item.category },
          webpush: { fcm_options: { link: item.url } }
        } })
      });
      if (!resp.ok) {
        const detail = await resp.text();
        console.error("FCM send failed", resp.status, detail.slice(0, 250));
      }
    }
  }
}

async function recordChange(env, site, pageUrl, title, detail, eventKey, now) {
  const id = crypto.randomUUID();
  const result = await env.DB.prepare(`INSERT OR IGNORE INTO change_events
    (id,site_id,organization,page_url,title,detail,detected_at,event_key) VALUES (?,?,?,?,?,?,?,?)`)
    .bind(id, site.id, site.name, pageUrl, title, detail, now, eventKey).run();
  // Website diagnostics and generic content changes are dashboard-only.
  return result.meta?.changes > 0;
}

const MONITOR_PAGE_HINTS = /career|recruit|vacanc|result|admit|call.?letter|hall.?ticket|interview|notice|announcement|corrigendum|addendum|circular|notification|examination|selection|engagement|appointment|download/i;
const MAX_PAGES_PER_SITE = 2; // landing page plus one queued page per organisation visit
const PAGE_FETCH_TIMEOUT_MS = 4500;
const PAGE_RETRY_DELAY_MS = 15 * 60 * 1000;
const MAX_LINKS_PER_PAGE = 120;

function isPdfLink(link) {
  return /\.pdf(?:$|[?#])/i.test(link.url) || /\.pdf\b/i.test(link.title);
}

const TRUSTED_SITE_HOSTS = {
  SBI: ["sbi.bank.in", "sbi.co.in", "bank.sbi"],
  IBPS: ["ibps.in", "ibpsreg.ibps.in", "ibpsonline.ibps.in"]
};

function isTrustedSiteHost(siteId, hostname) {
  const host = String(hostname || "").toLowerCase();
  const allowed = TRUSTED_SITE_HOSTS[siteId];
  if (!allowed) return false;
  return allowed.some(domain => host === domain || host.endsWith("." + domain));
}

function isCandidatePage(link, siteUrl, siteId) {
  try {
    const u = new URL(link.url);
    const base = new URL(siteUrl);
    const trusted = isTrustedSiteHost(siteId, u.hostname);
    if (u.hostname !== base.hostname && !trusted) return false;
    if (isPdfLink(link)) return false;
    return MONITOR_PAGE_HINTS.test(link.title + " " + u.pathname);
  } catch (_) {
    return false;
  }
}

async function fetchPage(url) {
  const response = await fetch(url, {
    headers: {
      "user-agent": "Mozilla/5.0 (compatible; RecruitmentAlertTracker/3.0)",
      accept: "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8"
    },
    redirect: "follow",
    signal: AbortSignal.timeout(PAGE_FETCH_TIMEOUT_MS)
  });
  if (!response.ok) throw new Error("HTTP " + response.status);
  const contentType = response.headers.get("content-type") || "";
  const body = await response.text();
  let links = [];
  let visibleText = "";
  if (contentType.includes("json") || /^[\s]*[\[{]/.test(body)) {
    try {
      const data = JSON.parse(body);
      links = extractJsonLinks(data, response.url || url);
      visibleText = JSON.stringify(data);
    } catch (_) {
      links = extractLinks(body, response.url || url);
      visibleText = cleanText(body);
    }
  } else {
    links = extractLinks(body, response.url || url);
    visibleText = cleanText(body);
  }
  const embeddedPdfLinks = extractEmbeddedPdfLinks(body, response.url || url);
  const linkKeys = new Set(links.map(item => item.url));
  for (const item of embeddedPdfLinks) {
    if (!linkKeys.has(item.url)) {
      links.push(item);
      linkKeys.add(item.url);
    }
  }
  return {
    finalUrl: response.url || url,
    links,
    visibleText: visibleText.slice(0, 500000)
  };
}

async function scanOnePage(env, site, pageUrl, now, counters) {
  const page = await fetchPage(pageUrl);
  const finalUrl = page.finalUrl;
  const pageHash = await sha256(page.visibleText);
  const previous = await env.DB.prepare(
    "SELECT content_hash,last_changed FROM page_snapshots WHERE site_id=? AND page_url=?"
  ).bind(site.id, finalUrl).first();
  const isFirstSnapshot = !previous;

  // Process a bounded number of links per page. Bulk reads/writes replace the old
  // per-link SELECT/INSERT/UPDATE pattern that exhausted the Worker subrequest budget.
  const links = page.links.slice(0, MAX_LINKS_PER_PAGE);
  const existingRows = await env.DB.prepare(
    "SELECT item_url FROM page_links WHERE site_id=? AND page_url=?"
  ).bind(site.id, finalUrl).all();
  const existingUrls = new Set((existingRows.results || []).map(row => row.item_url));
  const statements = [];
  const newLinkEvents = [];
  const noticeEvents = [];
  const seenNow = new Set();

  for (const link of links) {
    if (!link.url || seenNow.has(link.url)) continue;
    seenNow.add(link.url);
    const title = link.title || "Untitled link";
    const isNewLink = !existingUrls.has(link.url);
    const category = categoryFor(title + " " + link.url);
    const relevantDocument = isPdfLink(link);

    if (isNewLink) {
      statements.push(env.DB.prepare(
        "INSERT OR IGNORE INTO page_links (site_id,page_url,item_url,title,first_seen) VALUES (?,?,?,?,?)"
      ).bind(site.id, finalUrl, link.url, title, now));
      if (!isFirstSnapshot && (category || relevantDocument)) {
        newLinkEvents.push({ url: link.url, title, relevantDocument, category });
      }
    } else {
      statements.push(env.DB.prepare(
        "UPDATE page_links SET title=? WHERE site_id=? AND page_url=? AND item_url=?"
      ).bind(title, site.id, finalUrl, link.url));
    }

    if (isCandidatePage(link, site.url, site.id)) {
      statements.push(env.DB.prepare(
        `INSERT INTO monitor_pages
         (site_id,page_url,title,first_seen,last_attempt,last_success,last_error)
         VALUES (?,?,?,?,NULL,NULL,NULL)
         ON CONFLICT(site_id,page_url) DO UPDATE SET title=excluded.title`
      ).bind(site.id, link.url, title, now));
    }

    if (category) {
      const key = await sha256(site.id + "|" + link.url + "|" + title);
      const statementIndex = statements.length;
      statements.push(env.DB.prepare(
        `INSERT OR IGNORE INTO seen_items
         (item_key,organization,category,title,url,first_seen) VALUES (?,?,?,?,?,?)`
      ).bind(key, site.name, category, title || "Official update", link.url, now));
      if (!isFirstSnapshot) noticeEvents.push({ title, url: link.url, category, statementIndex });
    }
  }

  // D1 batches dramatically reduce the number of Worker subrequests.
  const batchResults = [];
  for (let i = 0; i < statements.length; i += 100) {
    const result = await env.DB.batch(statements.slice(i, i + 100));
    batchResults.push(...(result || []));
  }

  // Only newly inserted items with one of the five approved categories can notify.
  const pushItems = [];
  for (const item of noticeEvents) {
    if (batchResults[item.statementIndex]?.meta?.changes > 0) {
      counters.newNotices++;
      pushItems.push({ organization: site.name, category: item.category,
        title: item.title || "New official update", url: item.url });
    }
  }
  if (pushItems.length) {
    // Cap per-invocation delivery fan-out; all notices remain saved in D1/dashboard.
    try { await sendPushBatch(env, pushItems.slice(0, 3)); }
    catch (pushError) { console.error("Candidate notification delivery failed", site.id, String(pushError)); }
  }

  // New documents/links are retained as silent diagnostics only.
  for (const item of newLinkEvents) {
    counters.newLinks++;
    const eventKey = await sha256("new-link|" + site.id + "|" + finalUrl + "|" + item.url);
    await recordChange(env, site, item.url,
      item.title || (item.relevantDocument ? "New PDF document" : "New official link"),
      item.relevantDocument ? "A new PDF/document link was added to an official monitored page."
        : "A new link was added to an official monitored page.", eventKey, now);
  }

  if (previous && previous.content_hash !== pageHash) {
    const eventKey = await sha256("page-change|" + site.id + "|" + finalUrl + "|" + pageHash);
    const inserted = await recordChange(
      env, site, finalUrl, "Official webpage content changed",
      "Visible text on this monitored page changed since the previous scan.",
      eventKey, now
    );
    if (inserted) counters.pageChanges++;
  }

  await env.DB.prepare(
    `INSERT OR REPLACE INTO page_snapshots
     (site_id,page_url,content_hash,last_checked,last_changed) VALUES (?,?,?,?,?)`
  ).bind(
    site.id, finalUrl, pageHash, now,
    previous && previous.content_hash !== pageHash ? now : (previous?.last_changed || null)
  ).run();

  counters.pagesScanned++;
  return links.filter(link => isCandidatePage(link, site.url, site.id)).map(link => link.url);
}

async function seedMonitorQueue(env, site) {
  // Migrate historical links once per organisation. Re-running this on every
  // five-minute pass caused needless D1 subrequests for large link collections.
  const migrated = await env.DB.prepare(
    "SELECT site_id FROM queue_migrations WHERE site_id=?"
  ).bind(site.id).first();
  if (migrated) return;

  const oldLinks = await env.DB.prepare(
    "SELECT item_url,title,first_seen FROM page_links WHERE site_id=? ORDER BY first_seen ASC LIMIT 30"
  ).bind(site.id).all();
  const statements = [];
  for (const link of (oldLinks.results || [])) {
    const candidate = { url: link.item_url, title: link.title || "Untitled page" };
    if (!isCandidatePage(candidate, site.url, site.id)) continue;
    statements.push(env.DB.prepare(
      `INSERT OR IGNORE INTO monitor_pages
       (site_id,page_url,title,first_seen,last_attempt,last_success,last_error)
       VALUES (?,?,?,?,NULL,NULL,NULL)`
    ).bind(site.id, candidate.url, candidate.title, link.first_seen || new Date().toISOString()));
  }
  for (let i = 0; i < statements.length; i += 100) {
    await env.DB.batch(statements.slice(i, i + 100));
  }
  await env.DB.prepare(
    "INSERT OR REPLACE INTO queue_migrations (site_id,completed_at) VALUES (?,?)"
  ).bind(site.id, new Date().toISOString()).run();
}

const SBI_PO_RESULT_BACKFILL = {
  title: "SBI PO Final Result 2026-27",
  url: "https://sbi.bank.in/webfiles/uploads/files_2627/12/SBIPO-RESULT-2026-27-15-COL-FORMAT.pdf",
  category: "Results"
};

async function recordKnownSbiResult(env, site, counters) {
  if (site.id !== "SBI") return;
  const item = SBI_PO_RESULT_BACKFILL;
  const alreadyRecorded = await env.DB.prepare(
    "SELECT item_key FROM seen_items WHERE organization=? AND url=? AND category=? LIMIT 1"
  ).bind(site.name, item.url, item.category).first();
  if (alreadyRecorded) return;
  const key = await sha256(site.id + "|" + item.url + "|" + item.title);
  const result = await env.DB.prepare(
    `INSERT OR IGNORE INTO seen_items
     (item_key,organization,category,title,url,first_seen) VALUES (?,?,?,?,?,?)`
  ).bind(key, site.name, item.category, item.title, item.url, new Date().toISOString()).run();
  if (result.meta?.changes > 0) {
    counters.newNotices++;
    try {
      await sendPushBatch(env, [{ organization: site.name, category: item.category,
        title: item.title, url: item.url }]);
    } catch (error) {
      console.error("SBI PO result backfill notification failed", String(error));
    }
  }
}

async function scanOneSite(env, site) {
  const now = new Date().toISOString();
  const previousSiteStatus = await env.DB.prepare(
    "SELECT status,detail FROM scan_status WHERE site_id=?"
  ).bind(site.id).first();
  const counters = { pagesScanned: 0, newNotices: 0, newLinks: 0, pageChanges: 0, secondaryErrors: 0 };

  let landingError = null;
  try {
    await seedMonitorQueue(env, site);
    // Always try the official landing page first. It refreshes the persistent candidate queue.
    await scanOnePage(env, site, site.url, now, counters);
    // Curated official recruitment/result pages are checked directly as well.
    for (const extraUrl of (site.extraUrls || [])) {
      if (counters.pagesScanned >= MAX_PAGES_PER_SITE) break;
      try {
        await scanOnePage(env, site, extraUrl, now, counters);
      } catch (extraError) {
        counters.secondaryErrors++;
        console.error("Curated page scan failed", site.id, extraUrl, String(extraError));
      }
    }
  } catch (error) {
    landingError = error;
    console.error("Landing page scan failed; trying previously discovered pages", site.id, String(error));
  }

  try {
    // Select from a persistent queue, not from the same first links on every cycle.
    // Oldest successful checks rotate first; failed pages are retried after a cooldown.
    const retryBefore = new Date(Date.now() - PAGE_RETRY_DELAY_MS).toISOString();
    const queueRows = await env.DB.prepare(
      `SELECT page_url FROM monitor_pages
       WHERE site_id=? AND page_url<>?
         AND (last_attempt IS NULL OR last_attempt<=?)
       ORDER BY COALESCE(last_success,''), COALESCE(last_attempt,''), first_seen
       LIMIT ?`
    ).bind(site.id, site.url, retryBefore, Math.max(0, MAX_PAGES_PER_SITE - counters.pagesScanned)).all();

    for (const row of (queueRows.results || [])) {
      const pageUrl = row.page_url;
      const attemptedAt = new Date().toISOString();
      try {
        await scanOnePage(env, site, pageUrl, attemptedAt, counters);
        await env.DB.prepare(
          `UPDATE monitor_pages SET last_attempt=?,last_success=?,last_error=NULL
           WHERE site_id=? AND page_url=?`
        ).bind(attemptedAt, attemptedAt, site.id, pageUrl).run();
      } catch (pageError) {
        counters.secondaryErrors++;
        await env.DB.prepare(
          `UPDATE monitor_pages SET last_attempt=?,last_error=?
           WHERE site_id=? AND page_url=?`
        ).bind(attemptedAt, String(pageError?.message || pageError).slice(0, 500), site.id, pageUrl).run();
        console.error("Secondary page scan failed", site.id, pageUrl, String(pageError));
      }
    }

    if (counters.pagesScanned === 0 && landingError) throw landingError;
    // One-time recovery for the already-published SBI PO result that the prior
    // first-snapshot logic could otherwise miss permanently.
    await recordKnownSbiResult(env, site, counters);
    const detail = (landingError ? "Landing page error: " + String(landingError?.message || landingError) + ". " : "") +
      "Checked " + counters.pagesScanned + " page(s); " +
      counters.newNotices + " new matching notice(s), " +
      counters.newLinks + " new relevant link/document(s), " +
      counters.pageChanges + " changed page(s)" +
      (counters.secondaryErrors ? "; " + counters.secondaryErrors + " secondary page error(s), queued for retry" : "");
    await env.DB.prepare(
      "INSERT OR REPLACE INTO scan_status (site_id,checked_at,status,detail) VALUES (?,?,?,?)"
    ).bind(site.id, now, "ok", detail).run();


  } catch (error) {
    const errorDetail = String(error?.message || error).slice(0, 500);
    await env.DB.prepare(
      "INSERT OR REPLACE INTO scan_status (site_id,checked_at,status,detail) VALUES (?,?,?,?)"
    ).bind(site.id, now, "error", errorDetail).run();


  }
}

async function runWithConcurrency(items, limit, task) {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      try { await task(items[index]); }
      catch (error) { console.error("Organisation scan task failed", String(error)); }
    }
  });
  await Promise.all(workers);
}

async function scanWebsites(env) {
  await ensureExtraTables(env);
  const state = await env.DB.prepare(
    "SELECT next_index FROM scan_control WHERE control_key='rotation'"
  ).first();
  const startIndex = Number.isInteger(state?.next_index) ? state.next_index % SITES.length : 0;
  const nextIndex = (startIndex + 1) % SITES.length;
  await env.DB.prepare(
    "INSERT INTO scan_control (control_key,next_index) VALUES ('rotation',?) ON CONFLICT(control_key) DO UPDATE SET next_index=excluded.next_index"
  ).bind(nextIndex).run();
  await scanOneSite(env, SITES[startIndex]);
}

function dashboardHTML() {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="theme-color" content="#35206b"><link rel="manifest" href="/manifest.webmanifest"><link rel="apple-touch-icon" href="/icon-192.png"><title>Recruitment Alert Tracker</title><style>
  *{box-sizing:border-box}body{margin:0;font-family:Arial,sans-serif;background:#f5f3fa;color:#211b31}header{background:linear-gradient(120deg,#281451,#6845a5);color:#fff;padding:24px 18px}main{max-width:900px;margin:auto;padding:16px}.card{background:#fff;border-radius:14px;padding:17px;margin:14px 0;box-shadow:0 2px 12px #24134a12}button{background:#56379a;color:white;border:0;border-radius:9px;padding:13px 17px;font-weight:bold;cursor:pointer}.muted{color:#70697b;font-size:14px}.item{padding:13px 0;border-bottom:1px solid #eee}.item a{color:#38216d;font-weight:bold;text-decoration:none}.pill{display:inline-block;background:#eee8fa;padding:4px 8px;border-radius:20px;font-size:12px;margin-right:5px}.error{color:#a22}.tabs{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:10px}.tabs button{background:#e9e2f5;color:#38216d}.tabs button.active{background:#56379a;color:white}.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(135px,1fr));gap:10px;margin:14px 0}.stat{background:#f5f2fa;border-radius:10px;padding:12px}.stat strong{display:block;font-size:19px;color:#38216d;overflow-wrap:anywhere}.stat span{display:block;color:#70697b;font-size:12px;margin-top:5px}</style></head><body>
  <header><h1>Recruitment Alert Tracker</h1><p>Official recruitment notices and website changes</p></header><main>
  <section class="card"><h2>Notification Status</h2><p class="muted">This browser's permission and the number of registered browser devices.</p><div class="stats"><div class="stat"><strong id="permissionState">Checking…</strong><span>Browser permission</span></div><div class="stat"><strong id="deviceCount">—</strong><span>Registered devices</span></div><div class="stat"><strong id="subscriptionState">Checking…</strong><span>This browser subscription</span></div></div><button id="enable">Enable / Refresh Notifications</button><p id="message" class="muted" aria-live="polite">Checking notification setup…</p></section>
  <section class="card"><h2>Monitoring Status</h2><div class="stats"><div class="stat"><strong id="lastScan">—</strong><span>Latest scan (local time)</span></div><div class="stat"><strong id="siteSummary">—</strong><span>Latest site results</span></div></div><div id="status" class="muted">Loading…</div></section>
  <section class="card"><h2>Latest Updates</h2><div class="tabs"><button class="active" data-view="notices">Candidate alerts</button><button data-view="changes">Website diagnostics (silent)</button></div><div id="items" class="muted">Loading…</div></section>
  </main><script type="module">
  import {initializeApp} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
  import {getMessaging,getToken,isSupported} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-messaging.js";
  if("serviceWorker" in navigator){navigator.serviceWorker.register("/firebase-messaging-sw.js",{scope:"/"}).catch(err=>console.warn("Service worker registration failed",err));}
  const config=${JSON.stringify(FIREBASE_CONFIG)};const msg=document.getElementById('message');let appInstance=null;
  function setText(id,value){const el=document.getElementById(id);if(el)el.textContent=value;}
  function localTime(value){if(!value)return 'Not available';const d=new Date(value);return Number.isNaN(d.getTime())?'Not available':d.toLocaleString();}
  async function refreshNotificationStatus(){
    const permission=('Notification' in window)?Notification.permission:'unsupported';
    setText('permissionState',permission==='granted'?'Granted':permission==='denied'?'Blocked':permission==='default'?'Not asked':'Unsupported');
    let localToken=null;
    try{
      if(permission==='granted'&&('serviceWorker' in navigator)&&await isSupported()){
        const registration=await navigator.serviceWorker.register('/firebase-messaging-sw.js');
        appInstance=appInstance||initializeApp(config);
        localToken=await getToken(getMessaging(appInstance),{vapidKey:${JSON.stringify(VAPID_PUBLIC_KEY)},serviceWorkerRegistration:registration});
        if(localToken){await fetch('/api/subscribe',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({token:localToken})});}
      }
    }catch(e){msg.textContent='Browser permission is '+permission+'. Subscription check: '+e.message;}
    const result=await fetch('/api/subscription-status').then(r=>r.json());
    setText('deviceCount',String(result.unique_devices??0));
    setText('subscriptionState',localToken?'Registered':permission==='granted'?'Not confirmed':'Not registered');
    if(localToken)msg.textContent='Notifications are enabled in this browser. Registered device tokens: '+(result.unique_devices??0)+'.';
    else if(permission==='denied')msg.textContent="Notifications are blocked in this browser. Change this site's notification permission in browser settings.";
    else if(permission==='default')msg.textContent='Notifications have not been allowed in this browser yet. Select Enable / Refresh Notifications.';
    else if(permission==='unsupported')msg.textContent='This browser does not support web notifications.';
    else if(!msg.textContent||msg.textContent==='Checking notification setup…')msg.textContent='Checking this browser subscription…';
  }
  async function enableNotifications(){
    try{
      if(!('serviceWorker' in navigator))throw Error('Service workers unsupported');
      if(!('Notification' in window))throw Error('Notifications unsupported');
      if(!await isSupported())throw Error('Firebase messaging unsupported');
      const permission=await Notification.requestPermission();
      if(permission!=='granted')throw Error('Notification permission not granted');
      const registration=await navigator.serviceWorker.register('/firebase-messaging-sw.js');
      appInstance=appInstance||initializeApp(config);
      const token=await getToken(getMessaging(appInstance),{vapidKey:${JSON.stringify(VAPID_PUBLIC_KEY)},serviceWorkerRegistration:registration});
      const result=await fetch('/api/subscribe',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({token})});
      if(!result.ok)throw Error('Subscription could not be saved');
      msg.textContent='Notifications enabled successfully.';
      await refreshNotificationStatus();
    }catch(e){msg.textContent=e.message;await refreshNotificationStatus().catch(()=>{});}
  }
  document.getElementById('enable').onclick=enableNotifications;
  let view='notices';async function load(){const s=await fetch('/api/status').then(r=>r.json());const sites=s.sites||[];const ok=sites.filter(x=>x.status==='ok').length;const failed=sites.filter(x=>x.status==='error').length;setText('lastScan',localTime(s.lastScan));setText('siteSummary',ok+' OK / '+failed+' errors');document.getElementById('status').innerHTML=sites.map(x=>'<div class="item"><b>'+esc(x.site_id)+'</b> — '+(x.status==='error'?'<span class="error">'+esc(x.detail)+'</span>':esc(x.detail))+'<div class="muted">'+esc(localTime(x.checked_at))+'</div></div>').join('')||'Waiting for first scan.';const endpoint=view==='changes'?'/api/changes':'/api/notices';const d=await fetch(endpoint).then(r=>r.json());const root=document.getElementById('items');root.innerHTML='';if(!d.items?.length){root.textContent='No updates recorded yet.';return;}for(const x of d.items){const div=document.createElement('div');div.className='item';const a=document.createElement('a');a.href=x.url||x.page_url;a.target='_blank';a.rel='noopener';a.textContent=x.title;const p=document.createElement('p');p.className='muted';p.textContent=(x.organization||'')+' | '+(x.category||x.detail||'Website change')+' | '+localTime(x.first_seen||x.detected_at);div.append(a,p);root.append(div);}}
  function esc(s){return String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}
  document.querySelectorAll('[data-view]').forEach(b=>b.onclick=()=>{document.querySelectorAll('[data-view]').forEach(x=>x.classList.remove('active'));b.classList.add('active');view=b.dataset.view;load().catch(()=>{});});Promise.all([load(),refreshNotificationStatus()]).catch(()=>{document.getElementById('items').textContent='Unable to load dashboard data.';});
  </script></body></html>`;
}
function messagingServiceWorker() {
  return `importScripts("https://www.gstatic.com/firebasejs/10.12.2/firebase-app-compat.js");
importScripts("https://www.gstatic.com/firebasejs/10.12.2/firebase-messaging-compat.js");
firebase.initializeApp(${JSON.stringify(FIREBASE_CONFIG)});const messaging=firebase.messaging();
messaging.onBackgroundMessage(payload=>{const title=payload.notification?.title||"Recruitment Update";self.registration.showNotification(title,{body:payload.notification?.body||"A new update is available.",data:payload.data||{}});});
self.addEventListener("notificationclick",event=>{event.notification.close();const url=event.notification.data?.url||"/";event.waitUntil(clients.openWindow(url));});
self.addEventListener("fetch",event=>{if(event.request.method==="GET"&&new URL(event.request.url).origin===self.location.origin){event.respondWith(fetch(event.request));}});`;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/") return new Response(dashboardHTML(), { headers: { "content-type": "text/html;charset=UTF-8" } });
    if (url.pathname === "/firebase-messaging-sw.js") return new Response(messagingServiceWorker(), { headers: { "content-type": "application/javascript" } });
    if (url.pathname === "/icon-192.png") return new Response(Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAMAAAADACAYAAABS3GwHAAAEdklEQVR4nO3dvY0TURiG0QHRAAkB0daARBdUgERESAcUQEQLREhI5NRBGUiQUAJEgyzz42V9/755z4nBvjDfM3e8tmfvPb159WODUPdnLwBmEgDRBEA0ARBNAEQTANEEQDQBEE0ARBMA0QRANAEQTQBEEwDRBEA0ARBNAEQTANEezF7A7tHDx7OXwGDfvn+ZvYS5ARj6bKfHf1YMUwIw+JzbZ2J0CMNfAxh+/mX0fAzbAQw+tzVyNxiyAxh+7mLE3HQPwPBzjd7z0zUAw08LPefIG2FE6xaAsz8t9ZqnLgEYfnroMVcugYjWPABnf3pqPV92AKIJgGhNA3D5wwgt58wOQDQBEE0ARBMA0QRANAEQTQBEEwDRBEA0ARBNAEQTANEEQDQBEE0ARBMA0QRANAEQTQBEEwDRBEA0ARBNAEQTANEEQDQBEE0ARBMA0QRANAEQbdhviu/h0+fXs5cQ7dmTN7OXcLWSARj8NezHoXIILoGIVi4AZ//1VD4m5QKAlgRANAEQTQBEKxdA5R+5HVXlY1IuAGip5Bth+xmn8o/fjqDymX9XMoDdEQ4Ac7kEIpoAiCYAogmAaAIgmgCIJgCiCYBoAiCaAIgmAKIJgGgCIJoAiCYAogmAaAIgWulvhPlK5FxH+EZeyQAM/hrcHBeKKxeAs/96Kh+TcgFASwIgmgCIJgCilQug8o/cjqryMSkXALRU8o0wN8ddQ+Uz/65kALsjHADmcglENAEQTQBEEwDRBEA0ARBNAEQr/T4AY7x4/vLin3n/4d2AlbQnAH5zm4G/9HeqBCEAfrnL4F96rNVDEABNB/9vj71qCF4Eh+s5/DOe53/ZAULNGMgVdwM7QKDZZ+PZz39KAGFWGb5V1iGAIKsM3W6F9ZR+DeAbYbf38e3X2Uv4oxfPX059TVAyAINPKy6BAqx69t/NvBQqF4Cz//9Zffh3syIoFwC0JIADq3L2383YBQRANAEcVLWz/270LlAuADfDoqVyAUBLJQN49uSNnYAm7j29efWj1YM9evi41UNxhRU+Y3OtSx+P+Pb9S5PnKbkDQCsCIJoAiCYAogmAaAIgmgCIJgCiCeCAVrrvzl2MXL8AiCYAogmAaAI4qKqvA0avWwBEE8CBVdsFZqxXAEQTwMFV2QVmrVMAAVaPYOb6BEA0AYRYdReYvS4BBJk9bOdWWI8AwqwwdNu2zjoEEGj28M1+/lMlf0MM19uHcOQ9hFYa/J0dINyooVxx+Let8Z3hts3d4SrrsRv0GPxWd4XbNpdAnGh5WbTqGf+cAPjN+fDeJogqA3+u+SXQtrkMop+Wlz/b5kUw4boE0LpS2LY+c9VtBxABLfWaJ5dAROsagF2AFnrOUfcdQARco/f8DLkEEgF3MWJuhr0Rtv9jvEfAJSNPmMNfBNsN+JfR8zHloxB2A87NOjFO/SzQ6T9aDHlWuBpY5sNwK/xnkMcbYUQTANEEQDQBEE0ARBMA0QRANAEQTQBEEwDRBEA0ARBNAEQTANEEQDQBEE0ARPsJ8lTvWBB6JvIAAAAASUVORK5CYII="), c => c.charCodeAt(0)), { headers: { "content-type": "image/png", "cache-control": "public, max-age=31536000" } });
    if (url.pathname === "/icon-512.png") return new Response(Uint8Array.from(atob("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"), c => c.charCodeAt(0)), { headers: { "content-type": "image/png", "cache-control": "public, max-age=31536000" } });
    if (url.pathname === "/manifest.webmanifest") return new Response(JSON.stringify({ id: "/", name: "Recruitment Alert Tracker", short_name: "Recruitment Alerts", description: "Official recruitment alerts, results, admit cards, interviews and corrigenda.", start_url: "/", scope: "/", display: "standalone", orientation: "portrait", theme_color: "#35206b", background_color: "#f5f3fa", icons: [{ src: "/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" }, { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any maskable" }] }), { headers: { "content-type": "application/manifest+json", "cache-control": "no-cache" } });
    if (url.pathname === "/api/subscribe" && request.method === "POST") {
      try { const body = await request.json(); if (!body.token) return json({ error: "Missing token" }, 400);
        await env.DB.prepare("INSERT OR IGNORE INTO subscriptions (id,fcm_token,created_at) VALUES (?,?,?)").bind(crypto.randomUUID(), body.token, new Date().toISOString()).run();
        return json({ ok: true });
      } catch (e) { return json({ error: String(e.message || e) }, 500); }
    }
    if (url.pathname === "/api/subscription-status") {
      const counts = await env.DB.prepare("SELECT COUNT(*) AS total_devices, COUNT(DISTINCT fcm_token) AS unique_devices FROM subscriptions").first();
      return json({ total_devices: counts?.total_devices || 0, unique_devices: counts?.unique_devices || 0 });
    }
    if (url.pathname === "/api/status") {
      const rows = await env.DB.prepare("SELECT site_id,checked_at,status,detail FROM scan_status ORDER BY site_id").all();
      const latest = (rows.results || []).reduce((a, x) => !a || x.checked_at > a ? x.checked_at : a, null);
      return json({ lastScan: latest, sites: rows.results || [] });
    }
    if (url.pathname === "/api/notices") {
      const rows = await env.DB.prepare("SELECT organization,category,title,url,first_seen FROM seen_items ORDER BY first_seen DESC LIMIT 100").all();
      return json({ items: rows.results || [] });
    }
    if (url.pathname === "/api/changes") {
      await ensureExtraTables(env);
      const rows = await env.DB.prepare("SELECT organization,title,page_url,detail,detected_at FROM change_events ORDER BY detected_at DESC LIMIT 100").all();
      return json({ items: rows.results || [] });
    }
    return new Response("Not found", { status: 404 });
  },
  async scheduled(event, env, ctx) { ctx.waitUntil(scanWebsites(env)); }
};
