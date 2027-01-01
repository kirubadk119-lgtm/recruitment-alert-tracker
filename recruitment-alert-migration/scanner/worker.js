/* Recruitment Alert Tracker v2 — Independent Organisation Scanner Engine
 * Shared by all 13 rat-scan-* Workers (configured via SITE_ID).
 *
 * Strictly enforces:
 * 1. Only 13 approved banking/insurance/financial organisations (SSC & TNPSC excluded).
 * 2. Only 5 candidate-facing categories (excludes financial results, tenders, RFPs, admin circulars).
 * 3. Per-organisation checkpoint (`org_scan_state.last_successful_scan_at`) and durable
 *    multi-run cycle/pagination queue (`scan_cycle_pages`).
 * 4. Partial or failed scans NEVER advance the checkpoint and NEVER report status='ok'.
 * 5. Normal scan window: last 7 minutes (5m interval + 2m overlap).
 *    Recovery scan window: strictly (last_successful_scan_at, cycle_started_at].
 * 6. Strict publication timestamp extraction (HTML row/JSON/<time>/JSON-LD + PDF HEAD/Range
 *    Last-Modified & /ModDate cross-check). Never uses crawler discovery time.
 *    Date-only timestamps are silent in 7-min normal scans and eligible in multi-day recovery
 *    ONLY if the entire 24h IST calendar day sits strictly inside (checkpoint, windowEnd].
 * 7. Hard-coded SBI PO result backfill removed completely.
 * 8. Canonical notice dedupe (PDF by normalized URL; HTML by normalized URL + title) plus
 *    cross-check against legacy `seen_items` so migration causes zero duplicate alerts.
 * 9. Safe SHADOW_MODE = "true" writes only to new rat_* tables until cutover.
 * 10. All eligible notices enter durable `notification_outbox` (zero .slice(0,3) truncation).
 */

