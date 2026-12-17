/**
 * Collects real, measurable facts about a website so audit findings are based on
 * observations instead of model output. The URL is user-supplied and fetched from
 * the server, so every request (including each redirect hop) is restricted to
 * public addresses on the standard web ports.
 */
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import zlib from 'node:zlib';

export type CheckStatus = 'Pass' | 'Fail' | 'Warning' | 'Not verified';
export type Check = { point: string; status: CheckStatus; observation: string };
export type SocialProfile = {
  platform: string;
  presence: 'Medium' | 'None';
  sentiment: string;
  observation: string;
};
export type SiteEvidence = {
  checks: Check[];
  social: SocialProfile[];
  /** Mobile Lighthouse performance score, if PageSpeed Insights answered. */
  pageSpeed: number | null;
  coreWebVitals: string | null;
  /** Untrusted text from the site, for model context only. */
  page: { url: string; title: string; description: string } | null;
};

const FETCH_TIMEOUT_MS = 8_000;
// An uncached Lighthouse run often takes 30s or more.
const PAGESPEED_TIMEOUT_MS = 60_000;
const MAX_BYTES = 1_500_000;
const MAX_REDIRECTS = 4;
const USER_AGENT = 'Mozilla/5.0 (compatible; AISEO-Audit/1.0)';

const blocked = new net.BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 3],
] as const) blocked.addSubnet(address, prefix, 'ipv4');

const globalV6 = new net.BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
const blockedV6 = new net.BlockList();
blockedV6.addSubnet('2001::', 23, 'ipv6');
blockedV6.addSubnet('2001:db8::', 32, 'ipv6');
blockedV6.addSubnet('2002::', 16, 'ipv6');

export function isPublicAddress(address: string): boolean {
  const family = net.isIP(address);
  if (family === 4) return !blocked.check(address, 'ipv4');
  if (family === 6) return globalV6.check(address, 'ipv6') && !blockedV6.check(address, 'ipv6');
  return false;
}

const publicLookup: net.LookupFunction = (hostname, options, callback) => {
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err, '', 4);
    if (!addresses.length || !addresses.every((a) => isPublicAddress(a.address))) {
      return callback(new Error(`Refusing to connect to non-public host: ${hostname}`), '', 4);
    }
    if (options.all) return callback(null, addresses);
    callback(null, addresses[0].address, addresses[0].family);
  });
};

type Fetched = { status: number; url: string; headers: http.IncomingHttpHeaders; body: string };

function requestOnce(url: URL, signal: AbortSignal): Promise<Fetched> {
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.port || url.username || url.password) {
    return Promise.reject(new Error(`Refusing to fetch ${url.href}`));
  }
  // IP literals never go through `lookup`, so they are checked here.
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host) && !isPublicAddress(host)) {
    return Promise.reject(new Error(`Refusing to connect to non-public host: ${host}`));
  }

  return new Promise((resolve, reject) => {
    const client = url.protocol === 'https:' ? https : http;
    const req = client.get(
      url,
      { lookup: publicLookup, signal, agent: false, headers: { 'User-Agent': USER_AGENT, 'Accept-Encoding': 'gzip' } },
      (res) => {
        const stream = res.headers['content-encoding'] === 'gzip' ? res.pipe(zlib.createGunzip()) : res;
        const chunks: Buffer[] = [];
        let size = 0;
        const done = () => {
          resolve({ status: res.statusCode ?? 0, url: url.href, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') });
          req.destroy();
        };
        stream.on('data', (chunk: Buffer) => {
          chunks.push(chunk.subarray(0, MAX_BYTES - size));
          size += chunk.length;
          if (size >= MAX_BYTES) done();
        });
        stream.on('end', done);
        stream.on('error', reject);
        res.on('error', reject);
      }
    );
    req.on('error', reject);
  });
}

async function safeFetch(start: string): Promise<Fetched | null> {
  const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  try {
    let url = new URL(start);
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const res = await requestOnce(url, signal);
      const location = res.headers.location;
      if (res.status < 300 || res.status >= 400 || !location) return res;
      url = new URL(location, url);
    }
  } catch {
    // Unreachable, blocked or timed out: callers report the check as not verified.
  }
  return null;
}

export function normalizeSiteUrl(input: string): URL | null {
  const raw = input.trim();
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
    return url.hostname.includes('.') ? url : null;
  } catch {
    return null;
  }
}

