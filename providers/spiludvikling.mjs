// @ts-check
/** @typedef {import('./_types.js').Provider} Provider */

import { attachDetail, decodeEntities, splitLocationMode, stripHtml, toIsoDate } from './_util.mjs';
import { classifyLiveness } from '../liveness-core.mjs';

// Spiludvikling.dk provider — the Danish game-dev community's phpBB forum. An
// AGGREGATOR: its "Jobs" board carries ads from many small Danish / Malmö studios,
// some of which advertise nowhere else. One request: the board's Atom feed, which
// holds the 50 newest posts (roughly a year).
//
//   - name: Spiludvikling.dk
//     provider: spiludvikling
//     max_age_days: 90     # optional; 0 = no age limit
//
// Posts are hand-written, in two shapes:
//   1. TOPICS, one ad each: "The Outer Zone is hiring a Unity Programmer!"
//   2. The running JOB THREAD, whose replies are "Company - Role" + link, sometimes
//      several per post, sometimes a list of roles above one careers-page link,
//      sometimes an ad pasted from Discord.
// Other replies are conversation and yield nothing, except that a topic author's
// "position is now filled" closes the ad.
//
// Dropped: closed ads, people looking for work, posts past max_age_days (forum
// posts never expire), and ads whose external link is proven dead (fetchDetail).
// Unpaid ads are kept but `filtered`, so the board can still reveal them. A title
// that doesn't parse is kept raw with an empty company.

const FEED_URL = 'https://www.spiludvikling.dk/app.php/feed/forum/8';
const HOST = 'spiludvikling.dk';
const DEFAULT_MAX_AGE_DAYS = 90;
const DAY_MS = 86_400_000;

// A line longer than this is prose, so the post is a pasted ad, not a list. So is a
// post of this many characters with no link (an ad answered by email or Discord).
const PROSE_LENGTH = 160;
const LINKLESS_AD_LENGTH = 400;

const JOB_THREAD_RE = /\bjob\s*thread\b/i;
const CLOSED_TITLE_RE = /[[(]\s*(?:closed|filled|lukket|besat)\s*[\])]|^\s*(?:closed|filled|lukket|besat)\b/i;
const CLOSED_REPLY_RE = /\b(?:position|role|job)\b[^.!?\n]{0,30}\b(?:filled|closed|no longer (?:open|available))\b|\bstillingen er (?:nu )?(?:besat|lukket)\b/i;
const UNPAID_RE = /\bunpaid\b|\brev(?:enue)?[\s-]?share\b|\bulønnet\b/i;
// The poster wants a job, rather than offering one.
const SEEKER_RE = /\b(?:looking|searching) for (?:an? )?(?:new )?(?:work|jobs?|internship|employment)\b(?!\s+(?:applicants?|candidates?|students?))|\bseeking (?:work|employment|a job)\b|\bopen to work\b|\bfor hire\b|\bsøger (?:job|arbejde|praktikplads)\b/i;

const ROLE_RE = /\b(?:programmer|developer|engineer|artist|animator|designer|director|producer|manager|writer|lead|analyst|coordinator|tester|composer|specialist|generalist|intern|internship|underviser|teacher|udvikler|programmør|grafiker|head of)\b/i;