const SITES = [
  { id: "IBPS", name: "IBPS", url: "https://www.ibps.in/", extraUrls: ["https://www.ibps.in/recruitment/"] },
  { id: "SBI", name: "SBI Careers", url: "https://sbi.bank.in/web/careers/current-openings", extraUrls: ["https://sbi.bank.in/en/web/careers"] },
  { id: "RBI", name: "RBI", url: "https://opportunities.rbi.org.in/Scripts/Vacancies.aspx" },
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

const EXCLUDED_DOMAINS_RE = /(^|\.)(ssc\.gov\.in|ssc\.nic\.in|tnpsc\.gov\.in|tnpsc\.nic\.in)$/i;
const SOCIAL_OR_NON_NOTICE_HOST_RE = /(^|\.)(facebook\.com|twitter\.com|x\.com|youtube\.com|youtu\.be|instagram\.com|linkedin\.com|t\.me|whatsapp\.com|apple\.com|play\.google\.com)$/i;
const NON_NOTICE_PATH_RE = /\/(privacy|privacy-policy|terms|disclaimer|sitemap|contact-us|about-us|accessibility|cookie|faqs?|rti|grievance|vigilance|tender|e-?tender|rfp|eoi|auction|investor|shareholder|dividend|annual-report|financial-results?|board-meeting|press-release\/?(?:$|\?))(\/|$|\?)/i;

const TRUSTED_SITE_HOSTS = {
  SBI: ["sbi.bank.in", "sbi.co.in", "bank.sbi"],
  IBPS: ["ibps.in", "ibpsreg.ibps.in", "ibpsonline.ibps.in"]
};

// Exclude online registration portals from HTML page crawling (still allowed as notice URLs)
const NON_CRAWLABLE_SUBDOMAINS_RE = /^(ibpsonline|ibpsreg|recruitment\.sbi|apply|registration|portal)\./i;
const LIFERAY_DOC_PATH_RE = /\/documents\/d\//i;
const NON_HTML_ASSET_RE = /\.(jpg|jpeg|png|gif|webp|svg|bmp|ico|tif|tiff|mp3|mp4|wav|avi|mov|webm|css|js|mjs|woff2?|ttf|eot|map|xml|csv|rar|7z)(?:$|[?#])/i;
const NON_CRAWLABLE_PATH_RE = /\/(images?|media-menu|gallery|photos?|videos?|assets?|investors?-[^/]*|[^/]*tenders?[^/]*|press-releases?-[^/]*|newspaper-notice)(\/|$|\?)/i;
const NON_HTML_CONTENT_TYPE_RE = /(application\/pdf|application\/octet-stream|application\/zip|application\/x-zip|application\/msword|application\/vnd\.|image\/|audio\/|video\/)/i;

const MONITOR_PAGE_HINTS = /career|recruit|vacanc|result|admit|call.?letter|hall.?ticket|interview|notice|announcement|corrigendum|addendum|notification|examination|selection|engagement|appointment/i;

// Noise exclusions to prevent false alerts on banks/insurers
const EXCLUDED_NOTICE_RE = /\b(tenders?|e-?tenders?|rfp|rfq|eoi|quotations?|procurement|empanelment|auction|sale of (?:property|assets?|npas?)|financial results?|quarterly results?|half[\s-]*yearly results?|annual results?|audited results?|unaudited results?|standalone results?|consolidated results?|balance sheet|annual report|shareholders?|dividend|agm|egm|board meeting|investor presentation|holiday list|vigilance|grievance|citizen'?s? charter|cyber\s*security|privacy policy|cookie policy|terms of use|vendor|supplier|contractor|office premises|lease of premises)\b/i;

// Strictly 5 approved categories (ordered by specificity)
const CATEGORY_RULES = [
  ["Admit Cards", /admit[\s_-]*cards?|call[\s_-]*letters?|hall[\s_-]*tickets?/i],
  ["Interview", /\binterviews?\b|personality[\s_-]*test|group[\s_-]*exercise|document[\s_-]*verification|\bdv\s*(?:list|schedule|date|call|notice)\b/i],
  ["Results", /\b(?:final|mains?|prelims?|preliminary|written|phase[\s_-]*(?:i|ii|1|2)|online|exam(?:ination)?|interview|selection)?[\s_-]*results?\b|provisional[\s_-]*allotment|merit[\s_-]*list|score[\s_-]*card|short[\s_-]*list|wait[\s_-]*list|reserve[\s_-]*list|selected[\s_-]*candidates?/i],
  ["Corrigendum", /\bcorrigendum\b|\baddendum\b|revised[\s_-]*(?:notification|advertisement|schedule|date|vacancy|vacancies)|amendment[\s_-]*(?:notice|notification)/i],
  ["Recruitment", /recruitment[\s_-]*(?:notification|notice|advertisement|project|drive|of|for|202[0-9])|\b(?:vacanc(?:y|ies)|advt\.?|advertisement)\b|apply[\s_-]*online|online[\s_-]*application|engagement[\s_-]*of[\s_-]*(?:officers?|assistants?|clerks?|associates?|specialists?|apprentices?|consultants?|staff|executives?|managers?|probationary)/i]
];

const NORMAL_WINDOW_MS = 7 * 60 * 1000;
const FUTURE_SKEW_TOLERANCE_MS = 5 * 60 * 1000;
const PDF_MIGRATION_MISMATCH_MS = 14 * 24 * 60 * 60 * 1000;
const IST_OFFSET_MIN = 330; // +05:30
const IST_OFFSET_MS = IST_OFFSET_MIN * 60 * 1000;

const PAGE_FETCH_TIMEOUT_MS = 12000;
const PROBE_TIMEOUT_MS = 5000;
const MAX_LINKS_PER_PAGE = 250;
const PDF_RANGE_BYTES = 32768;

const MONTHS = {
  jan: 1, january: 1,
  feb: 2, february: 2,
  mar: 3, march: 3,
  apr: 4, april: 4,
  may: 5,
  jun: 6, june: 6,
  jul: 7, july: 7,
  aug: 8, august: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10,
  nov: 11, november: 11,
  dec: 12, december: 12
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store"
    }
  });
}

function clampInt(raw, fallback, min, max) {
  const n = Number.parseInt(String(raw ?? ""), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function cleanText(value) {
  return String(value || "")
    .replace(/<script\b[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript\b[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<!--([\s\S]*?)-->/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;|&#160;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/\s+/g, " ")
    .trim();
}

function stripHtmlNoise(html) {
  return String(html || "")
    .replace(/<script\b[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript\b[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<!--([\s\S]*?)-->/g, " ");
}

async function sha256(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(value)));
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
}

function normalizeUrlForKey(rawUrl) {
  try {
    const u = new URL(rawUrl);
    u.hash = "";
    u.hostname = u.hostname.toLowerCase();
    const dropParams = [];
    for (const k of u.searchParams.keys()) {
      if (/^(utm_|fbclid|gclid|_ga|_gl|mc_cid|mc_eid)$/i.test(k) || /^utm_/i.test(k)) {
        dropParams.push(k);
      }
    }
    for (const k of dropParams) u.searchParams.delete(k);
    const sorted = Array.from(u.searchParams.entries()).sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
    u.search = "";
    for (const [k, v] of sorted) u.searchParams.append(k, v);
    u.pathname = u.pathname.replace(/\/{2,}/g, "/");
    if (u.pathname.length > 1) u.pathname = u.pathname.replace(/\/+$/, "");
    return u.href;
  } catch (_) {
    return String(rawUrl || "").trim();
  }
}

function isPdfOrDocUrl(rawUrl) {
  const s = String(rawUrl || "");
  return /\.(pdf|docx?|xlsx?|zip)(?:$|[?#])/i.test(s) || LIFERAY_DOC_PATH_RE.test(s);
}

function isPdfUrl(rawUrl) {
  const s = String(rawUrl || "");
  return /\.pdf(?:$|[?#])/i.test(s) || LIFERAY_DOC_PATH_RE.test(s);
}

function normalizeTitleForKey(title) {
  return String(title || "")
    .toLowerCase()
    .replace(/\b(new|latest|updated|click here)\b/gi, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .slice(0, 220);
}

async function buildNoticeKey(siteId, url, title) {
  const normUrl = normalizeUrlForKey(url);
  if (isPdfOrDocUrl(normUrl)) {
    return { noticeKey: await sha256(`${siteId}|doc|${normUrl}`), normalizedUrl: normUrl };
  }
  return {
    noticeKey: await sha256(`${siteId}|html|${normUrl}|${normalizeTitleForKey(title)}`),
    normalizedUrl: normUrl
  };
}

function safeHostname(rawUrl) {
  try { return new URL(rawUrl).hostname.toLowerCase(); } catch (_) { return ""; }
}

function isExcludedHost(hostname) {
  const h = String(hostname || "").toLowerCase();
  return EXCLUDED_DOMAINS_RE.test(h) || SOCIAL_OR_NON_NOTICE_HOST_RE.test(h);
}

function isTrustedSiteHost(site, hostname) {
  const host = String(hostname || "").toLowerCase();
  if (isExcludedHost(host)) return false;
  try {
    const baseHost = new URL(site.url).hostname.toLowerCase();
    const stripWww = d => d.replace(/^www\./, "");
    if (host === baseHost || stripWww(host) === stripWww(baseHost)) return true;
  } catch (_) {}
  const allowed = TRUSTED_SITE_HOSTS[site.id] || [];
  return allowed.some(domain => host === domain || host.endsWith("." + domain));
}

function isCandidateMonitorPage(link, site) {
  try {
    const u = new URL(link.url);
    if (!["https:", "http:"].includes(u.protocol)) return false;
    if (!isTrustedSiteHost(site, u.hostname)) return false;
    if (NON_CRAWLABLE_SUBDOMAINS_RE.test(u.hostname)) return false;
    if (isPdfOrDocUrl(u.href)) return false;
    if (NON_HTML_ASSET_RE.test(u.href)) return false;
    if (NON_NOTICE_PATH_RE.test(u.pathname + u.search)) return false;
    if (NON_CRAWLABLE_PATH_RE.test(u.pathname + u.search)) return false;
    if (EXCLUDED_NOTICE_RE.test(link.title || "")) return false;
    return MONITOR_PAGE_HINTS.test(`${link.title || ""} ${u.pathname}`);
  } catch (_) {
    return false;
  }
}

function categoryFor(title, url) {
  const text = `${title || ""} ${url || ""}`.trim();
  const titleClean = String(title || "");
  if (!text) return null;
  // Block obvious non-candidate notices (financial results, tenders, RFPs, admin docs)
  if (EXCLUDED_NOTICE_RE.test(titleClean) || /\/(tender|rfp|eoi|annual-report|financial-result)/i.test(String(url || ""))) {
    return null;
  }
  for (const [name, pattern] of CATEGORY_RULES) {
    if (pattern.test(text)) {
      // Extra guard for "Results" matching generic financial phrases in URLs
      if (name === "Results" && /\b(quarter|q[1-4]|fy\s*20\d\d|audited|unaudited|financial|profit|revenue|net\s*worth|board)\b/i.test(titleClean)) {
        if (!/\b(exam|po|so|clerk|assistant|officer|recruitment|roll\s*no|interview|mains|prelims|provisional|allotment|shortlist|merit|score)\b/i.test(titleClean)) {
          continue;
        }
      }
      // Extra guard for "Recruitment" matching bare "notification" or "circular"
      if (name === "Corrigendum" && /\b(tender|rfp|contract|bid|empanel|lease|premises|auction|vendor)\b/i.test(titleClean)) {
        continue;
      }
      return name;
    }
  }
  return null;
}

// ============================================================
// Publication Timestamp Parsing (Strict — no MM/DD guessing!)
// ============================================================

function isValidCalendarDate(year, month, day) {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (year < 2015 || year > 2035 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

function formatDateYmd(y, m, d) {
  return `${y}-${pad2(m)}-${pad2(d)}`;
}

function makeExactResult(ms, source, raw) {
  if (!Number.isFinite(ms)) return null;
  const dt = new Date(ms);
  if (Number.isNaN(dt.getTime())) return null;
  const istDate = new Date(ms + IST_OFFSET_MS);
  const ymd = formatDateYmd(istDate.getUTCFullYear(), istDate.getUTCMonth() + 1, istDate.getUTCDate());
  return {
    precision: "exact",
    ms,
    iso: dt.toISOString(),
    publishedDate: ymd,
    dayStartMs: null,
    dayEndMs: null,
    source,
    raw: String(raw || "").slice(0, 120)
  };
}

function makeDateOnlyResult(year, month, day, source, raw) {
  if (!isValidCalendarDate(year, month, day)) return null;
  const dayStartMs = Date.UTC(year, month - 1, day, 0, 0, 0, 0) - IST_OFFSET_MS;
  const dayEndMs = Date.UTC(year, month - 1, day, 23, 59, 59, 999) - IST_OFFSET_MS;
  return {
    precision: "date",
    ms: null,
    iso: null,
    publishedDate: formatDateYmd(year, month, day),
    dayStartMs,
    dayEndMs,
    source,
    raw: String(raw || "").slice(0, 120)
  };
}

function normalizeHour(hour, ampm) {
  let h = Number(hour);
  if (!ampm) return h >= 0 && h <= 23 ? h : -1;
  const ap = ampm.toUpperCase();
  if (h < 1 || h > 12) return -1;
  if (ap === "AM") return h === 12 ? 0 : h;
  if (ap === "PM") return h === 12 ? 12 : h + 12;
  return -1;
}

function parseTzOffsetMs(tzRaw) {
  if (!tzRaw) return IST_OFFSET_MS; // Indian official sites default to IST when clock time is explicit
  const tz = tzRaw.trim().toUpperCase();
  if (tz === "Z" || tz === "UTC" || tz === "GMT") return 0;
  if (tz === "IST") return IST_OFFSET_MS;
  const m = tz.match(/^([+-])(\d{2}):?'?(\d{2})'?$/);
  if (!m) return null;
  const sign = m[1] === "+" ? 1 : -1;
  const hh = Number(m[2]);
  const mm = Number(m[3]);
  if (hh > 14 || mm > 59) return null;
  return sign * (hh * 60 + mm) * 60 * 1000;
}

function parseIsoStrict(str, source) {
  const s = String(str || "").trim();
  const full = s.match(/^(\d{4})-(\d{2})-(\d{2})[T\s](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?\s*(Z|[+-]\d{2}:?\d{2}|IST|UTC|GMT)?$/i);
  if (full) {
    const [, yS, mS, dS, hS, minS, secS, tzS] = full;
    const y = Number(yS), mo = Number(mS), d = Number(dS);
    const h = Number(hS), mi = Number(minS), sec = Number(secS || 0);
    if (!isValidCalendarDate(y, mo, d) || h > 23 || mi > 59 || sec > 59) return null;
    const offMs = parseTzOffsetMs(tzS || "IST");
    if (offMs === null) return null;
    const ms = Date.UTC(y, mo - 1, d, h, mi, sec) - offMs;
    return makeExactResult(ms, tzS ? source : `${source}_assumed_ist`, s);
  }
  const dOnly = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (dOnly) {
    return makeDateOnlyResult(Number(dOnly[1]), Number(dOnly[2]), Number(dOnly[3]), source, s);
  }
  return null;
}

function parseTimestampFromText(rawText, sourcePrefix = "html_row") {
  const text = String(rawText || "").replace(/\s+/g, " ").trim();
  if (!text) return null;

  // 1) ISO-8601 full timestamp with time & timezone
  let m = text.match(/\b(\d{4})-(\d{2})-(\d{2})[T\s](\d{2}):(\d{2})(?::(\d{2}))?\s*(Z|[+-]\d{2}:?\d{2}|IST|UTC|GMT)\b/i);
  if (m) {
    const res = parseIsoStrict(m[0], `${sourcePrefix}_iso`);
    if (res) return res;
  }

  // 2) ISO-8601 date + time (assumed IST on Indian official site)
  m = text.match(/\b(\d{4})-(\d{2})-(\d{2})[T\s](\d{2}):(\d{2})(?::(\d{2}))?\b/);
  if (m) {
    const res = parseIsoStrict(m[0], `${sourcePrefix}_iso_datetime`);
    if (res) return res;
  }

  // 3) DD/MM/YYYY or DD.MM.YYYY or DD-MM-YYYY with explicit time HH:MM(:SS) [AM/PM] [TZ]
  m = text.match(/\b(\d{1,2})[/.\-](\d{1,2})[/.\-](\d{4})\s*(?:,|at|@|-|hrs\.?)?\s*(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?\s*(IST|UTC|GMT|Z|[+-]\d{2}:?\d{2})?\b/i);
  if (m) {
    const d = Number(m[1]), mo = Number(m[2]), y = Number(m[3]);
    const h = normalizeHour(m[4], m[7]);
    const mi = Number(m[5]), sec = Number(m[6] || 0);
    const offMs = parseTzOffsetMs(m[8] || "IST");
    if (isValidCalendarDate(y, mo, d) && h >= 0 && mi <= 59 && sec <= 59 && offMs !== null) {
      const ms = Date.UTC(y, mo - 1, d, h, mi, sec) - offMs;
      return makeExactResult(ms, m[8] ? `${sourcePrefix}_datetime` : `${sourcePrefix}_datetime_ist`, m[0]);
    }
  }

  // 4) DD MMM YYYY with explicit time
  m = text.match(/\b(\d{1,2})(?:st|nd|rd|th)?[\s,.\-]+([A-Za-z]{3,9})[\s,.\-]+(\d{4})\s*(?:,|at|@|-)?\s*(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?\s*(IST|UTC|GMT|Z|[+-]\d{2}:?\d{2})?\b/i);
  if (m) {
    const d = Number(m[1]), mo = MONTHS[m[2].toLowerCase()], y = Number(m[3]);
    const h = normalizeHour(m[4], m[7]);
    const mi = Number(m[5]), sec = Number(m[6] || 0);
    const offMs = parseTzOffsetMs(m[8] || "IST");
    if (mo && isValidCalendarDate(y, mo, d) && h >= 0 && mi <= 59 && sec <= 59 && offMs !== null) {
      const ms = Date.UTC(y, mo - 1, d, h, mi, sec) - offMs;
      return makeExactResult(ms, m[8] ? `${sourcePrefix}_datetime` : `${sourcePrefix}_datetime_ist`, m[0]);
    }
  }

  // 5) MMM DD, YYYY with explicit time
  m = text.match(/\b([A-Za-z]{3,9})\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})\s*(?:,|at|@|-)?\s*(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?\s*(IST|UTC|GMT|Z|[+-]\d{2}:?\d{2})?\b/i);
  if (m) {
    const mo = MONTHS[m[1].toLowerCase()], d = Number(m[2]), y = Number(m[3]);
    const h = normalizeHour(m[4], m[7]);
    const mi = Number(m[5]), sec = Number(m[6] || 0);
    const offMs = parseTzOffsetMs(m[8] || "IST");
    if (mo && isValidCalendarDate(y, mo, d) && h >= 0 && mi <= 59 && sec <= 59 && offMs !== null) {
      const ms = Date.UTC(y, mo - 1, d, h, mi, sec) - offMs;
      return makeExactResult(ms, m[8] ? `${sourcePrefix}_datetime` : `${sourcePrefix}_datetime_ist`, m[0]);
    }
  }

  // 6) Date-only fallback (NEVER valid for 7-min normal scan; strictly bounded in multi-day recovery)
  // Avoid matching "last date", "closing date", "exam date", "valid upto", "to 31-12-2026" as publication date!
  const scrubbed = text
    .replace(/\b(?:last\s+date|closing\s+date|end\s+date|submission\s+deadline|apply\s+(?:by|till|upto|before)|exam(?:ination)?\s+date|interview\s+date|date\s+of\s+exam|valid\s+(?:till|upto)|extended\s+(?:till|upto)|commenc(?:e|es|ing)\s+from)\b[^.;|\n]{0,35}/gi, " ");

  m = scrubbed.match(/\b(\d{4})-(\d{2})-(\d{2})\b/);
  if (m) {
    const res = makeDateOnlyResult(Number(m[1]), Number(m[2]), Number(m[3]), `${sourcePrefix}_date_ist`, m[0]);
    if (res) return res;
  }

  m = scrubbed.match(/\b(\d{1,2})[/.\-](\d{1,2})[/.\-](\d{4})\b/);
  if (m) {
    const res = makeDateOnlyResult(Number(m[3]), Number(m[2]), Number(m[1]), `${sourcePrefix}_date_ist`, m[0]);
    if (res) return res;
  }

  m = scrubbed.match(/\b(\d{1,2})(?:st|nd|rd|th)?[\s,.\-]+([A-Za-z]{3,9})[\s,.\-]+(\d{4})\b/i);
  if (m && MONTHS[m[2].toLowerCase()]) {
    const res = makeDateOnlyResult(Number(m[3]), MONTHS[m[2].toLowerCase()], Number(m[1]), `${sourcePrefix}_date_ist`, m[0]);
    if (res) return res;
  }

  m = scrubbed.match(/\b([A-Za-z]{3,9})\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})\b/i);
  if (m && MONTHS[m[1].toLowerCase()]) {
    const res = makeDateOnlyResult(Number(m[3]), MONTHS[m[1].toLowerCase()], Number(m[2]), `${sourcePrefix}_date_ist`, m[0]);
    if (res) return res;
  }

  return null;
}

function parsePdfDateString(rawPdfDate, source) {
  const m = String(rawPdfDate || "").match(/D:(\d{4})(\d{2})(\d{2})(\d{2})?(\d{2})?(\d{2})?(Z|[+-]\d{2}'?\d{2}'?)?/i);
  if (!m) return null;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  if (!isValidCalendarDate(y, mo, d)) return null;
  if (m[4] === undefined || m[5] === undefined) {
    return makeDateOnlyResult(y, mo, d, source, m[0]);
  }
  const h = Number(m[4]), mi = Number(m[5]), sec = Number(m[6] || 0);
  if (h > 23 || mi > 59 || sec > 59) return null;
  let offMs = 0;
  if (m[7]) {
    const tzClean = m[7].replace(/'/g, "");
    const parsedOff = parseTzOffsetMs(tzClean);
    if (parsedOff === null) return null;
    offMs = parsedOff;
  } else {
    // PDF date without timezone offset is ambiguous — treat as unreliable for exact 7-min matching
    return makeDateOnlyResult(y, mo, d, `${source}_no_tz`, m[0]);
  }
  const ms = Date.UTC(y, mo - 1, d, h, mi, sec) - offMs;
  return makeExactResult(ms, source, m[0]);
}

function extractPdfMetadataDates(textChunk) {
  const modMatch = textChunk.match(/\/ModDate\s*\(([^)]+)\)/i);
  const createMatch = textChunk.match(/\/CreationDate\s*\(([^)]+)\)/i);
  const xmpModMatch = textChunk.match(/<xmp:ModifyDate>([^<]+)<\/xmp:ModifyDate>/i);
  const xmpCreateMatch = textChunk.match(/<xmp:CreateDate>([^<]+)<\/xmp:CreateDate>/i);
  const modDate = modMatch ? parsePdfDateString(modMatch[1], "pdf_mod_date") : (xmpModMatch ? parseIsoStrict(xmpModMatch[1], "pdf_xmp_mod_date") : null);
  const createDate = createMatch ? parsePdfDateString(createMatch[1], "pdf_creation_date") : (xmpCreateMatch ? parseIsoStrict(xmpCreateMatch[1], "pdf_xmp_create_date") : null);
  return { modDate, createDate };
}

function parseHttpLastModified(headers) {
  const lm = headers.get("last-modified");
  if (!lm) return { pub: null, suspect: false, reason: "missing_last_modified" };
  const lmMs = Date.parse(lm);
  if (!Number.isFinite(lmMs)) return { pub: null, suspect: true, reason: "unparseable_last_modified" };
  const year = new Date(lmMs).getUTCFullYear();
  if (year < 2015 || year > 2035) return { pub: null, suspect: true, reason: "out_of_range_last_modified" };

  const dateHeader = headers.get("date");
  const dateMs = dateHeader ? Date.parse(dateHeader) : NaN;
  const acceptRanges = headers.get("accept-ranges") || "";
  const contentLength = Number.parseInt(headers.get("content-length") || "", 10);
  const cacheControl = headers.get("cache-control") || "";

  // Reject dynamically regenerated Last-Modified headers (equal to Date header without static file cues)
  if (
    Number.isFinite(dateMs) &&
    Math.abs(dateMs - lmMs) <= 2000 &&
    (/no-store/i.test(cacheControl) || (!/bytes/i.test(acceptRanges) && !Number.isFinite(contentLength)))
  ) {
    return { pub: null, suspect: true, reason: "dynamic_last_modified_matches_date" };
  }

  return { pub: makeExactResult(lmMs, "pdf_http_last_modified", lm), suspect: false, reason: null };
}

// ============================================================
// HTML / JSON Link & Context Extraction (row-scoped!)
// ============================================================

function findEnclosingContainer(html, matchIndex, matchEnd) {
  const windowBefore = html.slice(Math.max(0, matchIndex - 500), matchIndex);
  const windowAfter = html.slice(matchEnd, Math.min(html.length, matchEnd + 500));

  for (const tag of ["tr", "li", "article"]) {
    const openRe = new RegExp(`<${tag}\\b[^>]*>`, "gi");
    let lastOpen = -1;
    let m;
    while ((m = openRe.exec(windowBefore)) !== null) lastOpen = m.index;
    const closeInBefore = windowBefore.toLowerCase().lastIndexOf(`</${tag}>`);
    if (lastOpen !== -1 && lastOpen > closeInBefore) {
      const closeInAfter = windowAfter.toLowerCase().indexOf(`</${tag}>`);
      const left = windowBefore.slice(lastOpen);
      const right = closeInAfter !== -1 ? windowAfter.slice(0, closeInAfter) : windowAfter.slice(0, 260);
      return left + html.slice(matchIndex, matchEnd) + right;
    }
  }
  // Fallback: bounded window around anchor
  return html.slice(Math.max(0, matchIndex - 220), Math.min(html.length, matchEnd + 220));
}

function extractTimeTagDate(containerHtml) {
  const m = containerHtml.match(/<time\b[^>]*datetime\s*=\s*(["'])([^"']+)\1[^>]*>/i);
  if (!m) return null;
  const dtRaw = m[2].trim();
  return parseIsoStrict(dtRaw, "html_time_tag") || parseTimestampFromText(dtRaw, "html_time_tag");
}

function extractLinksWithContext(rawHtml, base) {
  const html = stripHtmlNoise(rawHtml);
  const results = [];
  const pattern = /<a\b[^>]*href\s*=\s*(["'])(.*?)\1[^>]*>([\s\S]*?)<\/a>/gi;
  let match;
  while ((match = pattern.exec(html)) !== null) {
    const hrefRaw = match[2].trim();
    if (!hrefRaw || hrefRaw.startsWith("#") || /^(javascript:|mailto:|tel:|data:|blob:)/i.test(hrefRaw)) continue;
    const title = cleanText(match[3]);
    if (title.length < 3 || title.length > 350) continue;
    try {
      const u = new URL(hrefRaw, base);
      if (!["https:", "http:"].includes(u.protocol)) continue;
      if (isExcludedHost(u.hostname)) continue;
      if (NON_NOTICE_PATH_RE.test(u.pathname)) continue;
      const container = findEnclosingContainer(html, match.index, match.index + match[0].length);
      const containerText = cleanText(container);
      const inlinePub = extractTimeTagDate(container) || parseTimestampFromText(containerText, "html_row");
      results.push({ title, url: u.href, inlinePub });
    } catch (_) {}
  }
  return results;
}

function extractEmbeddedPdfLinksWithContext(rawSource, base) {
  const html = String(rawSource || "").replace(/\\\//g, "/").replace(/&amp;/gi, "&");
  const out = [];
  const seen = new Set();
  const pattern = /(?:https?:\/\/|\/|\.\/|\.\.\/)[^"'\s<>`\\]+?\.pdf(?:\?[^"'\s<>`\\]*)?/gi;
  let match;
  while ((match = pattern.exec(html)) !== null) {
    try {
      const u = new URL(match[0], base);
      if (!["https:", "http:"].includes(u.protocol) || isExcludedHost(u.hostname) || seen.has(u.href)) continue;
      seen.add(u.href);
      const start = Math.max(0, match.index - 220);
      const snippet = html.slice(start, Math.min(html.length, match.index + match[0].length + 220));
      const context = cleanText(snippet);
      const filename = decodeURIComponent(u.pathname.split("/").pop() || "Official PDF document");
      const title = context.length >= 8 ? context.slice(0, 220) : filename;
      const inlinePub = parseTimestampFromText(context, "embedded_pdf_context");
      out.push({ title, url: u.href, inlinePub });
    } catch (_) {}
  }
  return out;
}

function extractJsonLinksWithDates(data, base) {
  const out = [];
  const seen = new Set();
  const dateKeys = ["publishedAt", "publishDate", "pubDate", "releaseDate", "postDate", "datePosted", "uploadDate", "createdAt", "updatedAt", "date", "noticeDate"];
  const visit = (value) => {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) { for (const item of value) visit(item); return; }
    const title = value.title || value.headline || value.name || value.subject || value.noticeTitle || value.displayName;
    const href = value.url || value.link || value.href || value.redirectUrl || value.documentUrl || value.fileUrl;
    if (typeof title === "string" && typeof href === "string") {
      try {
        const u = new URL(href, base);
        if (["https:", "http:"].includes(u.protocol) && !isExcludedHost(u.hostname)) {
          let inlinePub = null;
          for (const dk of dateKeys) {
            if (typeof value[dk] === "string" && value[dk].trim()) {
              inlinePub = parseIsoStrict(value[dk], `json_${dk}`) || parseTimestampFromText(value[dk], `json_${dk}`);
              if (inlinePub) break;
            }
          }
          const key = `${u.href}|${title}`;
          if (!seen.has(key)) {
            seen.add(key);
            out.push({ title: cleanText(title), url: u.href, inlinePub });
          }
        }
      } catch (_) {}
    }
    for (const child of Object.values(value)) if (child && typeof child === "object") visit(child);
  };
  visit(data);
  return out;
}

function extractPaginationLinks(rawHtml, base, site) {
  const html = stripHtmlNoise(rawHtml);
  const paginationUrls = new Set();
  let hasPostBackPagination = false;
  if (/__doPostBack\([^)]*Page\$\d+/i.test(html)) {
    hasPostBackPagination = true;
  }
  const pattern = /<a\b[^>]*href\s*=\s*(["'])(.*?)\1[^>]*>([\s\S]*?)<\/a>/gi;
  let match;
  while ((match = pattern.exec(html)) !== null) {
    const href = match[2].trim();
    const label = cleanText(match[3]);
    if (!href || /^(javascript:|mailto:|tel:|#)/i.test(href)) {
      if (/^javascript:__doPostBack/i.test(href) && /Page\$\d+|next|older/i.test(`${href} ${label}`)) {
        hasPostBackPagination = true;
      }
      continue;
    }
    try {
      const u = new URL(href, base);
      if (!["https:", "http:"].includes(u.protocol)) continue;
      if (!isTrustedSiteHost(site, u.hostname)) continue;
      if (isPdfOrDocUrl(u.href)) continue;
      const hasPageParam = /[?&](page|pageno|pg|p|start|offset|currentpage)=\d+/i.test(u.search);
      const hasPagePath = /\/page\/\d+\/?$/i.test(u.pathname);
      const relNext = /\brel\s*=\s*(["'])next\1/i.test(match[0]);
      const isNextText = /^(next|next\s*page|older|more\s*notices?|»|›|>)$/i.test(label);
      const isNumericLabel = /^\d{1,2}$/.test(label);
      if (relNext || ((hasPageParam || hasPagePath) && (isNextText || isNumericLabel))) {
        if (normalizeUrlForKey(u.href) !== normalizeUrlForKey(base)) {
          paginationUrls.add(u.href);
        }
      }
    } catch (_) {}
  }
  return { urls: Array.from(paginationUrls).slice(0, 10), hasPostBackPagination };
}

function extractHtmlDocumentPublishedDate(rawHtml) {
  const html = String(rawHtml || "");
  // 1) OpenGraph / standard article meta tags
  const metaPatterns = [
    /<meta[^>]+property=["']article:published_time["'][^>]+content=["']([^"']+)["']/i,
    /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']article:published_time["']/i,
    /<meta[^>]+name=["'](?:pubdate|publishdate|publication_date|dc\.date\.issued|date)["'][^>]+content=["']([^"']+)["']/i,
    /<meta[^>]+content=["']([^"']+)["'][^>]+name=["'](?:pubdate|publishdate|publication_date|dc\.date\.issued|date)["']/i
  ];
  for (const re of metaPatterns) {
    const m = html.match(re);
    if (m && m[1]) {
      const parsed = parseIsoStrict(m[1], "html_meta_published") || parseTimestampFromText(m[1], "html_meta_published");
      if (parsed) return parsed;
    }
  }
  // 2) JSON-LD datePublished
  const ldRe = /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = ldRe.exec(html)) !== null) {
    try {
      const data = JSON.parse(m[1]);
      const stack = Array.isArray(data) ? [...data] : [data];
      while (stack.length) {
        const cur = stack.pop();
        if (!cur || typeof cur !== "object") continue;
        if (typeof cur.datePublished === "string") {
          const parsed = parseIsoStrict(cur.datePublished, "jsonld_datePublished");
          if (parsed) return parsed;
        }
        for (const v of Object.values(cur)) if (v && typeof v === "object") stack.push(v);
      }
    } catch (_) {}
  }
  // 3) Explicit <time datetime="...">
  const timeMatch = extractTimeTagDate(html.slice(0, 60000));
  if (timeMatch) return timeMatch;
  return null;
}

// ============================================================
// Fetching & Metadata Probing
// ============================================================

async function fetchPage(url) {
  const response = await fetch(url, {
    headers: {
      "user-agent": "Mozilla/5.0 (compatible; RecruitmentAlertTracker/4.0)",
      accept: "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8",
      "accept-language": "en-IN,en;q=0.9"
    },
    redirect: "follow",
    signal: AbortSignal.timeout(PAGE_FETCH_TIMEOUT_MS)
  });
  if (!response.ok) {
    const err = new Error(`HTTP ${response.status}`);
    err.httpStatus = response.status;
    throw err;
  }
  const finalUrl = response.url || url;
  const contentType = (response.headers.get("content-type") || "").toLowerCase();
  if (NON_HTML_CONTENT_TYPE_RE.test(contentType)) {
    try { await response.body?.cancel?.(); } catch (_) {}
    const err = new Error(`Non-HTML content-type for crawled page: ${contentType}`);
    err.httpStatus = response.status;
    err.nonHtmlContentType = contentType;
    throw err;
  }
  const body = await response.text();
  return { finalUrl, httpStatus: response.status, contentType, body };
}

function bytesToLatin1(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i++) out += String.fromCharCode(bytes[i]);
  return out;
}

async function probePdfTimestamp(url, inlinePub, budget) {
  const headers = { "user-agent": "Mozilla/5.0 (compatible; RecruitmentAlertTracker/4.0)" };
  let lmParsed = null;
  let lmSuspect = false;
  let contentLength = NaN;
  let httpStatus = null;
  let needRangeFallback = false;

  if (budget.remaining <= 0) return { probeStatus: "budget_exhausted", pub: inlinePub || null, reason: "probe_budget_exhausted" };
  budget.remaining--;

  try {
    const headResp = await fetch(url, {
      method: "HEAD",
      headers,
      redirect: "follow",
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS)
    });
    httpStatus = headResp.status;
    if (headResp.ok) {
      const ct = (headResp.headers.get("content-type") || "").toLowerCase();
      if (ct.includes("text/html")) {
        return { probeStatus: "unreliable", pub: null, reason: "pdf_url_returned_html_content_type", httpStatus };
      }
      contentLength = Number.parseInt(headResp.headers.get("content-length") || "", 10);
      const lmCheck = parseHttpLastModified(headResp.headers);
      lmParsed = lmCheck.pub;
      lmSuspect = lmCheck.suspect;
      if (!lmParsed) needRangeFallback = true;
    } else if (headResp.status === 405 || headResp.status === 403 || headResp.status === 501) {
      needRangeFallback = true;
    } else if (headResp.status === 404 || headResp.status === 410) {
      return { probeStatus: "blocked", pub: inlinePub || null, reason: `http_${headResp.status}`, httpStatus };
    } else if (headResp.status >= 500 || headResp.status === 429) {
      return { probeStatus: "pending_retry", pub: inlinePub || null, reason: `transient_http_${headResp.status}`, httpStatus };
    } else {
      return { probeStatus: "blocked", pub: inlinePub || null, reason: `http_${headResp.status}`, httpStatus };
    }
  } catch (err) {
    return { probeStatus: "pending_retry", pub: inlinePub || null, reason: `head_error:${String(err?.message || err).slice(0, 120)}` };
  }

  // Also read a small PDF Range chunk for /ModDate / /CreationDate cross-check or fallback
  let pdfMeta = { modDate: null, createDate: null };
  if (budget.remaining > 0 && (needRangeFallback || lmParsed)) {
    budget.remaining--;
    try {
      const rangeResp = await fetch(url, {
        method: "GET",
        headers: { ...headers, Range: `bytes=0-${PDF_RANGE_BYTES - 1}` },
        redirect: "follow",
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS)
      });
      if (rangeResp.ok || rangeResp.status === 206) {
        const ct = (rangeResp.headers.get("content-type") || "").toLowerCase();
        if (ct.includes("text/html")) {
          return { probeStatus: "unreliable", pub: null, reason: "pdf_range_returned_html", httpStatus: rangeResp.status };
        }
        if (!lmParsed) {
          const lmCheck = parseHttpLastModified(rangeResp.headers);
          if (lmCheck.pub) { lmParsed = lmCheck.pub; lmSuspect = false; }
          else if (lmCheck.suspect) lmSuspect = true;
        }
        const buf = new Uint8Array(await rangeResp.arrayBuffer());
        const chunkText = bytesToLatin1(buf.slice(0, PDF_RANGE_BYTES));
        pdfMeta = extractPdfMetadataDates(chunkText);
      } else if (rangeResp.status >= 500 || rangeResp.status === 429) {
        if (!lmParsed) {
          return { probeStatus: "pending_retry", pub: inlinePub || null, reason: `range_transient_${rangeResp.status}`, httpStatus: rangeResp.status };
        }
      }
    } catch (_) {
      // If we already have a verified Last-Modified header, tolerate Range timeout
      if (!lmParsed) {
        return { probeStatus: "pending_retry", pub: inlinePub || null, reason: "range_timeout" };
      }
    }
  }

  // Optional tail Range check for non-linearized PDFs when still missing both dates
  if (budget.remaining > 0 && !lmParsed && !pdfMeta.modDate && !pdfMeta.createDate && Number.isFinite(contentLength) && contentLength > PDF_RANGE_BYTES * 2) {
    budget.remaining--;
    try {
      const start = Math.max(0, contentLength - PDF_RANGE_BYTES);
      const tailResp = await fetch(url, {
        method: "GET",
        headers: { ...headers, Range: `bytes=${start}-${contentLength - 1}` },
        redirect: "follow",
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS)
      });
      if (tailResp.status === 206) {
        const buf = new Uint8Array(await tailResp.arrayBuffer());
        pdfMeta = extractPdfMetadataDates(bytesToLatin1(buf.slice(0, PDF_RANGE_BYTES)));
      }
    } catch (_) {}
  }

  // Cross-check Last-Modified vs PDF internal date to detect mass server re-uploads/migrations
  if (lmParsed && (pdfMeta.modDate || pdfMeta.createDate)) {
    const internal = pdfMeta.modDate || pdfMeta.createDate;
    const internalMs = internal.precision === "exact" ? internal.ms : internal.dayEndMs;
    if (Number.isFinite(internalMs) && lmParsed.ms - internalMs > PDF_MIGRATION_MISMATCH_MS) {
      return {
        probeStatus: "unreliable",
        pub: { ...lmParsed, source: "pdf_http_last_modified_mismatch" },
        reason: `last_modified (${lmParsed.iso}) is >14d newer than PDF internal date (${internal.iso || internal.publishedDate})`
      };
    }
  }

  if (lmParsed) return { probeStatus: "ok", pub: lmParsed, reason: "verified_pdf_http_last_modified", httpStatus };
  if (pdfMeta.modDate && pdfMeta.modDate.precision === "exact") {
    return { probeStatus: "ok", pub: pdfMeta.modDate, reason: "verified_pdf_mod_date", httpStatus };
  }
  if (pdfMeta.createDate && pdfMeta.createDate.precision === "exact") {
    return { probeStatus: "ok", pub: pdfMeta.createDate, reason: "verified_pdf_creation_date", httpStatus };
  }
  if (lmSuspect) {
    return { probeStatus: "unreliable", pub: inlinePub || null, reason: "suspect_dynamic_last_modified", httpStatus };
  }
  if (inlinePub) return { probeStatus: "ok", pub: inlinePub, reason: "fallback_inline_row_date", httpStatus };
  if (pdfMeta.modDate || pdfMeta.createDate) {
    return { probeStatus: "ok", pub: pdfMeta.modDate || pdfMeta.createDate, reason: "pdf_date_only", httpStatus };
  }
  return { probeStatus: "blocked", pub: null, reason: "no_reliable_timestamp_found", httpStatus };
}

async function probeHtmlNoticeTimestamp(url, inlinePub, budget) {
  if (budget.remaining <= 0) return { probeStatus: "budget_exhausted", pub: inlinePub || null, reason: "probe_budget_exhausted" };
  budget.remaining--;
  try {
    const resp = await fetch(url, {
      method: "GET",
      headers: {
        "user-agent": "Mozilla/5.0 (compatible; RecruitmentAlertTracker/4.0)",
        accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8"
      },
      redirect: "follow",
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS)
    });
    if (resp.status >= 500 || resp.status === 429) {
      return { probeStatus: "pending_retry", pub: inlinePub || null, reason: `transient_http_${resp.status}`, httpStatus: resp.status };
    }
    if (!resp.ok) {
      return { probeStatus: "blocked", pub: inlinePub || null, reason: `http_${resp.status}`, httpStatus: resp.status };
    }
    const ct = (resp.headers.get("content-type") || "").toLowerCase();
    if (!ct.includes("html")) {
      return { probeStatus: "blocked", pub: inlinePub || null, reason: "non_html_notice_target", httpStatus: resp.status };
    }
    const body = (await resp.text()).slice(0, 250000);
    // Intentionally ignore HTML page HTTP Last-Modified (unreliable on dynamic CMS pages).
    const parsed = extractHtmlDocumentPublishedDate(body);
    if (parsed) return { probeStatus: "ok", pub: parsed, reason: `verified_${parsed.source}`, httpStatus: resp.status };
    return { probeStatus: "ok", pub: inlinePub || null, reason: inlinePub ? "kept_inline_row_date" : "html_missing_published_meta", httpStatus: resp.status };
  } catch (err) {
    return { probeStatus: "pending_retry", pub: inlinePub || null, reason: `html_probe_error:${String(err?.message || err).slice(0, 120)}` };
  }
}

// ============================================================
// Window Eligibility Engine (Exact Mathematical Rules)
// ============================================================

function evaluateEligibility({ cycleMode, windowStartMs, windowEndMs, checkpointMs, nowMs, pub, probeStatus, probeReason }) {
  if (probeStatus === "unreliable") {
    return { eligible: false, decision: "silent_unreliable_timestamp", reason: probeReason || "Unreliable timestamp metadata" };
  }
  if (!pub || pub.precision === "none") {
    return { eligible: false, decision: "silent_missing_timestamp", reason: probeReason || "No reliable publication timestamp" };
  }

  if (pub.precision === "exact") {
    if (pub.ms > nowMs + FUTURE_SKEW_TOLERANCE_MS) {
      return { eligible: false, decision: "silent_unreliable_timestamp", reason: `Future-dated timestamp ${pub.iso}` };
    }
    if (cycleMode === "recovery") {
      if (checkpointMs !== null && pub.ms <= checkpointMs) {
        return { eligible: false, decision: "silent_before_checkpoint", reason: `Published ${pub.iso} <= checkpoint ${new Date(checkpointMs).toISOString()}` };
      }
      if (pub.ms > windowEndMs) {
        return { eligible: false, decision: "deferred_future_cycle", reason: `Published ${pub.iso} > cycleEnd ${new Date(windowEndMs).toISOString()} (deferred to next cycle)` };
      }
      return { eligible: true, decision: "eligible", reason: `Recovery exact timestamp ${pub.iso} within (${new Date(checkpointMs).toISOString()}, ${new Date(windowEndMs).toISOString()}]` };
    }
    // normal or bootstrap (strict 7-minute window)
    if (pub.ms >= windowStartMs && pub.ms <= windowEndMs) {
      return { eligible: true, decision: "eligible", reason: `Normal exact timestamp ${pub.iso} within [${new Date(windowStartMs).toISOString()}, ${new Date(windowEndMs).toISOString()}]` };
    }
    if (pub.ms > windowEndMs) {
      return { eligible: false, decision: "deferred_future_cycle", reason: `Published ${pub.iso} > cycleEnd ${new Date(windowEndMs).toISOString()} (deferred to next cycle)` };
    }
    return { eligible: false, decision: "silent_outside_window", reason: `Published ${pub.iso} outside 7m window [${new Date(windowStartMs).toISOString()}, ${new Date(windowEndMs).toISOString()}]` };
  }

  if (pub.precision === "date") {
    // A 24h calendar day in IST can NEVER prove publication in a 7-minute normal window.
    if (cycleMode !== "recovery" || checkpointMs === null) {
      return {
        eligible: false,
        decision: "silent_ambiguous_date",
        reason: `Date-only (${pub.publishedDate} IST) is ambiguous for 7-minute ${cycleMode} window`
      };
    }
    // Multi-day recovery proof: eligible ONLY if ENTIRE IST calendar day lies strictly in (checkpoint, windowEnd].
    if (pub.dayEndMs <= checkpointMs) {
      return { eligible: false, decision: "silent_before_checkpoint", reason: `Entire IST day ${pub.publishedDate} <= checkpoint` };
    }
    if (pub.dayStartMs > checkpointMs && pub.dayEndMs <= windowEndMs) {
      return {
        eligible: true,
        decision: "eligible",
        reason: `Entire IST day ${pub.publishedDate} lies strictly inside recovery interval`
      };
    }
    return {
      eligible: false,
      decision: "silent_ambiguous_date",
      reason: `Date-only (${pub.publishedDate} IST) straddles recovery boundary without clock time`
    };
  }

  return { eligible: false, decision: "silent_missing_timestamp", reason: "Unsupported timestamp precision" };
}

// ============================================================
// Core Cycle State Machine
// ============================================================

async function ensureOrgState(env, site, nowIso) {
  await env.DB.prepare(
    `INSERT OR IGNORE INTO org_scan_state (site_id, organization, updated_at) VALUES (?, ?, ?)`
  ).bind(site.id, site.name, nowIso).run();
  return env.DB.prepare(`SELECT * FROM org_scan_state WHERE site_id=?`).bind(site.id).first();
}

async function seedNewCycle(env, site, state, nowMs, nowIso, config) {
  const cycleId = crypto.randomUUID();
  let cycleMode;
  let windowStartIso;
  const windowEndIso = nowIso;

  if (!state.last_successful_scan_at) {
    cycleMode = "bootstrap";
    windowStartIso = new Date(nowMs - NORMAL_WINDOW_MS).toISOString();
  } else {
    const checkpointMs = Date.parse(state.last_successful_scan_at);
    const gapMs = nowMs - checkpointMs;
    if (state.recovery_required === 1 || !Number.isFinite(checkpointMs) || gapMs > NORMAL_WINDOW_MS) {
      cycleMode = "recovery";
      windowStartIso = state.last_successful_scan_at;
    } else {
      cycleMode = "normal";
      windowStartIso = new Date(nowMs - NORMAL_WINDOW_MS).toISOString();
    }
  }

  const seedPages = [];
  const seenNorm = new Set();
  const addSeed = (pageUrl, role, depth = 0) => {
    const norm = normalizeUrlForKey(pageUrl);
    if (!norm || seenNorm.has(norm)) return;
    seenNorm.add(norm);
    seedPages.push({ pageUrl, role, depth });
  };

  addSeed(site.url, "landing", 0);
  for (const extraUrl of site.extraUrls || []) addSeed(extraUrl, "extra", 0);

  // Pull bounded enabled discovered pages from legacy `monitor_pages` (read-only during shadow mode)
  if (config.maxDiscoveredPerCycle > 0) {
    try {
      const disabledRows = await env.DB.prepare(
        `SELECT page_url FROM rat_monitor_overrides WHERE site_id=? AND enabled=0`
      ).bind(site.id).all();
      const disabledSet = new Set((disabledRows.results || []).map(r => normalizeUrlForKey(r.page_url)));

      const discRows = await env.DB.prepare(
        `SELECT page_url, title FROM monitor_pages
         WHERE site_id=?
         ORDER BY COALESCE(last_success, '') ASC, first_seen DESC
         LIMIT ?`
      ).bind(site.id, config.maxDiscoveredPerCycle * 3).all();

      let added = 0;
      for (const row of discRows.results || []) {
        if (added >= config.maxDiscoveredPerCycle) break;
        const norm = normalizeUrlForKey(row.page_url);
        if (disabledSet.has(norm) || seenNorm.has(norm)) continue;
        if (!isCandidateMonitorPage({ url: row.page_url, title: row.title || "" }, site)) continue;
        addSeed(row.page_url, "discovered", 0);
        added++;
      }
    } catch (_) {
      // Safe fallback if monitor_pages table doesn't exist yet
    }
  }

  const stmts = seedPages.map(p =>
    env.DB.prepare(
      `INSERT OR IGNORE INTO scan_cycle_pages
       (cycle_id, site_id, page_url, page_role, depth, is_required, status, attempts)
       VALUES (?, ?, ?, ?, ?, 1, 'pending', 0)`
    ).bind(cycleId, site.id, p.pageUrl, p.role, p.depth)
  );
  stmts.push(
    env.DB.prepare(
      `UPDATE org_scan_state
       SET active_cycle_id=?,
           cycle_started_at=?,
           cycle_window_start=?,
           cycle_window_end=?,
           cycle_mode=?,
           cycle_pages_total=?,
           cycle_pages_done=0,
           cycle_pages_failed=0,
           last_attempt_at=?,
           updated_at=?
       WHERE site_id=?`
    ).bind(cycleId, nowIso, windowStartIso, windowEndIso, cycleMode, seedPages.length, nowIso, nowIso, site.id)
  );
  await env.DB.batch(stmts);
  return env.DB.prepare(`SELECT * FROM org_scan_state WHERE site_id=?`).bind(site.id).first();
}

async function recordLegacyChange(env, site, pageUrl, title, detail, eventKey, nowIso) {
  await env.DB.prepare(
    `INSERT OR IGNORE INTO change_events
     (id, site_id, organization, page_url, title, detail, detected_at, event_key)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(crypto.randomUUID(), site.id, site.name, pageUrl, title, detail, nowIso, eventKey).run();
}

async function processNoticeCandidate({ env, site, state, link, category, sourcePageUrl, nowMs, nowIso, config, probeBudget, counters }) {
  const { noticeKey, normalizedUrl } = await buildNoticeKey(site.id, link.url, link.title);
  const windowStartMs = Date.parse(state.cycle_window_start);
  const windowEndMs = Date.parse(state.cycle_window_end);
  const checkpointMs = state.last_successful_scan_at ? Date.parse(state.last_successful_scan_at) : null;

  // Check existing audit record (by canonical notice_key or doc normalizedUrl)
  let existingAudit = await env.DB.prepare(
    `SELECT * FROM notice_audit WHERE notice_key=?`
  ).bind(noticeKey).first();

  if (!existingAudit && isPdfOrDocUrl(normalizedUrl)) {
    existingAudit = await env.DB.prepare(
      `SELECT * FROM notice_audit WHERE site_id=? AND normalized_url=? LIMIT 1`
    ).bind(site.id, normalizedUrl).first();
  }

  // Permanent dedupe: once queued/shadow-eligible or permanently evaluated, never re-alert
  if (existingAudit) {
    if (["notify_queued", "shadow_eligible", "silent_already_seen", "silent_before_checkpoint"].includes(existingAudit.notify_decision)) {
      await env.DB.prepare(
        `UPDATE notice_audit SET last_seen_at=? WHERE notice_key=?`
      ).bind(nowIso, existingAudit.notice_key).run();
      return { dated: existingAudit.published_precision !== "none", pubMs: existingAudit.published_at ? Date.parse(existingAudit.published_at) : null, pubDayEndMs: existingAudit.published_date ? parseIsoStrict(existingAudit.published_date, "cache")?.dayEndMs : null };
    }
    // Re-evaluate notices posted mid-cycle (deferred_future_cycle) without re-probing
    const isDeferred = existingAudit.notify_decision === "deferred_future_cycle";
    // If already evaluated with no pending retry or deferral needed, avoid re-probing forever
    if (existingAudit.probe_status !== "pending_retry" && !isDeferred) {
      await env.DB.prepare(
        `UPDATE notice_audit SET last_seen_at=? WHERE notice_key=?`
      ).bind(nowIso, existingAudit.notice_key).run();
      return { dated: existingAudit.published_precision !== "none", pubMs: existingAudit.published_at ? Date.parse(existingAudit.published_at) : null, pubDayEndMs: existingAudit.published_date ? parseIsoStrict(existingAudit.published_date, "cache")?.dayEndMs : null };
    }
  }

  // Cross-check pre-migration legacy `seen_items` (never duplicate pre-existing alerts!)
  if (!existingAudit) {
    try {
      const legacy = await env.DB.prepare(
        `SELECT item_key FROM seen_items WHERE organization=? AND url=? AND category=? LIMIT 1`
      ).bind(site.name, link.url, category).first();
      if (legacy) {
        await env.DB.prepare(
          `INSERT OR IGNORE INTO notice_audit
           (notice_key, site_id, organization, category, title, url, normalized_url, source_page_url,
            first_discovered_at, last_seen_at, published_at, published_date, published_precision,
            published_source, published_raw, probe_status, probe_attempts, last_probed_at,
            notify_decision, decision_reason, cycle_id, cycle_mode)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'not_needed', 0, NULL, 'silent_already_seen', ?, ?, ?)`
        ).bind(
          noticeKey, site.id, site.name, category, link.title, link.url, normalizedUrl, sourcePageUrl,
          nowIso, nowIso,
          link.inlinePub?.iso || null, link.inlinePub?.publishedDate || null, link.inlinePub?.precision || "none",
          link.inlinePub?.source || "missing", link.inlinePub?.raw || null,
          "Present in pre-migration seen_items", state.active_cycle_id, state.cycle_mode
        ).run();
        counters.silent++;
        return { dated: !!link.inlinePub, pubMs: link.inlinePub?.ms || null, pubDayEndMs: link.inlinePub?.dayEndMs || null };
      }
    } catch (_) {}
  }

  // Resolve reliable publication timestamp (prefer exact timestamp; probe PDF/HTML if missing or date-only)
  let pub = link.inlinePub || null;
  let probeStatus = "not_needed";
  let probeReason = pub ? `inline_${pub.source}` : "no_inline_timestamp";
  let probeAttempts = existingAudit?.probe_attempts || 0;
  let lastProbedAt = existingAudit?.last_probed_at || null;

  if (existingAudit && existingAudit.notify_decision === "deferred_future_cycle" && existingAudit.published_precision === "exact" && existingAudit.published_at) {
    pub = makeExactResult(Date.parse(existingAudit.published_at), existingAudit.published_source || "cached_exact", existingAudit.published_raw || existingAudit.published_at);
    probeStatus = existingAudit.probe_status || "ok";
    probeReason = "reevaluated_deferred_future_cycle";
  } else if (!pub || pub.precision !== "exact") {
    if (isPdfUrl(link.url)) {
      const probeRes = await probePdfTimestamp(link.url, pub, probeBudget);
      probeStatus = probeRes.probeStatus;
      probeReason = probeRes.reason;
      pub = probeRes.pub;
      if (probeStatus !== "budget_exhausted") {
        probeAttempts++;
        lastProbedAt = nowIso;
      }
    } else if (isTrustedSiteHost(site, safeHostname(link.url)) && !NON_CRAWLABLE_SUBDOMAINS_RE.test(safeHostname(link.url))) {
      const probeRes = await probeHtmlNoticeTimestamp(link.url, pub, probeBudget);
      probeStatus = probeRes.probeStatus;
      probeReason = probeRes.reason;
      pub = probeRes.pub;
      if (probeStatus !== "budget_exhausted") {
        probeAttempts++;
        lastProbedAt = nowIso;
      }
    }
  }

  // If probe hit budget or transient failure (< 3 attempts), defer decision without alerting
  let decision;
  let decisionReason;
  if (probeStatus === "budget_exhausted") {
    probeStatus = "pending_retry";
    decision = "pending_probe";
    decisionReason = "Metadata probe budget reached; retrying next run";
  } else if (probeStatus === "pending_retry" && probeAttempts < 3) {
    decision = "pending_probe";
    decisionReason = `Transient metadata probe failure (attempt ${probeAttempts}/3): ${probeReason}`;
  } else if (probeStatus === "pending_retry" && probeAttempts >= 3) {
    probeStatus = "failed";
    decision = "silent_probe_failed";
    decisionReason = `Metadata probe failed after 3 attempts: ${probeReason}`;
  } else {
    const evalRes = evaluateEligibility({
      cycleMode: state.cycle_mode,
      windowStartMs,
      windowEndMs,
      checkpointMs,
      nowMs,
      pub,
      probeStatus,
      probeReason
    });
    decision = evalRes.eligible
      ? ((config.shadowMode || config.dryRunNotify) ? "shadow_eligible" : "notify_queued")
      : evalRes.decision;
    decisionReason = evalRes.reason;
  }

  await env.DB.prepare(
    `INSERT INTO notice_audit
     (notice_key, site_id, organization, category, title, url, normalized_url, source_page_url,
      first_discovered_at, last_seen_at, published_at, published_date, published_precision,
      published_source, published_raw, probe_status, probe_attempts, last_probed_at,
      notify_decision, decision_reason, cycle_id, cycle_mode)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(notice_key) DO UPDATE SET
       last_seen_at=excluded.last_seen_at,
       title=excluded.title,
       published_at=excluded.published_at,
       published_date=excluded.published_date,
       published_precision=excluded.published_precision,
       published_source=excluded.published_source,
       published_raw=excluded.published_raw,
       probe_status=excluded.probe_status,
       probe_attempts=excluded.probe_attempts,
       last_probed_at=excluded.last_probed_at,
       notify_decision=excluded.notify_decision,
       decision_reason=excluded.decision_reason,
       cycle_id=excluded.cycle_id,
       cycle_mode=excluded.cycle_mode`
  ).bind(
    noticeKey, site.id, site.name, category, link.title, link.url, normalizedUrl, sourcePageUrl,
    nowIso, nowIso,
    pub?.iso || null, pub?.publishedDate || null, pub?.precision || "none",
    pub?.source || "missing", pub?.raw || null,
    probeStatus, probeAttempts, lastProbedAt,
    decision, decisionReason, state.active_cycle_id, state.cycle_mode
  ).run();

  // Save to legacy dashboard table ONLY when NOT in shadow mode (both eligible and silent notices!)
  if (!config.shadowMode && decision !== "pending_probe" && decision !== "deferred_future_cycle") {
    await env.DB.prepare(
      `INSERT OR IGNORE INTO seen_items
       (item_key, organization, category, title, url, first_seen)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).bind(noticeKey, site.name, category, link.title || "Official update", link.url, nowIso).run();
  }

  if (decision === "notify_queued" || decision === "shadow_eligible") {
    const outboxStatus = (config.shadowMode || config.dryRunNotify) ? "shadow" : "pending";
    const insertOutbox = await env.DB.prepare(
      `INSERT OR IGNORE INTO notification_outbox
       (notice_key, site_id, organization, category, title, url, published_at, published_date,
        published_precision, published_source, trigger_mode, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      noticeKey, site.id, site.name, category, link.title, link.url,
      pub?.iso || null, pub?.publishedDate || null, pub?.precision || "exact",
      pub?.source || "unknown",
      state.cycle_mode === "recovery" ? "recovery" : "normal",
      outboxStatus, nowIso, nowIso
    ).run();
    if ((insertOutbox.meta?.changes || 0) > 0) {
      counters.eligible++;
      if (outboxStatus === "pending") counters.queuedForPush++;
    }
  } else if (decision !== "pending_probe") {
    counters.silent++;
  } else {
    counters.pendingProbes++;
  }

  return {
    dated: !!pub && pub.precision !== "none",
    pubMs: pub?.precision === "exact" ? pub.ms : null,
    pubDayEndMs: pub?.precision === "date" ? pub.dayEndMs : null
  };
}

async function scanCyclePage({ env, site, state, cyclePage, nowMs, nowIso, config, probeBudget, counters }) {
  const fetched = await fetchPage(cyclePage.page_url);
  const { finalUrl, body, contentType, httpStatus } = fetched;
  let links = [];
  let pagination = { urls: [], hasPostBackPagination: false };
  let visibleText = "";

  if (contentType.includes("json") || /^\s*[\[{]/.test(body)) {
    try {
      const data = JSON.parse(body);
      links = extractJsonLinksWithDates(data, finalUrl);
      visibleText = JSON.stringify(data);
    } catch (_) {
      links = extractLinksWithContext(body, finalUrl);
      pagination = extractPaginationLinks(body, finalUrl, site);
      visibleText = cleanText(body);
    }
  } else {
    links = extractLinksWithContext(body, finalUrl);
    pagination = extractPaginationLinks(body, finalUrl, site);
    visibleText = cleanText(body);
  }

  const embeddedPdfs = extractEmbeddedPdfLinksWithContext(body, finalUrl);
  const dedupMap = new Map();
  for (const item of [...links, ...embeddedPdfs]) {
    if (!item?.url) continue;
    const key = normalizeUrlForKey(item.url);
    const prev = dedupMap.get(key);
    if (!prev) {
      dedupMap.set(key, item);
    } else {
      // Keep the richest entry (prefer exact inline timestamp and cleaner title)
      const bestPub = (item.inlinePub?.precision === "exact" && prev.inlinePub?.precision !== "exact")
        ? item.inlinePub
        : (prev.inlinePub || item.inlinePub);
      const bestTitle = (prev.title.length < 12 && item.title.length >= 12) ? item.title : prev.title;
      dedupMap.set(key, { url: prev.url, title: bestTitle, inlinePub: bestPub });
    }
  }
  const uniqueLinks = Array.from(dedupMap.values()).slice(0, MAX_LINKS_PER_PAGE);

  // Track candidate sub-pages & diagnostics for legacy dashboard (skip writes in SHADOW_MODE)
  const discoveredPages = [];
  let datedOnPage = 0;
  let newerThanCheckpointCount = 0;
  const checkpointMs = state.last_successful_scan_at ? Date.parse(state.last_successful_scan_at) : null;
  const normalStartMs = Date.parse(state.cycle_window_start);

  for (const link of uniqueLinks) {
    if (isCandidateMonitorPage(link, site)) {
      discoveredPages.push(link);
    }
    const category = categoryFor(link.title, link.url);
    if (!category) continue;
    const outcome = await processNoticeCandidate({
      env, site, state, link, category, sourcePageUrl: finalUrl,
      nowMs, nowIso, config, probeBudget, counters
    });
    if (outcome.dated) {
      datedOnPage++;
      const latestPossibleMs = outcome.pubMs ?? outcome.pubDayEndMs;
      const compareMs = (state.cycle_mode === "recovery" && checkpointMs !== null) ? checkpointMs : normalStartMs;
      if (Number.isFinite(latestPossibleMs) && latestPossibleMs > compareMs) {
        newerThanCheckpointCount++;
      }
    }
  }

  // Enqueue pagination pages when in listing roles (`landing`, `extra`, `pagination`)
  let paginationOverflow = false;
  if (["landing", "extra", "pagination"].includes(cyclePage.page_role)) {
    const maxDepth = state.cycle_mode === "recovery" ? config.maxPaginationDepthRecovery : config.maxPaginationDepthNormal;
    const shouldStopPaging = (newerThanCheckpointCount === 0 && ((cyclePage.depth >= 1 && datedOnPage >= 2) || (cyclePage.depth === 0 && datedOnPage >= 5)));

    if (pagination.urls.length && !shouldStopPaging) {
      if (cyclePage.depth >= maxDepth) {
        if (state.cycle_mode === "recovery" && newerThanCheckpointCount > 0) {
          paginationOverflow = true;
          counters.paginationOverflow = true;
        }
      } else {
        const nextDepth = cyclePage.depth + 1;
        const pageStmts = pagination.urls.map(pu =>
          env.DB.prepare(
            `INSERT OR IGNORE INTO scan_cycle_pages
             (cycle_id, site_id, page_url, page_role, depth, is_required, status, attempts)
             VALUES (?, ?, ?, 'pagination', ?, 1, 'pending', 0)`
          ).bind(state.active_cycle_id, site.id, pu, nextDepth)
        );
        for (let i = 0; i < pageStmts.length; i += 50) {
          await env.DB.batch(pageStmts.slice(i, i + 50));
        }
      }
    }
    if (pagination.hasPostBackPagination) {
      counters.postbackPaginationSeen = true;
    }
  }

  // Update legacy dashboard diagnostic tables ONLY when NOT in shadow mode
  if (!config.shadowMode) {
    try {
      const pageHash = await sha256(visibleText.slice(0, 500000));
      const prevSnap = await env.DB.prepare(
        `SELECT content_hash, last_changed FROM page_snapshots WHERE site_id=? AND page_url=?`
      ).bind(site.id, finalUrl).first();
      const legacyStmts = [];
      for (const dp of discoveredPages.slice(0, 40)) {
        legacyStmts.push(
          env.DB.prepare(
            `INSERT INTO monitor_pages (site_id, page_url, title, first_seen, last_attempt, last_success, last_error)
             VALUES (?, ?, ?, ?, NULL, NULL, NULL)
             ON CONFLICT(site_id, page_url) DO UPDATE SET title=excluded.title`
          ).bind(site.id, dp.url, dp.title, nowIso)
        );
      }
      if (cyclePage.page_role === "discovered") {
        legacyStmts.push(
          env.DB.prepare(
            `UPDATE monitor_pages SET last_attempt=?, last_success=?, last_error=NULL WHERE site_id=? AND page_url=?`
          ).bind(nowIso, nowIso, site.id, cyclePage.page_url)
        );
      }
      legacyStmts.push(
        env.DB.prepare(
          `INSERT OR REPLACE INTO page_snapshots (site_id, page_url, content_hash, last_checked, last_changed)
           VALUES (?, ?, ?, ?, ?)`
        ).bind(site.id, finalUrl, pageHash, nowIso, (prevSnap && prevSnap.content_hash !== pageHash) ? nowIso : (prevSnap?.last_changed || null))
      );
      for (let i = 0; i < legacyStmts.length; i += 50) {
        await env.DB.batch(legacyStmts.slice(i, i + 50));
      }
      if (prevSnap && prevSnap.content_hash !== pageHash) {
        const evKey = await sha256(`page-change|${site.id}|${finalUrl}|${pageHash}`);
        await recordLegacyChange(env, site, finalUrl, "Official webpage content changed", "Visible text changed (silent diagnostic).", evKey, nowIso);
      }
    } catch (diagErr) {
      console.warn("Legacy diagnostic update skipped", site.id, String(diagErr));
    }
  }

  await env.DB.prepare(
    `UPDATE scan_cycle_pages
     SET status='done', http_status=?, last_error=NULL, scanned_at=?, next_attempt_at=NULL
     WHERE cycle_id=? AND page_url=?`
  ).bind(httpStatus, nowIso, state.active_cycle_id, cyclePage.page_url).run();

  counters.pagesDone++;
  return { paginationOverflow };
}

async function retryPendingMetadataProbes(env, site, state, nowMs, nowIso, config, probeBudget, counters) {
  if (probeBudget.remaining <= 0) return;
  const retryBefore = new Date(nowMs - 4 * 60 * 1000).toISOString();
  const rows = await env.DB.prepare(
    `SELECT notice_key, category, title, url, source_page_url, published_raw, published_precision,
            published_source, published_date, published_at
     FROM notice_audit
     WHERE site_id=? AND probe_status='pending_retry' AND probe_attempts < 3
       AND (probe_attempts = 0 OR last_probed_at IS NULL OR last_probed_at <= ?)
     ORDER BY first_discovered_at ASC
     LIMIT 6`
  ).bind(site.id, retryBefore).all();

  for (const r of rows.results || []) {
    if (probeBudget.remaining <= 0) break;
    let inlinePub = null;
    if (r.published_precision === "exact" && r.published_at) {
      inlinePub = makeExactResult(Date.parse(r.published_at), r.published_source || "cached_exact", r.published_raw || r.published_at);
    } else if (r.published_precision === "date" && r.published_date) {
      inlinePub = parseIsoStrict(r.published_date, r.published_source || "cached_date");
    }
    await processNoticeCandidate({
      env,
      site,
      state,
      link: { url: r.url, title: r.title, inlinePub },
      category: r.category,
      sourcePageUrl: r.source_page_url,
      nowMs,
      nowIso,
      config,
      probeBudget,
      counters
    });
  }
}

async function runOrganisationScan(env, site, triggerPayload) {
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const config = {
    shadowMode: String(env.SHADOW_MODE ?? "true").toLowerCase() === "true",
    dryRunNotify: String(env.DRY_RUN_NOTIFY ?? "true").toLowerCase() === "true",
    maxPagesPerRun: clampInt(env.MAX_PAGES_PER_RUN, 4, 1, 15),
    maxDiscoveredPerCycle: clampInt(env.MAX_DISCOVERED_PAGES_PER_CYCLE, 6, 0, 20),
    maxMetadataProbesPerRun: clampInt(env.MAX_METADATA_PROBES_PER_RUN, 8, 0, 25),
    maxPaginationDepthNormal: clampInt(env.MAX_PAGINATION_DEPTH_NORMAL, 2, 0, 10),
    maxPaginationDepthRecovery: clampInt(env.MAX_PAGINATION_DEPTH_RECOVERY, 15, 1, 40)
  };

  let state = await ensureOrgState(env, site, nowIso);
  if (!state.active_cycle_id) {
    state = await seedNewCycle(env, site, state, nowMs, nowIso, config);
  } else {
    await env.DB.prepare(
      `UPDATE org_scan_state SET last_attempt_at=?, updated_at=? WHERE site_id=?`
    ).bind(nowIso, nowIso, site.id).run();
  }

  const counters = {
    pagesDone: 0,
    pagesFailed: 0,
    eligible: 0,
    queuedForPush: 0,
    silent: 0,
    pendingProbes: 0,
    paginationOverflow: false,
    postbackPaginationSeen: false
  };
  const probeBudget = { remaining: config.maxMetadataProbesPerRun };
  const pageErrors = [];

  const duePagesRes = await env.DB.prepare(
    `SELECT * FROM scan_cycle_pages
     WHERE cycle_id=? AND site_id=?
       AND (status='pending' OR (status='failed' AND (next_attempt_at IS NULL OR next_attempt_at <= ?)))
     ORDER BY
       CASE page_role WHEN 'landing' THEN 0 WHEN 'extra' THEN 1 WHEN 'pagination' THEN 2 ELSE 3 END,
       depth ASC,
       attempts ASC
     LIMIT ?`
  ).bind(state.active_cycle_id, site.id, nowIso, config.maxPagesPerRun).all();

  const duePages = duePagesRes.results || [];
  for (const cyclePage of duePages) {
    try {
      await scanCyclePage({ env, site, state, cyclePage, nowMs, nowIso, config, probeBudget, counters });
    } catch (err) {
      if (err?.nonHtmlContentType && cyclePage.page_role === "discovered") {
        const skipNote = `skipped_non_html: ${err.nonHtmlContentType}`.slice(0, 200);
        await env.DB.prepare(
          `UPDATE scan_cycle_pages
           SET status='done', http_status=?, last_error=?, scanned_at=?, next_attempt_at=NULL
           WHERE cycle_id=? AND page_url=?`
        ).bind(err.httpStatus || null, skipNote, nowIso, state.active_cycle_id, cyclePage.page_url).run();
        counters.pagesDone++;
        continue;
      }
      counters.pagesFailed++;
      const msg = String(err?.message || err).slice(0, 400);
      const httpStatus = Number.isInteger(err?.httpStatus) ? err.httpStatus : null;
      const attempts = (cyclePage.attempts || 0) + 1;
      const backoffMin = attempts >= 3 ? 15 : 4;
      const nextRetryIso = new Date(Date.now() + backoffMin * 60 * 1000).toISOString();
      pageErrors.push(`${cyclePage.page_role}: ${msg}`);

      await env.DB.prepare(
        `UPDATE scan_cycle_pages
         SET status='failed', attempts=?, http_status=?, last_error=?, next_attempt_at=?
         WHERE cycle_id=? AND page_url=?`
      ).bind(attempts, httpStatus, msg, nextRetryIso, state.active_cycle_id, cyclePage.page_url).run();

      if (!config.shadowMode && cyclePage.page_role === "discovered") {
        try {
          await env.DB.prepare(
            `UPDATE monitor_pages SET last_attempt=?, last_error=? WHERE site_id=? AND page_url=?`
          ).bind(nowIso, msg, site.id, cyclePage.page_url).run();
        } catch (_) {}
      }
    }
  }

  // Retry previously deferred metadata probes (bounded)
  await retryPendingMetadataProbes(env, site, state, nowMs, nowIso, config, probeBudget, counters);

  // Evaluate overall cycle completion strictly from D1 queue state
  const agg = await env.DB.prepare(
    `SELECT
       COUNT(*) AS total,
       SUM(CASE WHEN status='done' THEN 1 ELSE 0 END) AS done_cnt,
       SUM(CASE WHEN status='pending' THEN 1 ELSE 0 END) AS pending_cnt,
       SUM(CASE WHEN status='failed' THEN 1 ELSE 0 END) AS failed_cnt
     FROM scan_cycle_pages
     WHERE cycle_id=? AND site_id=?`
  ).bind(state.active_cycle_id, site.id).first();

  const total = Number(agg?.total || 0);
  const doneCnt = Number(agg?.done_cnt || 0);
  const pendingCnt = Number(agg?.pending_cnt || 0);
  const failedCnt = Number(agg?.failed_cnt || 0);

  const probeAgg = await env.DB.prepare(
    `SELECT COUNT(*) AS cnt FROM notice_audit
     WHERE site_id=? AND probe_status='pending_retry' AND probe_attempts < 3`
  ).bind(site.id).first();
  const pendingRetryProbes = Number(probeAgg?.cnt || 0);

  const canAdvanceCheckpoint =
    total > 0 &&
    pendingCnt === 0 &&
    failedCnt === 0 &&
    pendingRetryProbes === 0 &&
    !counters.paginationOverflow;

  let finalStatus;
  let detail;

  if (canAdvanceCheckpoint) {
    // High-watermark = cycle_started_at (NOT completion time!) so notices posted mid-cycle are never skipped.
    const newCheckpoint = state.cycle_started_at || nowIso;
    const completedRecoveryAt = state.cycle_mode === "recovery" ? nowIso : state.last_recovery_completed_at;
    await env.DB.prepare(
      `UPDATE org_scan_state
       SET last_successful_scan_at=?,
           last_error=NULL,
           recovery_required=0,
           last_recovery_completed_at=?,
           active_cycle_id=NULL,
           cycle_started_at=NULL,
           cycle_window_start=NULL,
           cycle_window_end=NULL,
           cycle_mode=NULL,
           cycle_pages_total=?,
           cycle_pages_done=?,
           cycle_pages_failed=0,
           consecutive_failures=0,
           updated_at=?
       WHERE site_id=?`
    ).bind(newCheckpoint, completedRecoveryAt, total, doneCnt, nowIso, site.id).run();

    finalStatus = "ok";
    detail =
      `[${config.shadowMode ? "SHADOW " : ""}${state.cycle_mode}] Complete ${doneCnt}/${total} page(s); ` +
      `checkpoint -> ${newCheckpoint}; ${counters.eligible} eligible, ${counters.silent} silent` +
      (counters.postbackPaginationSeen ? " (ASP.NET postback pagination detected; archive pages may require manual check)" : "");
  } else {
    const hasErrors = failedCnt > 0 || counters.paginationOverflow;
    let errSummary = pageErrors.length
      ? pageErrors.slice(0, 3).join("; ")
      : counters.paginationOverflow
        ? `Recovery hit pagination depth cap (${config.maxPaginationDepthRecovery})`
        : null;

    if (!errSummary && hasErrors) {
      const failedRows = await env.DB.prepare(
        `SELECT page_role, last_error FROM scan_cycle_pages
         WHERE cycle_id=? AND site_id=? AND status='failed' AND last_error IS NOT NULL
         LIMIT 2`
      ).bind(state.active_cycle_id, site.id).all();
      const details = (failedRows.results || []).map(r => `${r.page_role}: ${r.last_error}`).join("; ");
      errSummary = details || `${failedCnt} page(s) awaiting retry`;
    }

    await env.DB.prepare(
      `UPDATE org_scan_state
       SET last_error=?,
           recovery_required=CASE WHEN ? = 1 THEN 1 ELSE recovery_required END,
           cycle_pages_total=?,
           cycle_pages_done=?,
           cycle_pages_failed=?,
           consecutive_failures=CASE WHEN ? = 1 THEN consecutive_failures + 1 ELSE consecutive_failures END,
           updated_at=?
       WHERE site_id=?`
    ).bind(
      errSummary,
      hasErrors ? 1 : 0,
      total,
      doneCnt,
      failedCnt,
      counters.pagesFailed > 0 || counters.paginationOverflow ? 1 : 0,
      nowIso,
      site.id
    ).run();

    finalStatus = hasErrors ? "error" : "partial";
    detail =
      `[${config.shadowMode ? "SHADOW " : ""}${state.cycle_mode}] Incomplete ${doneCnt}/${total} page(s) ` +
      `(${pendingCnt} pending, ${failedCnt} failed, ${pendingRetryProbes} probe retries); ` +
      `checkpoint held at ${state.last_successful_scan_at || "none"}` +
      (errSummary ? ` — ${errSummary}` : "");
  }

  if (!config.shadowMode) {
    await env.DB.prepare(
      `INSERT OR REPLACE INTO scan_status (site_id, checked_at, status, detail) VALUES (?, ?, ?, ?)`
    ).bind(site.id, nowIso, finalStatus, detail.slice(0, 500)).run();
  }

  // Trigger dispatcher opportunistically when new live notifications were queued
  let dispatchTriggered = false;
  if (!config.shadowMode && !config.dryRunNotify && counters.queuedForPush > 0 && env.NOTIFY) {
    try {
      const resp = await env.NOTIFY.fetch("https://notify.internal/dispatch", { method: "POST" });
      dispatchTriggered = resp.ok;
    } catch (e) {
      console.error("Dispatcher nudge failed (outbox preserved for scheduler retry)", site.id, String(e));
    }
  }

  return {
    ok: finalStatus === "ok",
    status: finalStatus,
    site: site.id,
    shadowMode: config.shadowMode,
    dryRunNotify: config.dryRunNotify,
    mode: state.cycle_mode,
    checkpointAdvanced: canAdvanceCheckpoint,
    checkpoint: canAdvanceCheckpoint ? (state.cycle_started_at || nowIso) : state.last_successful_scan_at,
    pages: { total, done: doneCnt, pending: pendingCnt, failed: failedCnt },
    notices: counters,
    dispatchTriggered,
    trigger: triggerPayload?.trigger || "direct",
    detail
  };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method !== "POST" || url.pathname !== "/_scan") {
      return new Response("Not found", { status: 404 });
    }
    const siteId = String(env.SITE_ID || "").toUpperCase();
    if (siteId === "SSC" || siteId === "TNPSC") {
      return json({ ok: false, error: `${siteId} is excluded from monitoring` }, 400);
    }
    const site = SITES.find(item => item.id === siteId);
    if (!site) {
      return json({ ok: false, error: `Unknown SITE_ID: ${siteId}` }, 400);
    }
    try {
      const payload = await request.json().catch(() => ({}));
      const result = await runOrganisationScan(env, site, payload);
      return json(result, 200);
    } catch (error) {
      const errMsg = String(error?.message || error).slice(0, 400);
      console.error("Scanner invocation failed", site.id, errMsg);
      const nowIso = new Date().toISOString();
      try {
        await env.DB.prepare(
          `UPDATE org_scan_state SET last_error=?, recovery_required=1, consecutive_failures=consecutive_failures+1, updated_at=? WHERE site_id=?`
        ).bind(errMsg, nowIso, site.id).run();
        if (String(env.SHADOW_MODE ?? "true").toLowerCase() !== "true") {
          await env.DB.prepare(
            `INSERT OR REPLACE INTO scan_status (site_id, checked_at, status, detail) VALUES (?, ?, 'error', ?)`
          ).bind(site.id, nowIso, errMsg).run();
        }
      } catch (_) {}
      return json({ ok: false, status: "error", site: site.id, error: errMsg }, 500);
    }
  }
};