function tagAttributes(html: string, tag: string): Record<string, string>[] {
  return Array.from(html.matchAll(new RegExp(`<${tag}\\b([^<>]*)>`, 'gi')), (match) => {
    const attrs: Record<string, string> = {};
    for (const a of match[1].matchAll(/([^\s"'=/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"']+)))?/g)) {
      attrs[a[1].toLowerCase()] = a[2] ?? a[3] ?? a[4] ?? '';
    }
    return attrs;
  });
}

function jsonLdTypes(html: string): string[] {
  const types = new Set<string>();
  const visit = (node: unknown) => {
    if (Array.isArray(node)) return node.forEach(visit);
    if (!node || typeof node !== 'object') return;
    for (const [key, value] of Object.entries(node)) {
      if (key === '@type') [value].flat().forEach((t) => typeof t === 'string' && types.add(t));
      else visit(value);
    }
  };
  for (const match of html.matchAll(/<script\b[^<>]*application\/ld\+json[^<>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      visit(JSON.parse(match[1]));
    } catch {
      // Invalid JSON-LD contributes no types.
    }
  }
  return Array.from(types);
}

const SOCIAL_PLATFORMS: [string, string[]][] = [
  ['LinkedIn', ['linkedin.com']],
  ['X (Twitter)', ['x.com', 'twitter.com']],
  ['GitHub', ['github.com']],
  ['Instagram', ['instagram.com']],
  ['Facebook', ['facebook.com']],
  ['YouTube', ['youtube.com', 'youtu.be']],
];

/** Which social profiles the homepage links to, from anchors and JSON-LD `sameAs`. */
export function socialProfiles(html: string | null): SocialProfile[] {
  const urls: URL[] = [];
  for (const match of (html ?? '').replace(/\\\//g, '/').matchAll(/https?:\/\/[^\s"'<>\\)]+/gi)) {
    try {
      urls.push(new URL(match[0]));
    } catch {
      // Not a usable URL.
    }
  }
  return SOCIAL_PLATFORMS.map(([platform, domains]) => {
    if (html === null) {
      return { platform, presence: 'None', sentiment: 'Not verified', observation: 'The homepage could not be read, so profile links were not checked.' };
    }
    const link = urls.find((u) => {
      const host = u.hostname.toLowerCase();
      return u.pathname.length > 1 && !/^\/(share|sharer|intent)/i.test(u.pathname) &&
        domains.some((d) => host === d || host.endsWith(`.${d}`));
    });
    return link
      ? { platform, presence: 'Medium', sentiment: 'Not verified', observation: `Linked from the homepage: ${(link.origin + link.pathname).slice(0, 200)}. Activity and engagement are not measured.` }
      : { platform, presence: 'None', sentiment: 'Not verified', observation: `No ${platform} profile link found on the homepage.` };
  });
}

const AI_CRAWLERS = ['GPTBot', 'OAI-SearchBot', 'ClaudeBot', 'PerplexityBot', 'Google-Extended'];

/** Crawlers from AI_CRAWLERS whose applicable robots.txt group disallows the whole site. */
export function blockedAiCrawlers(robots: string): string[] {
  const groups: { agents: string[]; rules: [string, string][] }[] = [];
  let current: (typeof groups)[number] | null = null;
  for (const line of robots.split(/\r?\n/)) {
    const match = line.replace(/#.*/, '').match(/^\s*(user-agent|allow|disallow)\s*:\s*(.*?)\s*$/i);
    if (!match) continue;
    const key = match[1].toLowerCase();
    if (key === 'user-agent') {
      if (!current || current.rules.length) groups.push((current = { agents: [], rules: [] }));
      current.agents.push(match[2].toLowerCase());
    } else {
      current?.rules.push([key, match[2]]);
    }
  }
  return AI_CRAWLERS.filter((bot) => {
    let applicable = groups.filter((g) => g.agents.includes(bot.toLowerCase()));
    if (!applicable.length) applicable = groups.filter((g) => g.agents.includes('*'));
    const rules = applicable.flatMap((g) => g.rules);
    return rules.some(([k, v]) => k === 'disallow' && v === '/') && !rules.some(([k, v]) => k === 'allow' && v === '/');
  });
}

async function pageSpeedInsights(url: string): Promise<{ score: number; vitals: string } | null> {
  const endpoint = new URL('https://www.googleapis.com/pagespeedonline/v5/runPagespeed');
  endpoint.searchParams.set('url', url);
  endpoint.searchParams.set('strategy', 'mobile');
  endpoint.searchParams.set('category', 'performance');
  if (process.env.PAGESPEED_API_KEY) endpoint.searchParams.set('key', process.env.PAGESPEED_API_KEY);
  try {
    const res = await fetch(endpoint, { signal: AbortSignal.timeout(PAGESPEED_TIMEOUT_MS) });
    if (!res.ok) return null;
    const data = await res.json();
    const score = data?.lighthouseResult?.categories?.performance?.score;
    if (typeof score !== 'number') return null;
    const audit = (id: string) => data.lighthouseResult.audits?.[id]?.displayValue ?? 'n/a';
    return {
      score: Math.round(score * 100),
      vitals: `LCP ${audit('largest-contentful-paint')}, CLS ${audit('cumulative-layout-shift')}, TBT ${audit('total-blocking-time')} (mobile lab test)`,
    };
  } catch {
    return null;
  }
}

const check = (point: string, status: CheckStatus, observation: string): Check => ({ point, status, observation });
const unknown = (point: string, why: string) => check(point, 'Not verified', why);

const PAGE_POINTS = [
  'Homepage Reachable', 'HTTPS', 'Title Tag', 'Meta Description', 'Canonical URL', 'Indexability', 'H1 Heading',
  'Mobile Viewport', 'Language Attribute', 'Open Graph Tags', 'Structured Data (JSON-LD)',
  'Entity Schema', 'FAQ Schema', 'Image Alt Text', 'Server-Rendered Content',
];

function pageChecks(res: Fetched): { checks: Check[]; title: string; description: string } {
  const html = res.body.replace(/<!--[\s\S]*?-->/g, '');
  const metas = tagAttributes(html, 'meta');
  const meta = (name: string) =>
    metas.find((m) => (m.name ?? m.property ?? '').toLowerCase() === name)?.content?.trim() ?? '';
  const title = html.match(/<title\b[^<>]*>([^<]*)<\/title>/i)?.[1]?.trim() ?? '';
  const description = meta('description');
  const canonical = tagAttributes(html, 'link').find((l) => l.rel?.toLowerCase() === 'canonical')?.href;
  const noindex = /noindex/i.test(`${meta('robots')} ${res.headers['x-robots-tag'] ?? ''}`);
  const h1Count = tagAttributes(html, 'h1').length;
  const lang = tagAttributes(html, 'html')[0]?.lang;
  const og = ['og:title', 'og:description', 'og:image'].filter((p) => !meta(p));
  const types = jsonLdTypes(html);
  const entity = types.filter((t) => /Organization|LocalBusiness|Person|Corporation|Store/i.test(t));
  const images = tagAttributes(html, 'img');
  const missingAlt = images.filter((i) => !('alt' in i)).length;
  const words = html
    .replace(/<(script|style|noscript)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^<>]*>/g, ' ')
    .split(/\s+/)
    .filter(Boolean).length;
  const https_ = res.url.startsWith('https:');

  return {
    title,
    description,
    checks: [
      check('Homepage Reachable', 'Pass', `Homepage returned HTTP ${res.status}.`),
      check('HTTPS', https_ ? 'Pass' : 'Fail', https_ ? 'Homepage is served over HTTPS.' : 'Homepage is served over plain HTTP.'),
      check('Title Tag', title ? 'Pass' : 'Fail', title ? `Found (${title.length} characters).` : 'No <title> found in the homepage HTML.'),
      check('Meta Description', description ? 'Pass' : 'Fail', description ? `Found (${description.length} characters).` : 'No meta description found.'),
      check('Canonical URL', canonical ? 'Pass' : 'Warning', canonical ? `Canonical is ${canonical.slice(0, 200)}` : 'No canonical link found.'),
      check('Indexability', noindex ? 'Fail' : 'Pass', noindex ? 'Homepage sends a noindex directive.' : 'No noindex directive on the homepage.'),
      check('H1 Heading', h1Count === 1 ? 'Pass' : 'Warning', `${h1Count} H1 element(s) in the homepage HTML.`),
      check('Mobile Viewport', meta('viewport') ? 'Pass' : 'Fail', meta('viewport') ? 'Viewport meta tag is present.' : 'No viewport meta tag found.'),
      check('Language Attribute', lang ? 'Pass' : 'Warning', lang ? `Page language is declared as "${lang.slice(0, 20)}".` : 'No lang attribute on <html>.'),
      check('Open Graph Tags', og.length ? 'Warning' : 'Pass', og.length ? `Missing: ${og.join(', ')}.` : 'og:title, og:description and og:image are present.'),
      check('Structured Data (JSON-LD)', types.length ? 'Pass' : 'Fail', types.length ? `Types found: ${types.slice(0, 12).join(', ')}.` : 'No valid JSON-LD found in the homepage HTML.'),
      check('Entity Schema', entity.length ? 'Pass' : 'Warning', entity.length ? `Found: ${entity.join(', ')}.` : 'No Organization, LocalBusiness or Person schema on the homepage.'),
      check('FAQ Schema', types.includes('FAQPage') ? 'Pass' : 'Warning', types.includes('FAQPage') ? 'FAQPage schema is present.' : 'No FAQPage schema on the homepage.'),
      images.length
        ? check('Image Alt Text', missingAlt ? 'Warning' : 'Pass', `${images.length - missingAlt} of ${images.length} images in the homepage HTML have an alt attribute.`)
        : unknown('Image Alt Text', 'No <img> elements in the server-rendered homepage HTML.'),
      check('Server-Rendered Content', words >= 150 ? 'Pass' : 'Warning', `About ${words} words are readable without running JavaScript.`),
    ],
  };
}

function siteFileChecks(robots: Fetched | null, sitemap: Fetched | null, llms: Fetched | null): Check[] {
  const isText = (r: Fetched) => r.status === 200 && !/^\s*</.test(r.body);
  const checks: Check[] = [];

  if (!robots || (robots.status !== 404 && !isText(robots))) {
    checks.push(unknown('robots.txt', 'Could not read /robots.txt.'), unknown('AI Crawler Access', 'Could not read /robots.txt.'));
  } else if (robots.status === 404) {
    checks.push(check('robots.txt', 'Warning', 'No /robots.txt file (404).'), check('AI Crawler Access', 'Pass', 'No robots.txt, so AI crawlers are not blocked by it.'));
  } else {
    const bots = blockedAiCrawlers(robots.body);
    checks.push(
      check('robots.txt', 'Pass', '/robots.txt is present.'),
      bots.length
        ? check('AI Crawler Access', 'Fail', `robots.txt blocks: ${bots.join(', ')}.`)
        : check('AI Crawler Access', 'Pass', `robots.txt does not block ${AI_CRAWLERS.join(', ')} from the site root.`)
    );
  }

  if (sitemap?.status === 200 && /<(urlset|sitemapindex)\b/i.test(sitemap.body)) checks.push(check('XML Sitemap', 'Pass', `Valid sitemap found at ${sitemap.url.slice(0, 200)}`));
  else if (sitemap?.status === 404) checks.push(check('XML Sitemap', 'Warning', 'No sitemap at /sitemap.xml or the location listed in robots.txt.'));
  else checks.push(unknown('XML Sitemap', 'Could not read a sitemap.'));

  if (llms && isText(llms)) checks.push(check('llms.txt', 'Pass', '/llms.txt is present.'));
  else if (llms && (llms.status === 404 || llms.status === 200)) checks.push(check('llms.txt', 'Warning', 'No /llms.txt file.'));
  else checks.push(unknown('llms.txt', 'Could not check /llms.txt.'));

  return checks;
}

export async function collectSiteEvidence(websiteUrl: string): Promise<SiteEvidence> {
  const site = normalizeSiteUrl(websiteUrl);
  const home = site ? await safeFetch(site.href) : null;
  const usable = home && home.status >= 200 && home.status < 300 ? home : null;
  const origin = usable ? new URL(usable.url).origin : site?.origin;

  const [robots, llms, speed] = await Promise.all([
    origin ? safeFetch(`${origin}/robots.txt`) : null,
    origin ? safeFetch(`${origin}/llms.txt`) : null,
    usable ? pageSpeedInsights(usable.url) : null,
  ]);
  const declared = robots?.status === 200 ? robots.body.match(/^\s*sitemap\s*:\s*(https?:\/\/\S+)/im)?.[1] : undefined;
  const sitemap = origin ? await safeFetch(declared ?? `${origin}/sitemap.xml`) : null;

  const why = !site
    ? 'The submitted website address is not a valid URL.'
    : home ? `The homepage returned HTTP ${home.status} to our checker.` : 'The homepage could not be reached by our checker.';
  const page = usable ? pageChecks(usable) : null;

  return {
    social: socialProfiles(usable ? usable.body : null),
    checks: [
      ...(page?.checks ?? PAGE_POINTS.map((point) => unknown(point, why))),
      ...siteFileChecks(robots, sitemap, llms),
      speed
        ? check('Mobile Page Speed', speed.score >= 90 ? 'Pass' : speed.score >= 50 ? 'Warning' : 'Fail', `PageSpeed Insights mobile performance score: ${speed.score}/100.`)
        : unknown('Mobile Page Speed', 'PageSpeed Insights did not return a result for this audit.'),
      speed
        ? check('Core Web Vitals', speed.score >= 90 ? 'Pass' : 'Warning', speed.vitals)
        : unknown('Core Web Vitals', 'PageSpeed Insights did not return a result for this audit.'),
      unknown('Backlinks & Referring Domains', 'Requires a backlink data provider; not measured by this audit.'),
    ],
    pageSpeed: speed?.score ?? null,
    coreWebVitals: speed?.vitals ?? null,
    page: usable && page ? { url: usable.url, title: page.title.slice(0, 300), description: page.description.slice(0, 500) } : null,
  };
}