// "{Company} is hiring a {Role}" / "{Company} are looking for their next {Role}"
const HIRING_RE = /^(.+?)\s+(?:(?:is|are)\s+(?:currently\s+|now\s+)?(?:hiring(?:\s+for)?|looking for|seeking|searching for)|søger)\s+(?:(?:an?|their|our|the|en|et)\s+)?(?:(?:next|new|ny)\s+)?(.+)$/i;
const WE_ARE_HIRING_RE = /^we(?:'|’| a)re (?:hiring|looking for)\s*[-–—:]*\s*(?:an?\s+)?/i;

/** @type {Array<[RegExp, string]>} */
const PLACES = [
  [/\b(?:copenhagen|københavn|kbh)\b/iu, 'Copenhagen, Denmark'],
  [/(?<!\p{L})(?:aarhus|århus)\b/iu, 'Aarhus, Denmark'],
  [/\baalborg\b/i, 'Aalborg, Denmark'],
  [/\bodense\b/i, 'Odense, Denmark'],
  [/\bviborg\b/i, 'Viborg, Denmark'],
  [/\bbillund\b/i, 'Billund, Denmark'],
  [/\bmalm(?:ö|ø|o)(?!\p{L})/iu, 'Malmö, Sweden'],
  [/\b(?:gothenburg|göteborg)\b/i, 'Gothenburg, Sweden'],
  [/\bstockholm\b/i, 'Stockholm, Sweden'],
];

const placesIn = (text) => PLACES.filter(([re]) => re.test(text)).map(([, name]) => name).join(' / ');

// True when `text` is nothing but a place ("SE Malmö", "Malmö / Hybrid").
function isPlaceOnly(text) {
  if (!placesIn(text)) return false;
  let rest = splitLocationMode(text).location;
  for (const [re] of PLACES) rest = rest.replace(re, ' ');
  return !/\p{L}/u.test(rest.replace(/\b(?:SE|DK|Sweden|Denmark|Danmark|Sverige)\b/gi, ' '));
}

const tidy = (s) => s
  .replace(/\p{Extended_Pictographic}|\uFE0F/gu, ' ')
  .replace(/\s+/g, ' ')
  .trim();

/**
 * Split a "Company - Role" style label into its parts.
 * @param {string} raw
 * @returns {{ title: string, company: string, location: string, workMode: string }}
 */
export function parseLabel(raw) {
  const parts = tidy(raw).split(/\s+[-–—|]\s+/).filter(Boolean);
  let location = '';
  let workMode = '';
  while (parts.length > 1 && isPlaceOnly(parts[0])) {
    const place = /** @type {string} */ (parts.shift());
    location = placesIn(place);
    workMode = splitLocationMode(place).workMode;
  }

  let company = '';
  let title = parts.join(' - ');
  if (parts.length > 1) {
    const rest = parts.slice(1).join(' - ');
    const reversed = ROLE_RE.test(parts[0]) && !ROLE_RE.test(rest);
    [company, title] = reversed ? [rest, parts[0]] : [parts[0], rest];
  } else {
    const at = title.match(/^(.+?) (?:at|hos) (.+)$/i);
    if (at && ROLE_RE.test(at[1])) [, title, company] = at;
  }

  // "Apog Labs (Malmö)"
  const paren = company.match(/^(.+?)\s*\(([^)]+)\)$/);
  if (paren && isPlaceOnly(paren[2])) {
    company = paren[1];
    location = location || placesIn(paren[2]);
  }
  return { title, company, location, workMode };
}

/**
 * Parse an ad headline. Falls back to the whole headline with an empty company.
 * @param {string} raw
 */
export function parseHeadline(raw) {
  const text = tidy(raw)
    .replace(/[[(]\s*(?:paid|unpaid|lønnet|ulønnet)\s*[\])]/gi, ' ')
    .replace(/\s+/g, ' ')
    .replace(/[\s!.]+$/, '')
    .trim();
  const we = text.replace(WE_ARE_HIRING_RE, '');
  if (we && we !== text) return { title: we, company: '' };
  const m = text.match(HIRING_RE);
  if (m) return { title: m[2].trim(), company: m[1].trim() };
  return { title: text, company: '' };
}

function pickTag(block, tag) {
  const m = block.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`));
  return m ? m[1].replace(/<!\[CDATA\[|\]\]>/g, '').trim() : '';
}

// A link the ad points at: http(s), on a public hostname, off the forum itself.
function externalUrl(href) {
  let u;
  try { u = new URL(decodeEntities(href)); } catch { return ''; }
  if (!/^https?:$/.test(u.protocol)) return '';
  const host = u.hostname.replace(/^www\./, '').toLowerCase();
  if (host === HOST || host.endsWith(`.${HOST}`)) return '';
  // Posts are user-written and fetchDetail requests these: no IPs or local names.
  if (!/\.[a-z][a-z0-9-]+$/.test(host) || /\.(?:local|localhost|internal|lan)$/.test(host)) return '';
  return u.toString();
}

// A bare careers page is shared by every role on it. As an applyUrl it would make
// snapshot dedup treat different jobs as one, so only a posting's own page counts.
function isCareersRoot(url) {
  const u = new URL(url);
  const path = u.pathname.replace(/\/+$/, '');
  return /^#jobs?$/i.test(u.hash) || /^(?:\/(?:[a-z]{2}|jobs?|careers?|work-with-us|join-us|vacancies))*$/i.test(path);
}

// Post HTML → lines of { text, link }. The link's own (shortened) text is dropped
// when it is just the URL again.
function toLines(html) {
  return html
    .replace(/<p>Statistics:[\s\S]*$/, '')
    .split(/<br\s*\/?>|<\/?(?:p|div|li|ul|ol|blockquote|h\d)\b[^>]*>/i)
    .map((chunk) => {
      let link = '';
      const rest = chunk.replace(/<a\b[^>]*?href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (_, href, label) => {
        link = link || externalUrl(href);
        return /^\s*(?:https?:|www\.)/i.test(label) ? ' ' : label;
      });
      return { text: tidy(stripHtml(rest)), link };
    })
    .filter((l) => l.text || l.link);
}

function parseAd(headline, lines) {
  const parsed = parseHeadline(headline);
  const text = lines.map((l) => l.text).join('\n');
  // "Copenhagen (on-site) · Full-time": a mode only counts on a short line that
  // names a place, since prose says "remote" for many other reasons.
  const placeLine = lines.find((l) => l.text.length <= 80 && placesIn(l.text) && splitLocationMode(l.text).workMode);
  const signature = text.match(/^The (.{2,40}) Team$/m);
  return {
    title: parsed.title,
    company: parsed.company || (signature ? signature[1] : ''),
    location: placesIn(placeLine ? placeLine.text : text),
    workMode: placeLine ? splitLocationMode(placeLine.text).workMode : '',
    link: lines.find((l) => l.link)?.link || '',
    text,
  };
}

// One job-thread reply → its jobs.
function parseThreadPost(lines) {
  const hasProse = lines.some((l) => l.text.length > PROSE_LENGTH);
  const isLinklessAd = !lines.some((l) => l.link)
    && lines.reduce((n, l) => n + l.text.length, 0) > LINKLESS_AD_LENGTH;
  if (hasProse || isLinklessAd) {
    const top = lines.slice(0, 5).map((l) => l.text).filter((t) => t.length <= PROSE_LENGTH);
    const headline = top.find((t) => HIRING_RE.test(t) || WE_ARE_HIRING_RE.test(t))
      || top.find((t) => ROLE_RE.test(t));
    return headline ? [parseAd(headline, lines)] : [];
  }

  // Each link closes the block of label lines above it.
  const blocks = [];
  let labels = [];
  for (const { text, link } of lines) {
    if (text) labels.push(text.replace(/^[-–—•*]\s*/, ''));
    if (link) { blocks.push({ labels, link }); labels = []; }
  }
  // Mostly bare links = a list of job sites, not jobs.
  if (blocks.filter((b) => b.labels.length === 0).length > blocks.length / 2) return [];

  const jobs = [];
  let company = ''; // a heading's company carries over to the blocks below it
  let location = '';
  for (const block of blocks) {
    if (!block.labels.length) continue;
    const [first, ...others] = block.labels;

    // "Triband job openings Core Tech Lead, Quest Designer, …"
    const openings = first.match(/^(.+?) job openings:?\s+(.+)$/i);
    if (openings) {
      for (const title of openings[2].split(/,\s*/)) {
        jobs.push({ title, company: openings[1], location: '', workMode: '', link: block.link });
      }
      continue;
    }

    // "Sharkmob in Malmö is hiring again." or a bare company name, then roles.
    const roles = others.filter((l) => ROLE_RE.test(l) && !/^internship$/i.test(l));
    const hiring = first.match(/^(.+?)\s+(?:in\s+\S+\s+)?(?:is|are)\b.*\bhiring\b/i);
    if (roles.length && (hiring || !ROLE_RE.test(first))) {
      company = hiring ? hiring[1] : first;
      location = placesIn(first);
      for (const title of roles) {
        jobs.push({ title, company, location, workMode: '', link: block.link });
      }
      continue;
    }

    const label = block.labels.find((l) => ROLE_RE.test(l)) || first;
    const parsed = parseLabel(label);
    jobs.push({
      ...parsed,
      company: parsed.company || company,
      location: parsed.location || location,
      link: block.link,
    });
  }
  return jobs;
}

/**
 * Parse the board's Atom feed into jobs. Pure: no requests.
 * @param {unknown} xml
 * @param {{ maxAgeDays?: number, now?: number }} [opts]
 */
export function parseSpiludviklingFeed(xml, { maxAgeDays = DEFAULT_MAX_AGE_DAYS, now = Date.now() } = {}) {
  if (typeof xml !== 'string') return [];
  const posts = [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map(([, block]) => {
    const url = decodeEntities(block.match(/<link\b[^>]*?href="([^"]+)"/)?.[1] || '');
    const subject = decodeEntities(pickTag(block, 'title')).replace(/^.*?\s•\s/, '').trim();
    return {
      url,
      topic: url.match(/[?&]t=(\d+)/)?.[1] || '',
      author: pickTag(block, 'name'),
      isReply: /^Re:/i.test(subject),
      subject: subject.replace(/^(?:Re:\s*)+/i, ''),
      postedDate: toIsoDate(pickTag(block, 'published') || pickTag(block, 'updated')),
      lines: toLines(pickTag(block, 'content')),
    };
  }).filter((p) => p.url && p.subject);

  const closedByAuthor = new Set(posts
    .filter((p) => p.isReply && CLOSED_REPLY_RE.test(p.lines.map((l) => l.text).join('\n')))
    .map((p) => `${p.topic}:${p.author}`));

  const jobs = [];
  for (const post of posts) {
    if (maxAgeDays > 0 && post.postedDate && now - Date.parse(post.postedDate) > maxAgeDays * DAY_MS) continue;

    let found;
    if (JOB_THREAD_RE.test(post.subject)) {
      found = parseThreadPost(post.lines);
    } else {
      if (post.isReply || CLOSED_TITLE_RE.test(post.subject) || SEEKER_RE.test(post.subject)) continue;
      if (closedByAuthor.has(`${post.topic}:${post.author}`)) continue;
      found = [parseAd(post.subject, post.lines)];
    }

    found.filter((f) => f.title).forEach((f, i) => {
      // The url is the dedup key, so jobs sharing a post need distinct ones.
      const url = i === 0 ? post.url : post.url.replace(/(?=#|$)/, `&job=${i + 1}`);
      const unpaid = UNPAID_RE.test(post.subject) || UNPAID_RE.test(f.title);
      const job = {
        title: f.title,
        url,
        company: f.company,
        location: f.location,
        ...(f.link && !isCareersRoot(f.link) ? { applyUrl: f.link } : {}),
        ...(f.workMode ? { workMode: f.workMode } : {}),
        ...(post.postedDate ? { postedDate: post.postedDate } : {}),
        ...(unpaid ? { filtered: true } : {}),
      };
      if (f.text) attachDetail(job, { text: f.text });
      jobs.push(job);
    });
  }
  return jobs;
}

/** @type {Provider} */
export default {
  id: 'spiludvikling',

  // Multi-studio board — hosts must be in scan.mjs DEFAULT_AGGREGATORS (see hitmarker).
  aggregatorHosts: [HOST],

  detect(entry) {
    let host;
    try {
      host = new URL(entry.careers_url || '').hostname.toLowerCase();
    } catch {
      return null;
    }
    return host === HOST || host === `www.${HOST}` ? { url: FEED_URL } : null;
  },

  async fetch(entry, ctx) {
    const xml = await ctx.fetchText(FEED_URL, { redirect: 'error' });
    const days = entry.max_age_days;
    return parseSpiludviklingFeed(xml, {
      maxAgeDays: typeof days === 'number' && days >= 0 ? days : DEFAULT_MAX_AGE_DAYS,
    });
  },

  // Nobody takes a forum post down when the job closes, so ask the ad it links to.
  // Only a positive dead signal (404/410 or a "no longer active" banner) drops the
  // job; a timeout, a bot block or an unclear page keeps it.
  async fetchDetail(job, ctx) {
    if (!job.applyUrl) return null;
    let page;
    try {
      page = { status: 200, bodyText: stripHtml(await ctx.fetchText(job.applyUrl, { timeoutMs: 8000, retries: 0 })) };
    } catch (err) {
      page = { status: err?.status || 0 };
    }
    const { code } = classifyLiveness(page);
    return code === 'http_gone' || code === 'expired_body' ? { drop: true } : null;
  },
};
