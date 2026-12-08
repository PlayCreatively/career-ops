#!/usr/bin/env node

/**
 * scan.mjs — Zero-token portal scanner with a plugin-based provider layer.
 *
 * Providers live in providers/*.mjs and are loaded at startup. Each provider
 * exports a default object with:
 *   - id: string — matched against `provider:` in portals.yml
 *   - detect(entry): {url}|null — optional auto-detection from careers_url
 *   - fetch(entry, ctx): [{title,url,company,location}] — required
 *
 * Files prefixed with _ are shared helpers (e.g. _http.mjs) and are never
 * loaded as providers. Adding a new HTTP/API source = drop a *.mjs into
 * providers/. Local executable parsers use `providers/local-parser.mjs` when
 * `parser.command` + `parser.script` are set in portals.yml.
 *
 * A tracked_companies entry can set `provider:` explicitly to bypass
 * URL-based auto-detection. The `transport:` field is reserved for future
 * transports — Phase A only ships the http transport.
 *
 * Zero Claude API tokens — pure HTTP + JSON.
 *
 * Usage:
 *   node scan.mjs                  # scan all enabled companies
 *   node scan.mjs --dry-run        # preview without writing files
 *   node scan.mjs --company Cohere # scan a single company
 *   node scan.mjs --verify         # Playwright-check each new URL; drop expired postings
 *   node scan.mjs --reset          # clear pending pool + dedup history, then scan fresh
 *   node scan.mjs --no-filter      # bypass all targeting; store every role/location (board snapshot)
 *   node scan.mjs --no-extra-fetch # skip PAID per-job detail fetches (keep only free inline detail)
 *   node scan.mjs --recheck        # curl-recheck the snapshot's aged tail; drop confirmed-expired (weekly)
 */

import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync, readdirSync } from 'fs';
import { pathToFileURL, fileURLToPath } from 'url';
import path from 'path';
import yaml from 'js-yaml';

import { makeHttpCtx, classifyFetchError } from './providers/_http.mjs';
import { mergeHealth } from './merge-health.mjs';
import { splitLocationMode, titleWorkMode, DETAIL } from './providers/_util.mjs';
import { classifyLiveness } from './liveness-core.mjs';
import { scoreCategory, matchGroup, isExcluded, buildFilterIndex } from './rank.mjs';

const parseYaml = yaml.load;

// ── Config ──────────────────────────────────────────────────────────

// Config is split across two files:
//   studios.yml  — the company list (tracked in git, shared with collaborators)
//   portals.yml  — your targeting/filters (gitignored, personal, NOT shared)
// scan reads companies from studios.yml and filters from portals.yml. A fresh
// clone that has studios.yml but no personal portals.yml falls back to the
// example targeting so it still scans. (For back-compat, if studios.yml is
// absent, companies are read from portals.yml's tracked_companies.)
const PORTALS_PATH = process.env.CAREER_OPS_PORTALS || 'portals.yml';
const STUDIOS_PATH = process.env.CAREER_OPS_STUDIOS || 'studios.yml';
const PORTALS_EXAMPLE_PATH = 'templates/portals.example.yml';
const SCAN_HISTORY_PATH = 'data/scan-history.tsv';
const PIPELINE_PATH = 'data/pipeline.md';
const APPLICATIONS_PATH = 'data/applications.md';
const PROVIDERS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'providers');
const ENRICHERS_DIR = path.join(PROVIDERS_DIR, 'enrichers');

// Ensure required directories exist (fresh setup)
mkdirSync('data', { recursive: true });

const CONCURRENCY = 10;
// Phase-2 detail defaults. A provider's detail pass fetches one posting per job to
// feed enrichers. There's no count cap — every job is enriched so location/date are
// never silently missing on the long tail; the request rate is bounded instead by
// how many run in parallel (throttle-prone sources drop it lower via
// detailConcurrency / a per-entry enrich_concurrency), and a board can opt out of
// the whole pass with `enrich: false` or pre-scope it with `query:`.
const DEFAULT_ENRICH_CONCURRENCY = 4;

// ── Provider loading ────────────────────────────────────────────────

async function loadProviders(dir) {
  const providers = new Map();
  if (!existsSync(dir)) return providers;
  // Alphabetical order so detect() priority is deterministic across machines.
  const entries = readdirSync(dir)
    .filter(f => f.endsWith('.mjs') && !f.startsWith('_'))
    .sort();
  for (const file of entries) {
    const full = path.join(dir, file);
    let mod;
    try {
      mod = await import(pathToFileURL(full).href);
    } catch (err) {
      console.error(`⚠️  ${file}: failed to load — ${err.message}`);
      continue;
    }
    const p = mod.default;
    if (!p || typeof p.fetch !== 'function' || !p.id) {
      console.error(`⚠️  ${file}: skipping — default export must be { id, fetch }`);
      continue;
    }
    if (providers.has(p.id)) {
      console.error(`⚠️  ${file}: duplicate provider id "${p.id}" — keeping first`);
      continue;
    }
    providers.set(p.id, p);
  }
  return providers;
}

// ── Enricher loading ────────────────────────────────────────────────
//
// Detail-phase enrichers live in providers/enrichers/*.mjs, each default-exporting
// { id, needs?, enrich }. They're cross-cutting (ATS-agnostic) — adding a new
// signal is one drop-in file, no fetch/provider edits. Loaded like providers so
// the registry stays convention-driven.
async function loadEnrichers(dir) {
  const enrichers = [];
  if (!existsSync(dir)) return enrichers;
  const files = readdirSync(dir).filter(f => f.endsWith('.mjs') && !f.startsWith('_')).sort();
  const seen = new Set();
  for (const file of files) {
    let mod;
    try {
      mod = await import(pathToFileURL(path.join(dir, file)).href);
    } catch (err) {
      console.error(`⚠️  enrichers/${file}: failed to load — ${err.message}`);
      continue;
    }
    const e = mod.default;
    if (!e || typeof e.enrich !== 'function' || !e.id) {
      console.error(`⚠️  enrichers/${file}: skipping — default export must be { id, enrich }`);
      continue;
    }
    if (seen.has(e.id)) {
      console.error(`⚠️  enrichers/${file}: duplicate enricher id "${e.id}" — keeping first`);
      continue;
    }
    seen.add(e.id);
    enrichers.push(e);
  }
  return enrichers;
}

// Apply ONE job's detail payload in place: merge the provider-authoritative CORE
// overlay (aggregators fill company/location/… the list page couldn't expose;
// only non-empty values overwrite), then run every cross-cutting enricher over
// the named detail fields (e.g. 'text'). An enricher must never break a scan, so
// each is guarded independently.
function applyDetail(job, detail, enrichers) {
  if (!detail || typeof detail !== 'object') return;
  if (detail.overlay && typeof detail.overlay === 'object') {
    for (const [k, v] of Object.entries(detail.overlay)) {
      if (v != null && v !== '') job[k] = v;
    }
  }
  for (const en of enrichers) {
    if (en.needs && (detail[en.needs] == null || detail[en.needs] === '')) continue;
    try {
      const patch = en.enrich(detail, job);
      if (patch && typeof patch === 'object') Object.assign(job, patch);
    } catch { /* skip this enricher for this job */ }
  }
}

// Detail/enrich pass for ONE entry's jobs. Each job's DetailPayload comes from
// EITHER source (see providers/_types.js DetailPayload):
//   - FREE tier: the provider hung it off `job[DETAIL]` during fetch() because
//     the list response already carried the description (greenhouse ?content=true,
//     lever, ashby, recruitee, teamtailor, personio XML). Costs no request, so
//     it's processed on EVERY scan regardless of the flag.
//   - PAID tier: provider.fetchDetail(job) — a real per-job request — run only
//     when --extra-fetch is on (the default; --no-extra-fetch disables it) and
//     the provider exposes fetchDetail (the aggregator boards, rippling).
// Per-job failure-isolated: a throttled/errored PAID detail keeps the job's
// Phase-1 fields and is simply not enriched — a posting is NEVER dropped for a
// detail miss. `enrich: false` on the entry opts out of BOTH tiers. Mutates jobs
// in place; returns { jobs, failures } (jobs may be re-shaped by postFetch, e.g.
// gamedevjobs' office merge). A provider is one tier or the other, never both.
export async function enrichJobs(jobs, provider, entry, ctx, enrichers, { extraFetch }) {
  if (jobs.length === 0 || entry.enrich === false) return { jobs, failures: 0, dropped: 0 };

  // Postings a detail payload POSITIVELY proved dead (detail.drop === true — e.g.
  // an aggregator that lingers expired listings, whose page carries an expiry
  // banner). Collected here, filtered out before postFetch. A detail MISS (null /
  // throw) is NOT a drop — the job survives with its Phase-1 fields.
  const dropped = new Set();

  // FREE tier — consume any inline detail the provider attached during fetch.
  for (const job of jobs) {
    const inline = job[DETAIL];
    if (inline) {
      delete job[DETAIL]; // never let it reach the JSON snapshot (symbol, but tidy)
      if (inline.drop === true) { dropped.add(job); continue; }
      applyDetail(job, inline, enrichers);
    }
  }

  // PAID tier — a real per-job fetch, only when enabled and supported.
  let failures = 0;
  if (extraFetch && typeof provider.fetchDetail === 'function') {
    const targets = jobs; // enrich every job — no count cap; concurrency bounds the rate
    const concurrency = Number.isInteger(entry.enrich_concurrency) && entry.enrich_concurrency > 0
      ? entry.enrich_concurrency
      : Number.isInteger(provider.detailConcurrency) && provider.detailConcurrency > 0
        ? provider.detailConcurrency
        : DEFAULT_ENRICH_CONCURRENCY;

    let next = 0;
    const worker = async () => {
      while (next < targets.length) {
        const job = targets[next++];
        let detail;
        try {
          detail = await provider.fetchDetail(job, ctx);
        } catch { failures++; continue; } // keep the job; lose only its detail
        if (detail && detail.drop === true) { dropped.add(job); continue; }
        applyDetail(job, detail, enrichers);
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, targets.length) }, worker));
  }

  const kept = dropped.size ? jobs.filter((j) => !dropped.has(j)) : jobs;
  const out = typeof provider.postFetch === 'function' ? provider.postFetch(kept, entry) : kept;
  return { jobs: Array.isArray(out) ? out : kept, failures, dropped: dropped.size };
}

// Resolve which provider handles a tracked_companies entry.
// 1. Explicit `provider:` field wins (skips detect()).
// 2. local-parser when parser.command + script are configured (before API detect).
// 3. Otherwise each provider's detect() runs in load order; first hit wins.
function resolveProvider(entry, providers, { skipIds = [] } = {}) {
  if (entry.provider) {
    const p = providers.get(entry.provider);
    if (!p) return { error: `unknown provider: ${entry.provider}` };
    return { provider: p };
  }

  const localParser = providers.get('local-parser');
  if (localParser && !skipIds.includes('local-parser')) {
    try {
      const hit = localParser.detect?.(entry);
      if (hit) return { provider: localParser };
    } catch (err) {
      console.error(`⚠️  local-parser: detect() threw for "${entry.name}" — ${err.message}`);
    }
  }

  for (const p of providers.values()) {
    if (skipIds.includes(p.id)) continue;
    let hit;
    try {
      hit = p.detect?.(entry);
    } catch (err) {
      console.error(`⚠️  ${p.id}: detect() threw for "${entry.name}" — ${err.message}`);
      continue;
    }
    if (hit) return { provider: p };
  }
  return null;
}

// ── Title filter ────────────────────────────────────────────────────

function buildTitleFilter(titleFilter) {
  const positive = (titleFilter?.positive || []).map(k => k.toLowerCase());
  const negative = (titleFilter?.negative || []).map(k => k.toLowerCase());

  return (title) => {
    const lower = title.toLowerCase();
    const hasPositive = positive.length === 0 || positive.some(k => lower.includes(k));
    const hasNegative = negative.some(k => lower.includes(k));
    return hasPositive && !hasNegative;
  };
}

// ── Unified targeting filter ────────────────────────────────────────
// The `targeting:` block (location/role/seniority weight maps) drives BOTH the
// scan gate and the rank order. A job is dropped if its role OR location
// dimension scores 0 — using the SAME scoring engine as rank.mjs (word-stem /
// regex matching + `combine`), so a single 0-weight ("excluded") keyword zeroes
// that dimension (combine: min). role.default: 0 makes role an allowlist;
// location.default > 0 keeps unknown locations (fail-safe, block-only).
// Seniority intentionally never gates (its default > 0 and it has no 0s).
//
// Returns the same { title, location } predicate pair as the legacy builders so
// the scan loop is unchanged. The dimension is "passed" when it has no keyword
// map at all (so an absent dimension never silently drops everything).
export function buildTargetingFilter(targeting) {
  const combine = targeting?.combine || 'min';
  const roleMap = targeting?.role;
  const locMap = targeting?.location;
  const companyMap = targeting?.company;
  return {
    title: (title) =>
      !roleMap || scoreCategory(title, roleMap, combine).score > 0,
    location: (location) =>
      !locMap || scoreCategory(location, locMap, combine).score > 0,
    // Gate on the job's company name — chiefly to exclude single studios from
    // aggregator feeds (Hitmarker / Work With Indies). default: 1 keeps unknown
    // companies (fail-safe); set a studio to 0 to block it.
    company: (company) =>
      !companyMap || scoreCategory(company, companyMap, combine).score > 0,
  };
}

// Source-level employer blocklist for aggregator leakage. Returns a predicate
// `(company) => true` when that company is blocked. Exact, case-insensitive name
// match (no stemming — a slot/casino "Aristocrat" must not also nuke a studio
// whose name merely starts the same). Fail-safe: an empty/invalid/absent list
// blocks nothing, and a job with no company name is never blocked. The caller
// gates this to aggregator hosts so it can't touch a curated single-studio feed.
export function buildCompanyBlocklist(excludeCompanies) {
  const blocked = new Set(
    (Array.isArray(excludeCompanies) ? excludeCompanies : [])
      .filter((s) => typeof s === 'string')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
  return (company) => {
    if (blocked.size === 0) return false;
    const key = (company || '').trim().toLowerCase();
    return key !== '' && blocked.has(key);
  };
}

// ── Group-model targeting filter ────────────────────────────────────
// The unified `targeting.groups` schema (same one the board uses) gates the scan
// by EXCLUDES: a job is dropped iff it matches an active filter weighted exactly
// 0 (via rank.mjs `isExcluded`). combine/`else` shape the rank order, not the
// gate, so the drop decision is independent of a group's combine mode.
//
// Returns which dimension caused the drop ('title'|'location'|'company') for the
// scan summary, or null to keep. The dimension is taken from the offending
// group's `field` so the per-field counters stay meaningful ('any' → title).
export function groupDropReason(job, groups) {
  if (!isExcluded(job, groups)) return null;
  // Share one index across the loop so `unless` references resolve the same way
  // isExcluded saw them (a guard-voided exclusion must not be re-detected here).
  const index = buildFilterIndex(groups);
  for (const g of groups) {
    if (matchGroup(job, g, index).some((f) => f.weight === 0)) {
      // `field` may be an array (multi-source group) — map it to one counter
      // bucket, preferring location > company > title.
      const fields = Array.isArray(g.field) ? g.field : [g.field];
      if (fields.includes('location')) return 'location';
      if (fields.includes('company')) return 'company';
      return 'title';
    }
  }
  return 'title';
}

// ── Location filter ─────────────────────────────────────────────────
// Optional. If `location_filter` is absent from portals.yml, all locations pass.
// Semantics (case-insensitive substring, in this order):
//   - Empty / whitespace-only / non-string location → pass (don't penalize
//     missing or malformed provider data)
//   - `always_allow` matches → pass (takes precedence over `block` — lets a
//     multi-location string like "Remote, Belgium or France" through because
//     the home region is an option, even though "france" is blocked)
//   - `block` matches → reject
//   - `allow` empty → pass (already cleared block)
//   - `allow` non-empty → must match at least one keyword

// Normalize a keyword list from portals.yml: tolerates a bare string
// (wrapped to a 1-item array), null/undefined (→ []), and non-string
// entries (filtered out). Survivors are lowercased, trimmed, and any
// resulting empty strings are dropped — an empty keyword would otherwise
// match every location via String.includes(''), silently bypassing the
// other tiers.
function normalizeKeywordList(value) {
  if (value == null) return [];
  const arr = Array.isArray(value) ? value : [value];
  return arr
    .filter(k => typeof k === 'string')
    .map(k => k.toLowerCase().trim())
    .filter(Boolean);
}

export function buildLocationFilter(locationFilter) {
  if (!locationFilter) return () => true;
  const alwaysAllow = normalizeKeywordList(locationFilter.always_allow);
  const allow = normalizeKeywordList(locationFilter.allow);
  const block = normalizeKeywordList(locationFilter.block);

  return (location) => {
    if (typeof location !== 'string' || location.trim() === '') return true;
    const lower = location.toLowerCase();
    if (alwaysAllow.length > 0 && alwaysAllow.some(k => lower.includes(k))) return true;
    if (block.length > 0 && block.some(k => lower.includes(k))) return false;
    if (allow.length === 0) return true;
    return allow.some(k => lower.includes(k));
  };
}

// Extract the ATS requisition ID from a posting URL — the identifier that stays
// stable when the same posting is mirrored across hosts (a studio's own domain +
// its ATS subdomain, or a label studio listed under its parent group). Returns
// `null` when no reliable numeric ID is present. Greenhouse exposes it as the
// `gh_jid` query param (survives on branded domains like riotgames.com); most
// path-based ATSs (Greenhouse, Teamtailor, Recruitee) lead the final `/jobs/<id>`
// segment with it.
export function postingId(url) {
  let u;
  try { u = new URL(url); } catch { return null; }
  const gh = u.searchParams.get('gh_jid');
  if (gh && /^\d{5,}$/.test(gh)) return gh;
  const segs = u.pathname.split('/').filter(Boolean);
  const last = segs[segs.length - 1] || '';
  const m = last.match(/^(\d{5,})/);
  return m ? m[1] : null;
}

// Aggregator boards: one tracked entry surfaces jobs across MANY studios (vs a
// per-company ATS feed). Two consequences, both keyed off this list: a direct
// first-party posting wins over an aggregator mirror in the snapshot dedup, and
// the employer blocklist / company-resolution steps are gated to these hosts so
// they can't touch a curated single-studio feed.
export const DEFAULT_AGGREGATORS = [
  'hitmarker.net', 'workwithindies.com', 'remotegamejobs.com',
  'gamesjobsdirect.com', 'ingamejob.com', 'gamejobs.co', 'gamedevjobs.com',
  'spiludvikling.dk',
];

// Last-resort aggregators — a strict sub-tier of the above. These route the actual
// application behind a login wall / expose NO usable direct link to the source
// posting, so a duplicate from ANY other source (a direct ATS *or* a normal
// aggregator that does link out) wins over them. GameDevJobs.com gates /jobs/*/apply
// behind /login and its JSON-LD carries only the careers ROOT, never the posting;
// GameJobs.co, by contrast, embeds the real source URL (e.g. boards.greenhouse.io/…)
// so it stays a normal aggregator.
export const DEFAULT_LAST_RESORT = ['gamedevjobs.com'];

// Country detection for the Pass-0 country-union step (below). Aggregators emit
// one mirror row PER office when a req spans countries; collapsing them onto a
// single survivor would hide a country the user could actually apply from
// (Epic posts Montreal 🇨🇦 *and* Cary NC 🇺🇸 as one req). We preserve the union.
//
// The name→ISO-code table is NOT hand-kept — it's built from the runtime's own
// CLDR data via `Intl.DisplayNames`, so every ISO country is covered, correctly
// spelled, and the set tracks the platform (a new country appears for free). Over
// it we lay a SMALL overlay of the informal spellings that show up in job feeds
// but aren't the CLDR canonical name (USA, England/Scotland/Wales → GB, Deutschland,
// Brasil, Hong Kong, …). Names that collide with a US state ("Georgia") are dropped
// so the state can't be misread as the country.
//
// Two rules keep it one-directional — under-detect, never fabricate: only whole
// SPELLED-OUT names count (bare 2-letter codes are refused, because US "City, ST"
// strings collide with ISO codes — "San Francisco, CA" is California, not Canada,
// "Indianapolis, IN" is Indiana, not India); and the union step only ever ADDS a
// country the data spells out, so at worst we miss one and behave like today.
const _regionNames = (() => {
  try { return new Intl.DisplayNames(['en'], { type: 'region' }); }
  catch { return null; }
})();
// A couple of CLDR names read awkwardly when appended; override for display only.
const COUNTRY_DISPLAY_OVERRIDE = { HK: 'Hong Kong', GB: 'United Kingdom' };
export function countryDisplay(code) {
  if (COUNTRY_DISPLAY_OVERRIDE[code]) return COUNTRY_DISPLAY_OVERRIDE[code];
  if (_regionNames) { try { const n = _regionNames.of(code); if (n && n !== code) return n; } catch { /* fall through */ } }
  return code;
}
// Informal spellings that appear in feeds but aren't the CLDR canonical name.
const COUNTRY_ALIAS_OVERLAY = {
  'usa': 'US', 'u.s.a.': 'US', 'u.s.': 'US', 'america': 'US', 'united states of america': 'US',
  'uk': 'GB', 'u.k.': 'GB', 'england': 'GB', 'scotland': 'GB', 'wales': 'GB', 'northern ireland': 'GB', 'britain': 'GB', 'great britain': 'GB',
  'uae': 'AE', 'holland': 'NL', 'the netherlands': 'NL', 'deutschland': 'DE', 'españa': 'ES',
  'brasil': 'BR', 'méxico': 'MX', 'turkiye': 'TR', 'türkiye': 'TR', 'hong kong': 'HK',
  'south korea': 'KR', 'republic of korea': 'KR', 'czech republic': 'CZ',
};
// name (lowercased) → ISO alpha-2 code. CLDR base + overlay, ambiguous names removed.
const COUNTRY_NAME_TO_CODE = (() => {
  const map = new Map();
  if (_regionNames) {
    for (let a = 65; a <= 90; a++) for (let b = 65; b <= 90; b++) {
      const code = String.fromCharCode(a, b);
      let name;
      try { name = _regionNames.of(code); } catch { continue; }
      if (!name || name === code) continue; // not a real ISO region
      map.set(name.toLowerCase(), code);
    }
  }
  for (const [name, code] of Object.entries(COUNTRY_ALIAS_OVERLAY)) map.set(name, code);
  for (const ambiguous of ['georgia']) map.delete(ambiguous); // US state ⇄ country clash
  return map;
})();

// Ordered list of ISO country codes named by a freeform location string. Two
// matchers, both conservative: exact whole-segment hits (comma/slash/paren/dash
// separated) and multi-word substring hits (catches a country buried mid string,
// e.g. "...Country: United States of America"). Order = first appearance.
export function detectCountries(loc) {
  const out = [];
  if (!loc || typeof loc !== 'string') return out;
  const low = loc.toLowerCase();
  const add = (c) => { if (c && !out.includes(c)) out.push(c); };
  for (const p of low.split(/[,;/()\-–—]| at | in /g).map(s => s.trim()).filter(Boolean)) {
    if (COUNTRY_NAME_TO_CODE.has(p)) add(COUNTRY_NAME_TO_CODE.get(p));
  }
  for (const [name, code] of COUNTRY_NAME_TO_CODE) {
    if (name.includes(' ') && low.includes(name)) add(code);
  }
  return out;
}

// Company-name aliases for dedup KEYING ONLY (never changes the displayed name).
// Aggregators relabel employers — the same posting shows as "WB Games" on GameJobs.co
// but "Warner Bros. Games" from the direct Workday feed — which would split a mirror
// from its direct twin into two groups and collapse nothing. Each entry is a set of
// names that mean the SAME employer; the first is the canonical key the rest fold to.
//
// This is an OPTIONAL manual escape hatch, not the primary mechanism. The dedup pass
// derives company compatibility algorithmically (generic-word stripping + significant-
// token subset + acronym match, see `companyCompatible` below), so common relabellings
// like "Warner Bros. Games" ↔ "WB Games" collapse WITHOUT being listed here. Only add an
// entry for a pair the heuristic genuinely can't derive (e.g. two names that share no
// tokens and aren't acronyms of each other but are the same employer). Keep entries
// high-confidence: a wrong alias silently merges two real employers. Extend via
// portals.yml → snapshot_dedup.company_aliases (that list is ADDED to this default).
export const DEFAULT_COMPANY_ALIASES = [];

// Collapse duplicate postings in the board snapshot. The same role is sometimes
// discovered through two sources, producing two rows with different URLs. Three
// independent, conservative passes — none ever merges two genuinely distinct
// direct postings:
//
//   0. Apply-link identity (highest confidence). The strongest possible signal
//      that two rows are the same posting: they resolve to the SAME application
//      URL. A direct ATS feed puts that URL in `url`; an aggregator that exposes
//      the real destination carries it in `applyUrl` (e.g. Hitmarker's
//      jobApplicationUrl → jobs.smartrecruiters.com/…). We canonicalise the
//      resolved URL (lowercase host sans www, path sans trailing slash, keep only
//      gh_jid, or the whole query on a script path like viewtopic.php, where the
//      query IS the identity) and collapse rows whose canonical form is byte-identical — no
//      name/title guessing, effectively zero false positives. This is the durable
//      version of Passes 1-2: when the aggregator hands us the link, the employer
//      relabelling ("WB Games" vs "Warner Bros.") stops mattering entirely. The
//      direct (non-aggregator) row is preferred as the survivor. Rows without a
//      usable http(s) apply link (empty, mailto:, unparseable) get no key and
//      fall through to Passes 1-2 untouched.
//   1. Posting ID (high confidence). Rows with the SAME company AND the SAME ATS
//      requisition ID are the same posting even if their location strings differ
//      slightly; keep one. Scoping by company makes a cross-ATS ID collision
//      effectively impossible. Aggregators are excluded here — they reassign
//      their own IDs, so an aggregator ID would never legitimately match a real
//      req ID.
//   2. Title heuristic, AGGREGATOR-GATED, two tiers. Rows are grouped by a
//      punctuation-folded title only (NOT location — aggregators serve the same
//      posting with an empty or reformatted location, so a raw-location key would
//      never group a mirror with its direct twin; and NOT company — an aggregator's
//      relabelling of the employer, "WB Games" vs "Warner Bros. Games", would split a
//      mirror from its direct twin). Company and location are used instead as
//      compatibility GUARDS when deciding whether one specific row is a mirror of
//      another. Within a title group, an aggregator row is dropped when a
//      company-compatible AND city-compatible partner covers it:
//        a. Tier 1 — a direct (non-aggregator) partner exists → the aggregator mirror
//           (Hitmarker / WorkWithIndies / GameJobs.co / GameDevJobs / …) is dropped;
//        b. Tier 2 — no direct partner, but a normal aggregator (which links out to
//           the source) covers a LAST-RESORT row (GameDevJobs — login wall, no direct
//           link) → the last-resort row is dropped.
//      Direct rows are never dropped, so an Epic-style pair of distinct same-title
//      reqs is always preserved; an aggregator row for a different employer or in a
//      genuinely different city, and all-normal-aggregator / all-last-resort groups,
//      are left untouched. Because grouping is title-only, a single group may hold
//      rows for several employers; the per-row company guard keeps them separate.
//
// Company compatibility is DERIVED, not enumerated: names are punctuation-folded, then
// generic corporate/industry words ("Inc", "Games", "Studios", …) are stripped and the
// remaining significant tokens are compared by subset or acronym ("WB" == initials of
// "Warner Bros"). An optional alias table (DEFAULT_COMPANY_ALIASES + portals.yml →
// snapshot_dedup.company_aliases) is consulted first as a manual override for pairs the
// heuristic can't derive. Guards only affect grouping, never the displayed name.
//
// The aggregator + last-resort host lists and the alias table are configurable
// (portals.yml → snapshot_dedup.aggregators / .last_resort / .company_aliases).
export function dedupeSnapshot(jobs, { aggregators = DEFAULT_AGGREGATORS, lastResort = DEFAULT_LAST_RESORT, companyAliases = DEFAULT_COMPANY_ALIASES } = {}) {
  const aggs = aggregators.map(a => String(a).toLowerCase());
  // Last-resort hosts are always treated as aggregators too (so a direct posting
  // still wins over them), even if the caller left them out of `aggregators`.
  const lasts = lastResort.map(a => String(a).toLowerCase());
  const hostOf = (u) => {
    try { return new URL(u).hostname.replace(/^www\./, '').toLowerCase(); }
    catch { return ''; }
  };
  const matchHost = (list, h) => list.some(a => h === a || h.endsWith('.' + a));
  const isAgg = (u) => { const h = hostOf(u); return matchHost(aggs, h) || matchHost(lasts, h); };
  const isLastResort = (u) => matchHost(lasts, hostOf(u));
  const norm = (s) => (s || '').toLowerCase();
  // Company key: lowercase + punctuation-fold ("Warner Bros. Games" == "Warner Bros
  // Games"), then map through the alias table so abbreviations ("WB Games") collapse
  // onto the canonical employer. Display names are never touched — this only affects
  // how rows are grouped for dedup. Folding alone is always safe (it only removes
  // punctuation); the alias table is the curated, high-confidence part.
  const foldCompany = (s) => (s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const aliasMap = new Map();
  for (const group of companyAliases || []) {
    if (!Array.isArray(group) || group.length < 2) continue;
    const canonical = foldCompany(group[0]);
    if (!canonical) continue;
    for (const name of group) { const f = foldCompany(name); if (f) aliasMap.set(f, canonical); }
  }
  const canonCompany = (s) => { const f = foldCompany(s); return aliasMap.get(f) || f; };

  // Derived company compatibility (used only as a merge guard in Pass 2). Two names
  // are compatible when they plausibly denote the same employer WITHOUT relying on a
  // curated list. Strip generic corporate/industry words, then compare the remaining
  // significant tokens: equal/subset ("Riot" ⊆ "Riot Montreal") or acronym ("wb" ==
  // initials of "warner bros"). Fail-safe: unrelated names ("Ubisoft" vs "Riot") share
  // no significant token and aren't acronyms, so they never merge. The optional alias
  // table wins first, for the rare pair the heuristic genuinely can't derive.
  const GENERIC_CO = new Set([
    'inc', 'llc', 'ltd', 'ltda', 'gmbh', 'co', 'corp', 'corporation', 'company',
    'the', 'games', 'game', 'studio', 'studios', 'interactive', 'entertainment',
    'media', 'group', 'holdings', 'productions', 'sarl', 'sa', 'bv', 'ab', 'oy',
    'as', 'plc', 'limited', 'sl', 'srl', 'kk', 'pte', 'pty', 'ug', 'gaming',
  ]);
  const coreTokens = (s) => foldCompany(s).split(' ').filter(t => t && !GENERIC_CO.has(t));
  const initialsOf = (toks) => toks.map(t => t[0]).join('');
  const companyCompatible = (a, b) => {
    const fa = foldCompany(a), fb = foldCompany(b);
    if (!fa || !fb) return false;
    if (canonCompany(a) === canonCompany(b)) return true; // exact fold or manual alias
    const ca = coreTokens(a), cb = coreTokens(b);
    if (!ca.length || !cb.length) return fa === fb; // all-generic name → require exact fold
    const sa = new Set(ca), sb = new Set(cb);
    const subset = (x, y) => [...x].every(t => y.has(t));
    if (subset(sa, sb) || subset(sb, sa)) return true; // significant-token subset
    if (ca.length === 1 && ca[0] === initialsOf(cb)) return true; // acronym, either dir
    if (cb.length === 1 && cb[0] === initialsOf(ca)) return true;
    return false;
  };

  // ── Pass 0: exact canonical apply-link identity (highest confidence). ─────
  // Resolve each row's application URL — `applyUrl` when a provider surfaced the
  // real destination, else the row's own `url` (already the ATS link for direct
  // feeds). Canonicalise and collapse byte-identical twins; a direct row wins
  // over an aggregator mirror. Non-http(s) targets (mailto:, unparseable) get no
  // key and pass through.
  const resolvedApplyUrl = (j) =>
    (typeof j.applyUrl === 'string' && j.applyUrl.trim()) ? j.applyUrl.trim() : j.url;
  const canonLinkKey = (u) => {
    let x;
    try { x = new URL(u); } catch { return null; }
    if (!/^https?:$/.test(x.protocol)) return null;
    const host = x.hostname.replace(/^www\./, '').toLowerCase();
    const path = x.pathname.replace(/\/+$/, '').toLowerCase();
    const gh = x.searchParams.get('gh_jid');
    if (gh) return `${host}${path}?gh_jid=${gh}`;
    // One script serves every posting (viewtopic.php?p=1, jobdetails.jsp?id=2).
    if (/\.(?:php|aspx?|jsp|cfm)$/.test(path)) {
      for (const k of [...x.searchParams.keys()]) if (/^utm_/i.test(k)) x.searchParams.delete(k);
      x.searchParams.sort();
      return host + path + x.search;
    }
    return host + path;
  };
  const linkCount = new Map();
  for (const j of jobs) {
    const k = canonLinkKey(resolvedApplyUrl(j));
    if (k) linkCount.set(k, (linkCount.get(k) || 0) + 1);
  }
  const linkWinner = new Map(); // canonical link key → the row we keep
  for (const j of jobs) {
    const k = canonLinkKey(resolvedApplyUrl(j));
    if (!k || linkCount.get(k) < 2) continue;
    const cur = linkWinner.get(k);
    if (!cur) { linkWinner.set(k, j); continue; }
    // Prefer a direct (non-aggregator) survivor; otherwise keep the first seen.
    if (isAgg(cur.url) && !isAgg(j.url)) linkWinner.set(k, j);
  }
  // Country union: a group's mirrors may be the SAME role opened in different
  // countries (one apply link, per-office rows). Collapsing to one survivor would
  // hide a country the user can apply from. So when a dropped mirror names a
  // country the survivor's location doesn't, preserve it by appending the country.
  // Guard: only when the survivor itself resolves to a known country — if we can't
  // even place the survivor we don't risk appending. This only ever ADDS a country
  // the data spells out; it never removes or invents one.
  const linkGroups = new Map();
  for (const j of jobs) {
    const k = canonLinkKey(resolvedApplyUrl(j));
    if (!k || linkCount.get(k) < 2) continue;
    if (!linkGroups.has(k)) linkGroups.set(k, []);
    linkGroups.get(k).push(j);
  }
  const augmentedLoc = new Map(); // survivor row → location string with preserved countries
  for (const [k, arr] of linkGroups) {
    const survivor = linkWinner.get(k);
    if (!survivor) continue;
    const survC = detectCountries(survivor.location);
    if (!survC.length) continue; // survivor country unknown → don't risk it
    const survSet = new Set(survC);
    const extras = [];
    for (const j of arr) {
      if (j === survivor) continue;
      for (const c of detectCountries(j.location)) {
        if (!survSet.has(c) && !extras.includes(c)) extras.push(c);
      }
    }
    if (extras.length) {
      const names = extras.map(c => countryDisplay(c)).join(' / ');
      augmentedLoc.set(survivor, `${survivor.location} / ${names}`);
    }
  }

  let collapsedByLink = 0;
  const stage0 = [];
  for (const j of jobs) {
    const k = canonLinkKey(resolvedApplyUrl(j));
    if (k && linkCount.get(k) >= 2 && linkWinner.get(k) !== j) {
      collapsedByLink++; // a byte-identical apply-link twin already wins
      continue;
    }
    if (augmentedLoc.has(j)) j.location = augmentedLoc.get(j);
    stage0.push(j);
  }

  // ── Pass 1: company + posting ID. Aggregators get no ID (null) so they never
  //    participate here and fall through to the gated heuristic below. ────────
  const idCount = new Map();
  const idKey = (j) => {
    if (isAgg(j.url)) return null;
    const id = postingId(j.url);
    return id == null ? null : `${canonCompany(j.company)}::${id}`;
  };
  for (const j of stage0) {
    const k = idKey(j);
    if (k) idCount.set(k, (idCount.get(k) || 0) + 1);
  }
  let collapsedById = 0;
  const idSeen = new Set();
  const stage1 = [];
  for (const j of stage0) {
    const k = idKey(j);
    if (k && idCount.get(k) > 1) {
      if (idSeen.has(k)) { collapsedById++; continue; } // keep first, drop later mirrors
      idSeen.add(k);
    }
    stage1.push(j);
  }

  // ── Pass 2: title/company + primary-city, aggregator-gated. ───────────────
  // The group key is company + a PUNCTUATION-STRIPPED title, deliberately NOT the
  // location: aggregators routinely serve an empty or reformatted location for the
  // same posting (GameJobs.co gives none; GameDevJobs expands "København, DK" to
  // "København, Capital Region of Denmark, DK"), so keying on the raw location
  // string would split real mirrors into separate groups and collapse nothing.
  // normTitle folds "(Core Tech)" / "iOS/Cross-Platform" punctuation so a mirror's
  // reformatted title still matches the direct one.
  const normTitle = (s) => (s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  // Location is instead used as a COMPATIBILITY guard when deciding whether a
  // specific row is a mirror. We compare only the primary city (first comma
  // segment) so "København, DK" ~ "København, Capital Region of Denmark, DK", and
  // treat an empty location on EITHER side as a wildcard. Fail-safe by design: if
  // the primary cities genuinely differ (Aarhus vs København) the rows are kept
  // apart — we never silently drop a distinct-location posting.
  const primaryLoc = (s) => (s || '').toLowerCase().split(',')[0].replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const locCompatible = (a, b) => {
    const pa = primaryLoc(a), pb = primaryLoc(b);
    return !pa || !pb || pa === pb;
  };
  const keyOf = (j) => normTitle(j.title);
  const groups = new Map();
  const order = [];
  for (const j of stage1) {
    const k = keyOf(j);
    if (!groups.has(k)) { groups.set(k, []); order.push(k); }
    groups.get(k).push(j);
  }
  const result = [];
  let collapsedByHeuristic = 0;
  for (const k of order) {
    const arr = groups.get(k);
    // Grouping is title-only, so one group may hold rows for several employers. Both
    // tiers require a company-compatible partner, which keeps distinct employers apart
    // even when they share a title.
    const directs = arr.filter(j => !isAgg(j.url));
    const normalAggs = arr.filter(j => isAgg(j.url) && !isLastResort(j.url));
    const keep = new Set(arr);
    for (const j of arr) {
      if (!isAgg(j.url)) continue; // never drop a direct posting (Epic guard)
      // Tier 1: a company- and city-compatible direct twin exists → this is a mirror.
      if (directs.some(d => companyCompatible(d.company, j.company) && locCompatible(d.location, j.location))) {
        keep.delete(j);
        collapsedByHeuristic++;
        continue;
      }
      // Tier 2: no direct twin, but j is a last-resort aggregator (login wall / no
      // direct link) covered by a company- and city-compatible normal aggregator
      // (which links out to the source) → drop the last-resort row.
      if (isLastResort(j.url) &&
          normalAggs.some(n => n !== j && companyCompatible(n.company, j.company) && locCompatible(n.location, j.location))) {
        keep.delete(j);
        collapsedByHeuristic++;
      }
    }
    result.push(...arr.filter(j => keep.has(j)));
  }
  return {
    jobs: result,
    collapsed: collapsedByLink + collapsedById + collapsedByHeuristic,
    collapsedByLink,
    collapsedById,
    collapsedByHeuristic,
  };
}

// ── Dedup ───────────────────────────────────────────────────────────

function loadSeenUrls() {
  const seen = new Set();

  // scan-history.tsv
  if (existsSync(SCAN_HISTORY_PATH)) {
    const lines = readFileSync(SCAN_HISTORY_PATH, 'utf-8').split('\n');
    for (const line of lines.slice(1)) { // skip header
      const cols = line.split('\t');
      const url = cols[0];
      if (!url) continue;
      // A URL recorded as expired is NOT a permanent tombstone. If the same URL
      // later goes live again (a reopened req reusing its slug), blocking it here
      // would silently drop a real posting — the exact failure we forbid for new
      // offers. So skip `skipped_expired` rows: the URL becomes eligible to
      // resurface, and if it's still dead the recheck just re-expires it (one
      // cheap GET). status lives in column 5 (see appendToScanHistory).
      if (cols[5] === 'skipped_expired') continue;
      seen.add(url);
    }
  }

  // pipeline.md — extract URLs from checkbox lines
  if (existsSync(PIPELINE_PATH)) {
    const text = readFileSync(PIPELINE_PATH, 'utf-8');
    for (const match of text.matchAll(/- \[[ x]\] (https?:\/\/\S+)/g)) {
      seen.add(match[1]);
    }
  }

  // applications.md — extract URLs from report links and any inline URLs
  if (existsSync(APPLICATIONS_PATH)) {
    const text = readFileSync(APPLICATIONS_PATH, 'utf-8');
    for (const match of text.matchAll(/https?:\/\/[^\s|)]+/g)) {
      seen.add(match[0]);
    }
  }

  return seen;
}

function loadSeenCompanyRoles() {
  const seen = new Set();
  if (existsSync(APPLICATIONS_PATH)) {
    const text = readFileSync(APPLICATIONS_PATH, 'utf-8');
    // Parse markdown table rows: | # | Date | Company | Role | ...
    for (const match of text.matchAll(/\|[^|]+\|[^|]+\|\s*([^|]+)\s*\|\s*([^|]+)\s*\|/g)) {
      const company = match[1].trim().toLowerCase();
      const role = match[2].trim().toLowerCase();
      if (company && role && company !== 'company') {
        seen.add(`${company}::${role}`);
      }
    }
  }
  return seen;
}

// ── Reset ───────────────────────────────────────────────────────────

// Clears state for a fresh rescan: drops pending (unchecked) entries from
// pipeline.md and wipes scan-history.tsv back to its header. Processed (`- [x]`)
// lines are kept so already-evaluated jobs stay deduped and aren't re-added.
function resetScanState() {
  if (existsSync(PIPELINE_PATH)) {
    const cleaned = readFileSync(PIPELINE_PATH, 'utf-8')
      .split('\n')
      .filter(line => !/^\s*- \[ \] https?:\/\//.test(line))
      .join('\n');
    writeFileSync(PIPELINE_PATH, cleaned, 'utf-8');
  }
  writeFileSync(SCAN_HISTORY_PATH, 'url\tfirst_seen\tportal\ttitle\tcompany\tstatus\tlocation\n', 'utf-8');
  console.log('🧹 Reset: cleared pending pipeline entries + scan history');
}

// ── Pipeline writer ─────────────────────────────────────────────────

function appendToPipeline(offers, { note = '' } = {}) {
  if (offers.length === 0) return;
  // Optional trailing flag appended to each checkbox line (e.g. an "unverified"
  // marker). Kept AFTER the title so loadSeenUrls' URL regex is unaffected.
  const suffix = note ? `  ${note}` : '';

  // Create the pipeline file on first use so a fresh clone (where data/ is
  // gitignored and pipeline.md doesn't exist yet) doesn't crash with ENOENT.
  if (!existsSync(PIPELINE_PATH)) {
    writeFileSync(PIPELINE_PATH, '# Pipeline\n\n## Pendientes\n\n## Procesadas\n', 'utf-8');
  }

  let text = readFileSync(PIPELINE_PATH, 'utf-8');

  // Find "## Pendientes" section and append after it
  const marker = '## Pendientes';
  const idx = text.indexOf(marker);
  if (idx === -1) {
    // No Pendientes section — append at end before Procesadas
    const procIdx = text.indexOf('## Procesadas');
    const insertAt = procIdx === -1 ? text.length : procIdx;
    const block = `\n${marker}\n\n` + offers.map(o =>
      `- [ ] ${o.url} | ${o.company} | ${o.title}${suffix}`
    ).join('\n') + '\n\n';
    text = text.slice(0, insertAt) + block + text.slice(insertAt);
  } else {
    // Find the end of existing Pendientes content (next ## or end)
    const afterMarker = idx + marker.length;
    const nextSection = text.indexOf('\n## ', afterMarker);
    const insertAt = nextSection === -1 ? text.length : nextSection;

    const block = '\n' + offers.map(o =>
      `- [ ] ${o.url} | ${o.company} | ${o.title}${suffix}`
    ).join('\n') + '\n';
    text = text.slice(0, insertAt) + block + text.slice(insertAt);
  }

  writeFileSync(PIPELINE_PATH, text, 'utf-8');
}

function appendToScanHistory(offers, date, status = 'added') {
  // Ensure file + header exist. Location appended as 7th column for non-breaking
  // backward compat — older scan-history.tsv files with 6 columns still parse fine
  // since loadSeenUrls only reads column 0. `status` is parameterized so callers
  // can record verify outcomes (`skipped_expired`, etc.) without the legacy
  // `(expired)` suffix in `source`.
  if (!existsSync(SCAN_HISTORY_PATH)) {
    writeFileSync(SCAN_HISTORY_PATH, 'url\tfirst_seen\tportal\ttitle\tcompany\tstatus\tlocation\n', 'utf-8');
  }

  const lines = offers.map(o =>
    `${o.url}\t${date}\t${o.source}\t${o.title}\t${o.company}\t${status}\t${o.location || ''}`
  ).join('\n') + '\n';

  appendFileSync(SCAN_HISTORY_PATH, lines, 'utf-8');
}

// ── Parallel fetch with concurrency limit ───────────────────────────

async function parallelFetch(tasks, limit) {
  const results = [];
  let i = 0;

  async function next() {
    while (i < tasks.length) {
      const task = tasks[i++];
      results.push(await task());
    }
  }

  const workers = Array.from({ length: Math.min(limit, tasks.length) }, () => next());
  await Promise.all(workers);
  return results;
}

// ── Main ────────────────────────────────────────────────────────────

async function verifyOffers(offers) {
  // Dynamic imports keep the default zero-token path free of Playwright startup
  let chromium;
  let checkUrlLiveness;
  try {
    ({ chromium } = await import('playwright'));
    ({ checkUrlLiveness } = await import('./liveness-browser.mjs'));
  } catch (err) {
    throw new Error(
      `--verify requires Playwright with Chromium (run "npx playwright install chromium"): ${err.message}`,
      { cause: err },
    );
  }

  let browser;
  try {
    browser = await chromium.launch({ headless: true });
  } catch (err) {
    throw new Error(
      `--verify could not launch Chromium (run "npx playwright install chromium" or re-run without --verify): ${err.message}`,
      { cause: err },
    );
  }

  // Buckets:
  //   verified  → active pages and transient nav errors (retry next scan)
  //   expired   → classifier-confirmed dead postings (HTTP 4xx, redirect markers,
  //               body patterns, listing pages, insufficient content). ONLY these
  //               are dropped — a positive dead signal.
  //   unverified→ page loaded with real content but no recognizable Apply control.
  //               NOT dropped: a live posting whose apply control we simply failed
  //               to detect must never silently vanish (new offers are the whole
  //               point of a scan). Surfaced to pipeline.md flagged instead, so the
  //               user decides rather than the classifier deleting it.
  //   invalid   → up-front URL guard rejections (malformed / non-http / private)
  const verified = [];
  const expired = [];
  const unverified = [];
  const invalid = [];

  try {
    const page = await browser.newPage();
    // Sequential — project rule: never Playwright in parallel
    for (const offer of offers) {
      const { result, code, reason } = await checkUrlLiveness(page, offer.url);
      if (result === 'expired') {
        expired.push({ ...offer, reason });
        console.log(`  ❌ expired   ${offer.company} | ${offer.title} (${reason})`);
      } else if (result === 'uncertain' && GUARD_CODES.has(code)) {
        // Guard failures are permanent (not transient like a timeout) — record them
        // separately so they don't end up in pipeline.md but DO appear in scan-history
        // with a precise status, dedup-blocking them on subsequent scans.
        invalid.push({ ...offer, code, reason });
        console.log(`  ⛔ invalid   ${offer.company} | ${offer.title} (${reason})`);
      } else if (result === 'uncertain' && code === 'no_apply_control') {
        // Page loaded with real content but no recognizable Apply control. We do
        // NOT drop it — that would silently discard a possibly-live posting. Surface
        // it to pipeline.md flagged so the user can eyeball it. It still gets a
        // scan-history row (as `added`, written by the caller with verifiedOffers)
        // so it's dedup-tracked normally on future scans.
        unverified.push({ ...offer, reason });
        console.log(`  ⚠️ unverified ${offer.company} | ${offer.title} (${reason})`);
      } else {
        // 'active' or 'uncertain' due to navigation_error (transient — retry next scan)
        verified.push(offer);
        const icon = result === 'active' ? '✅' : '⚠️';
        console.log(`  ${icon} ${result.padEnd(9)} ${offer.company} | ${offer.title}`);
      }
    }
  } finally {
    await browser.close();
  }

  return { verified, expired, unverified, invalid };
}

// ── Staleness recheck (cheap, curl-only, no Playwright) ──────────────
//
// Re-verify the AGED tail of an existing snapshot and drop only postings with a
// POSITIVE dead signal. Unlike --verify (which Playwright-renders new offers),
// this is a plain GET + classifyLiveness over the raw HTML: the "no longer
// available / position filled / applications closed" banner that kills a job is
// almost always server-rendered text (proven on apply.ioi.dk), so a browser
// isn't needed. This makes it safe to run in the browserless CI board pipeline.
//
// CONSERVATIVE BY DESIGN — the mirror of the new-offer rule: only `result:
// 'expired'` removes a job. `active`, `uncertain` (SPA whose banner needs JS, a
// timeout, a soft 200) and any fetch error all KEEP the posting. We never delete
// a live job just because a cheap GET couldn't confirm it; a truly-dead one gets
// re-checked (and removed) on the next weekly pass.

const RECHECK_DEFAULTS = { minAgeDays: 45, concurrency: 6, timeoutMs: 10_000 };

// Fetch a URL's status + raw body WITHOUT throwing on 4xx (a 404/410 is itself a
// dead signal we want to classify, not an exception to swallow). Returns null on
// a network/timeout failure so the caller keeps the posting (transient ≠ dead).
async function fetchRawForRecheck(url, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: { 'user-agent': 'Mozilla/5.0 (compatible; career-ops/1.3)' },
      redirect: 'follow',
      signal: controller.signal,
    });
    const bodyText = await res.text().catch(() => '');
    return { status: res.status, finalUrl: res.url || url, bodyText };
  } catch {
    return null; // timeout / DNS / TLS — treat as "unknown", keep the job
  } finally {
    clearTimeout(timer);
  }
}

// Given the full snapshot, curl-recheck every job older than minAgeDays and
// return the subset confirmed expired (to be removed from the snapshot). Never
// throws; a per-URL failure just keeps that job.
async function recheckStaleSnapshot(jobs, opts = {}) {
  const { minAgeDays, concurrency, timeoutMs } = { ...RECHECK_DEFAULTS, ...opts };
  const cutoffMs = Date.now() - minAgeDays * 86_400_000;

  // Only the aged tail with a usable postedDate and http(s) URL is a candidate.
  const candidates = jobs.filter((j) => {
    if (!j || typeof j.url !== 'string' || !/^https?:\/\//i.test(j.url)) return false;
    const t = j.postedDate ? Date.parse(j.postedDate) : NaN;
    return Number.isFinite(t) && t < cutoffMs;
  });

  console.log(`Recheck: ${candidates.length} posting(s) older than ${minAgeDays}d (of ${jobs.length}) — curl-only, no Playwright.`);

  const expiredUrls = new Set();
  let checked = 0;
  const queue = candidates.slice();
  async function worker() {
    while (queue.length) {
      const job = queue.shift();
      const raw = await fetchRawForRecheck(job.url, timeoutMs);
      checked++;
      if (!raw) continue; // transient — keep
      const { result, reason } = classifyLiveness({
        status: raw.status,
        finalUrl: raw.finalUrl,
        bodyText: raw.bodyText,
        applyControls: [], // no JS render; rely on status/URL/body signals only
      });
      if (result === 'expired') {
        expiredUrls.add(job.url);
        console.log(`  ❌ expired   ${job.company} | ${job.title} (${reason})`);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, candidates.length) }, worker));

  console.log(`Recheck: ${checked} checked, ${expiredUrls.size} confirmed expired (removed from snapshot).`);
  return expiredUrls;
}

// Stable codes from liveness-browser's up-front URL guard. Routing dispatches
// on these codes (not on regex over reason strings) so wording can change
// without breaking the pipeline.
const GUARD_CODES = new Set(['invalid_url', 'unsupported_protocol', 'blocked_host']);

// guardStatusFor maps a guard code to the canonical scan-history status string.
function guardStatusFor(code) {
  if (code === 'blocked_host') return 'skipped_blocked_host';
  // invalid_url and unsupported_protocol both surface as malformed input
  return 'skipped_invalid_url';
}

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const verify = args.includes('--verify');
  const reset = args.includes('--reset');
  const noFilter = args.includes('--no-filter');
  // --recheck: after building the snapshot, curl-recheck its AGED tail and drop
  // only confirmed-expired postings (positive dead signal). Cheap, browserless,
  // safe for CI. Intended for a WEEKLY staleness pass, separate from the daily
  // board refresh. Age cutoff comes from portals.yml `recheck.min_age_days`.
  const recheck = args.includes('--recheck');
  // The PAID detail pass (a real per-job fetch: the aggregator boards fill
  // company/location from each posting page, rippling reads sponsorship) is ON by
  // default. --no-extra-fetch turns it off — the scan then relies only on the
  // FREE inline detail that list-carrying ATSes attach at no request cost (so
  // greenhouse/lever/ashby/… still surface sponsorship, the aggregators fall back
  // to their slug-derived basics). Use it to keep a run minimal or dodge a
  // throttling source.
  const extraFetch = !args.includes('--no-extra-fetch');
  const jsonIdx = args.indexOf('--json');
  const jsonPath = jsonIdx !== -1 ? args[jsonIdx + 1] : null;
  const companyFlag = args.indexOf('--company');
  const filterCompany = companyFlag !== -1 ? args[companyFlag + 1]?.toLowerCase() : null;
  // By default the scan exits non-zero when a whole provider goes dark to
  // throttling/blocking, so a CI gate refuses to publish a snapshot that's
  // silently missing a source. --no-fail-on-degraded keeps the warning but
  // forces a clean exit (e.g. local runs where you don't care).
  const failOnDegraded = !args.includes('--no-fail-on-degraded');
  // Per-company failure tally (departed-ATS detection). --health-in seeds the
  // previous state (the last published health.json, fetched from the live site
  // by CI); --health-out writes the updated state into the snapshot dir so it
  // redeploys with the board. A company is flagged after N consecutive failed
  // scans (default 10) and the board shows an alert. Local runs omit these flags
  // so residential throttling never pollutes the tally — see merge-health.mjs.
  const healthInIdx = args.indexOf('--health-in');
  const healthIn = healthInIdx !== -1 ? args[healthInIdx + 1] : null;
  const healthOutIdx = args.indexOf('--health-out');
  const healthOut = healthOutIdx !== -1 ? args[healthOutIdx + 1] : null;
  const healthThreshIdx = args.indexOf('--health-threshold');
  const healthThreshold = healthThreshIdx !== -1 ? Number(args[healthThreshIdx + 1]) || 10 : 10;

  // Fresh rescan: wipe pending pool + dedup memory before discovering. Skipped
  // on --dry-run so a preview never mutates state.
  if (reset && !dryRun) resetScanState();

  // 1. Load providers
  const providers = await loadProviders(PROVIDERS_DIR);
  if (providers.size === 0) {
    console.error('Error: no providers loaded from providers/');
    process.exit(1);
  }
  // Detail-phase enrichers (providers/enrichers/*). Loaded unconditionally — they
  // run over FREE inline detail every scan and over PAID fetchDetail results when
  // --extra-fetch is on (the default).
  const enrichers = await loadEnrichers(ENRICHERS_DIR);

  // 2. Load config. Targeting/filters come from portals.yml (personal,
  //    gitignored); fall back to the example so a fresh clone without a personal
  //    portals.yml still scans rather than failing.
  const cfgPath = existsSync(PORTALS_PATH) ? PORTALS_PATH
    : existsSync(PORTALS_EXAMPLE_PATH) ? PORTALS_EXAMPLE_PATH
    : null;
  const config = cfgPath ? (parseYaml(readFileSync(cfgPath, 'utf-8')) || {}) : {};

  // Companies come from studios.yml (tracked, shared). Back-compat: if there's
  // no studios.yml, read tracked_companies from the targeting config instead.
  let companies;
  let excludeCompanies;
  if (existsSync(STUDIOS_PATH)) {
    const studios = parseYaml(readFileSync(STUDIOS_PATH, 'utf-8')) || {};
    companies = studios.tracked_companies || [];
    excludeCompanies = studios.exclude_companies;
  } else {
    companies = config.tracked_companies || [];
    excludeCompanies = config.exclude_companies;
  }
  // Source-level employer blocklist. The aggregator boards (Hitmarker, Work With
  // Indies, Games Jobs Direct, Remote Game Jobs) are whole-industry feeds, so a
  // handful of non-game employers (ByteDance, NVIDIA, Aristocrat…) leak through
  // with hundreds of non-game corporate roles that no title filter reliably
  // catches. A match no longer DROPS the job: it sets `filtered: true`, which
  // flows into the snapshot (jobs.json) so the board's global filters-off
  // toggle can reveal it. The default board view and personal scans treat
  // flagged jobs as if they don't exist, so the clean feed is unchanged.
  // Independent of the personal targeting filter — it holds even under
  // --no-filter (the board's mode). Exact, case-insensitive name match only
  // (fail-safe: a mixed employer with some real game roles, e.g. Tencent, must
  // NOT be listed — let the title filter sort those). Gated to aggregator hosts
  // so it can never touch a curated single-studio feed.
  const isBlockedCompany = buildCompanyBlocklist(excludeCompanies);
  if (!companies.length) {
    console.error(`Error: no studios found. Add tracked_companies to ${STUDIOS_PATH} (or run onboarding).`);
    process.exit(1);
  }
  // Studio website map for the board: company name → careers_url. Lets each
  // studio label on the board link to its careers page. Keyed on normalized name
  // so it also resolves jobs surfaced via aggregators (whose `company` is the
  // real studio). Aggregator entries are skipped — their careers_url points at
  // the aggregator, not a studio.
  const AGG_HOSTS = DEFAULT_AGGREGATORS;
  // When an entry carries a job_url_template, its hosted ATS board is dead (that's
  // the whole reason for the template — see providers/ashby.mjs, Supercell). The
  // careers_url then 404s, so DON'T link the studio label to it. Derive the live
  // careers landing page from the template's literal prefix (everything before the
  // first {token}, cut back to the last path '/'): e.g.
  // "https://supercell.com/en/careers/{slug}/{id}/" → "https://supercell.com/en/careers/".
  const studioLandingUrl = (c) => {
    const tpl = typeof c.job_url_template === 'string' ? c.job_url_template.trim() : '';
    if (tpl) {
      const head = tpl.split('{')[0];
      const cut = head.slice(0, head.lastIndexOf('/') + 1) || head;
      try { new URL(cut); return cut; } catch { /* fall through to careers_url */ }
    }
    return c.careers_url;
  };
  const studioUrlByName = new Map();
  // Also register a parenthetical-stripped alias ("PlayStation (Sony Interactive)"
  // → "playstation") so a job whose company drops the suffix still resolves. Only
  // when the alias is unambiguous (no other studio strips to the same form).
  const aliasUrl = new Map();
  const aliasCount = new Map();
  for (const c of companies) {
    if (!c.name || !c.careers_url) continue;
    let host = '';
    try { host = new URL(c.careers_url).hostname.replace(/^www\./, '').toLowerCase(); } catch { continue; }
    if (AGG_HOSTS.some(a => host === a || host.endsWith('.' + a))) continue;
    const key = c.name.trim().toLowerCase();
    const landing = studioLandingUrl(c);
    if (!studioUrlByName.has(key)) studioUrlByName.set(key, landing);
    const alias = key.replace(/\s*\([^)]*\)\s*/g, ' ').trim();
    if (alias && alias !== key) {
      aliasCount.set(alias, (aliasCount.get(alias) || 0) + 1);
      if (!aliasUrl.has(alias)) aliasUrl.set(alias, landing);
    }
  }
  // Promote only unambiguous aliases that don't shadow an exact studio name.
  for (const [alias, n] of aliasCount) {
    if (n === 1 && !studioUrlByName.has(alias)) studioUrlByName.set(alias, aliasUrl.get(alias));
  }
  // Unified drop decision: dropTargeting(job) → 'title' | 'location' | 'company'
  // | null (keep). Supports three config shapes in priority order: the new
  // `targeting.groups` schema (shared with the board), the legacy flat
  // `targeting:` maps, and the oldest title_filter/location_filter blocks.
  let dropTargeting;
  if (noFilter) {
    // --no-filter: bypass ALL targeting. Stores the full superset of every
    // role/location/company. Used to feed the public static board, where
    // filtering + ranking happen client-side per visitor. Personal targeting
    // in portals.yml is ignored entirely for this run.
    dropTargeting = () => null;
  } else if (Array.isArray(config.targeting?.groups)) {
    const groups = config.targeting.groups;
    dropTargeting = (job) => groupDropReason(job, groups);
  } else if (config.targeting) {
    const tf = buildTargetingFilter(config.targeting);
    dropTargeting = (job) =>
      !tf.title(job.title) ? 'title'
      : !tf.location(job.location) ? 'location'
      : !tf.company(job.company) ? 'company'
      : null;
  } else {
    const titleFilter = buildTitleFilter(config.title_filter);
    const locationFilter = buildLocationFilter(config.location_filter);
    dropTargeting = (job) =>
      !titleFilter(job.title) ? 'title'
      : !locationFilter(job.location) ? 'location'
      : null; // legacy configs have no company filter
  }

  // 3. Resolve a provider for each enabled company
  const targets = [];
  let skippedCount = 0;
  const resolveErrors = [];
  for (const company of companies) {
    if (!company || typeof company !== 'object') continue;
    if (company.enabled === false) continue;
    if (typeof company.name !== 'string' || !company.name.trim()) {
      console.error(`⚠️  Skipping entry — missing or non-string 'name' field: ${JSON.stringify(company)}`);
      continue;
    }
    if (filterCompany && !company.name.toLowerCase().includes(filterCompany)) continue;
    const resolved = resolveProvider(company, providers);
    if (!resolved) { skippedCount++; continue; }
    if (resolved.error) { resolveErrors.push({ company: company.name, error: resolved.error }); continue; }
    targets.push({ ...company, _provider: resolved.provider });
  }

  const localParserCount = targets.filter(t => t._provider.id === 'local-parser').length;
  console.log(`Scanning ${targets.length} companies via providers (${localParserCount} local parser; ${skippedCount} skipped — no provider matched)`);
  if (dryRun) console.log('(dry run — no files will be written)\n');

  // 4. Load dedup sets
  const seenUrls = loadSeenUrls();
  const seenCompanyRoles = loadSeenCompanyRoles();

  // 5. Fetch from each target
  const date = new Date().toISOString().slice(0, 10);
  let totalFound = 0;
  let totalFilteredTitle = 0;
  let totalFilteredLocation = 0;
  let totalFilteredCompany = 0;
  // Jobs flagged `filtered: true` (employer blocklist, entry-level flag, or a
  // provider-level flag like rehm off-theme / GJD excluded sector). Kept in the
  // snapshot for the board's filters-off toggle, hidden everywhere else.
  let totalHidden = 0;
  let totalDupes = 0;
  let totalEnrichFailures = 0; // Phase-2 detail fetches that failed (detail lost, posting kept)
  let totalEnrichDropped = 0;  // Phase-2 detail proved the posting dead (omitted from the snapshot)
  const newOffers = [];
  // Full current snapshot for --json: every job that passes the filters,
  // deduped within this run only (independent of scan-history.tsv), so the
  // exported file is always the COMPLETE live set regardless of what prior
  // runs left in data/. Feeds the static board.
  const snapshot = [];
  // URL-keyed for filtered-flag reconciliation: targets run CONCURRENTLY, so
  // the same URL can arrive twice (e.g. via a scoped Hitmarker search AND the
  // flagged broad catch-all) in either order. If ANY copy is unflagged, the
  // job is a genuine in-scope hit — clear the flag on whichever copy landed
  // first instead of trusting arrival order.
  const snapByUrl = new Map();
  const errors = [...resolveErrors];
  // Per-provider health: how many companies we attempted vs how many returned
  // (a successful fetch, even with 0 jobs) vs how many we never saw because we
  // were throttled/blocked. A provider that goes fully dark to throttling is a
  // silent miss — the snapshot still looks "fine" on total count — so we track
  // it explicitly and shout about it in the summary (and exit non-zero so a CI
  // gate catches a whole source disappearing).
  const providerHealth = new Map();
  const health = (id) => {
    let h = providerHealth.get(id);
    if (!h) { h = { attempted: 0, ok: 0, throttled: 0, blocked: 0, other: 0 }; providerHealth.set(id, h); }
    return h;
  };

  // Per-company outcome for the failure tally: name -> { ok } | { ok:false, error, kind }.
  // ANY non-success counts as a failure (404 isn't guaranteed when a company
  // leaves an ATS); a reachable fetch (even 0 jobs) is a success that resets the
  // streak. Companies not attempted this run aren't recorded and carry forward.
  const companyOutcomes = new Map();

  const tasks = targets.map(company => async () => {
    let provider = company._provider;
    const ctx = makeHttpCtx();
    let sourceName = provider.id === 'local-parser' ? 'local-parser' : `${provider.id}-api`;
    try {
      let jobs;
      try {
        jobs = await provider.fetch(company, ctx);
      } catch (parserErr) {
        if (provider.id !== 'local-parser') throw parserErr;
        const fallback = resolveProvider(company, providers, { skipIds: ['local-parser'] });
        if (!fallback || fallback.error) throw parserErr;
        provider = fallback.provider;
        sourceName = `${provider.id}-api`;
        jobs = await provider.fetch(company, ctx);
        errors.push({
          company: company.name,
          error: `local parser failed, used API fallback: ${parserErr.message}`,
        });
      }
      if (!Array.isArray(jobs)) {
        throw new Error(`${provider.id}: fetch() did not return an array`);
      }

      // Phase 2 — optional per-job detail pass (enrichers + provider overlay/
      // postFetch). Failure-isolated: never drops a posting, only its detail.
      const enriched = await enrichJobs(jobs, provider, company, ctx, enrichers, { extraFetch });
      jobs = enriched.jobs;
      if (enriched.failures) totalEnrichFailures += enriched.failures;
      if (enriched.dropped) totalEnrichDropped += enriched.dropped;

      totalFound += jobs.length;

      for (const job of jobs) {
        // Built-in filter flags. A hit no longer drops the job — it marks it
        // `filtered: true` so it survives into the snapshot, where the board's
        // global filters-off toggle can reveal it. Three sources, same flag:
        // provider-level (rehm off-theme, GJD excluded sector — already set on
        // the job), entry-level `filtered: true` in studios.yml (broad
        // catch-all searches), and the employer blocklist below. The blocklist
        // stays gated to aggregator hosts: a curated studio feed's company IS
        // the studio, so it can never be collateral here.
        if (company.filtered === true) job.filtered = true;
        if (!job.filtered && isBlockedCompany(job.company)) {
          let host = '';
          try { host = new URL(job.url || '').hostname.replace(/^www\./, ''); } catch { /* keep '' */ }
          if (AGG_HOSTS.includes(host)) job.filtered = true;
        }
        // Flagged jobs skip personal targeting: they're hidden by default
        // everywhere, so scoring them would only skew the filter counters.
        if (!job.filtered) {
          const drop = dropTargeting(job);
          if (drop === 'title') { totalFilteredTitle++; continue; }
          if (drop === 'location') { totalFilteredLocation++; continue; }
          if (drop === 'company') { totalFilteredCompany++; continue; }
        }
        // Normalise work mode baked into the location text ("Berlin, Hybrid",
        // "United States, Remote", "Remote (US)"…). Fill workMode when the
        // provider had no structured value, and strip the token so the board's
        // work-mode badge doesn't duplicate it. Runs AFTER the targeting gate so
        // location-keyed filters still see the original string; a structured
        // workMode from the provider normally wins over the location-derived one.
        // EXCEPTION: when the location was PURELY a location-agnostic token
        // ("Any", "Any Location", "Anywhere") nothing is left after stripping, so
        // the derived 'anywhere' is authoritative geography and OVERRIDES a
        // provider default like onsite — otherwise a studio that tags such roles
        // OnSite (e.g. Larian) shows an onsite badge over an empty location.
        {
          const { location: cleanLoc, workMode: locMode } = splitLocationMode(job.location);
          job.location = cleanLoc;
          if (locMode === 'anywhere' && !cleanLoc) job.workMode = 'anywhere';
          else if (!job.workMode && locMode) job.workMode = locMode;
        }
        // Last-resort work mode: many postings tag the arrangement in the TITLE
        // ("Gameplay Engineer (Remote)", "QA Tester - Fully Remote", or a
        // pipe-delimited "… | Europe | Fully Remote" facet tail) and nowhere
        // else. Fill from the title only when nothing above resolved it — the
        // title is the least authoritative source, and the title text is left
        // untouched (it's the role name, not a badge to strip).
        if (!job.workMode) {
          const tMode = titleWorkMode(job.title);
          if (tMode) job.workMode = tMode;
        }
        // Snapshot collection happens BEFORE history dedup so jobs.json is the
        // full current set even when data/scan-history.tsv already lists these.
        if (jsonPath && job.url) {
          const prev = snapByUrl.get(job.url);
          if (prev) {
            // Same URL seen twice across concurrent targets. If either copy is
            // unflagged, the job is genuinely in scope — clear the stored flag.
            if (prev.filtered && !job.filtered) delete prev.filtered;
          } else {
            const companyUrl = studioUrlByName.get((job.company || '').trim().toLowerCase());
            const entry = {
              title: job.title,
              url: job.url,
              company: job.company,
              location: job.location || '',
              // Real application/destination URL when an aggregator exposed it
              // (e.g. Hitmarker's jobApplicationUrl). Lets snapshot dedup collapse
              // an aggregator mirror onto its direct twin by exact link identity
              // (Pass 0), and gives the board a direct apply link. Absent for
              // direct feeds (their `url` already IS the apply link) and for
              // aggregators that only route through a click. See dedupeSnapshot.
              ...(job.applyUrl ? { applyUrl: job.applyUrl } : {}),
              // Optional provider metadata — only set when known, so jobs.json
              // stays lean. postedDate is ISO-8601; workMode is the tri-state
              // remote/hybrid/onsite; department is a label; experienceLevel is a
              // source-taxonomy seniority label. See providers/_types.js.
              ...(companyUrl ? { companyUrl } : {}),
              ...(job.postedDate ? { postedDate: job.postedDate } : {}),
              ...(job.workMode ? { workMode: job.workMode } : {}),
              ...(job.department ? { department: job.department } : {}),
              ...(job.experienceLevel ? { experienceLevel: job.experienceLevel } : {}),
              // Visa-sponsorship stance from the detail-phase enricher (only when
              // the JD stated one): 'none' | 'offered'. See providers/enrichers/.
              ...(job.sponsorship ? { sponsorship: job.sponsorship } : {}),
              // Tags read out of the JD by the skills enricher. Written even when
              // EMPTY: `[]` says "we read the description and matched nothing",
              // which a skills group's catch-all may act on, while an ABSENT key
              // says "no description was ever available" and makes that group
              // abstain. See providers/enrichers/skills.mjs and rank.mjs fieldKnown.
              ...(Array.isArray(job.skills) ? { skills: job.skills } : {}),
              // Headline years-of-experience requirement read from the JD by the
              // experience enricher — a display-only chip (label + tooltip
              // sentence), never a filter. Absent when no description was
              // available or none was stated. See providers/enrichers/experience.mjs.
              ...(job.experience ? { experience: job.experience } : {}),
              // Built-in filter flag: hidden by default on the board and in
              // personal scans, revealed by the global filters-off toggle.
              ...(job.filtered ? { filtered: true } : {}),
            };
            snapByUrl.set(job.url, entry);
            snapshot.push(entry);
          }
        }
        // Flagged jobs are kept in the snapshot only; they never enter the
        // personal pipeline (newOffers) or history dedup.
        if (job.filtered) { totalHidden++; continue; }
        if (seenUrls.has(job.url)) {
          totalDupes++;
          continue;
        }
        const key = `${job.company.toLowerCase()}::${job.title.toLowerCase()}`;
        if (seenCompanyRoles.has(key)) {
          totalDupes++;
          continue;
        }
        // Mark as seen to avoid intra-scan dupes
        seenUrls.add(job.url);
        seenCompanyRoles.add(key);
        newOffers.push({ ...job, source: sourceName });
      }
      // A fetch that returned (even with 0 jobs) is a real signal, not a miss.
      const h = health(provider.id);
      h.attempted++; h.ok++;
      companyOutcomes.set(company.name, { ok: true });
    } catch (err) {
      const kind = classifyFetchError(err);
      const h = health(provider.id);
      h.attempted++;
      if (kind === 'throttled') h.throttled++;
      else if (kind === 'blocked') h.blocked++;
      else h.other++;
      errors.push({ company: company.name, error: err.message, kind, status: err.status });
      companyOutcomes.set(company.name, { ok: false, error: err.message, kind });
    }
  });

  await parallelFetch(tasks, CONCURRENCY);

  // 5.5. Optional liveness verification — drop only confirmed-expired postings.
  // A page that loads but whose Apply control we can't detect is NOT dropped;
  // it's surfaced to pipeline flagged (unverifiedOffers) so a live offer never
  // silently vanishes. Only `expired` (a positive dead signal) is removed.
  let verifiedOffers = newOffers;
  let expiredOffers = [];
  let unverifiedOffers = [];
  let invalidOffers = [];
  if (verify && newOffers.length > 0) {
    console.log(`\nVerifying liveness of ${newOffers.length} new offer(s) with Playwright (sequential)...`);
    const result = await verifyOffers(newOffers);
    verifiedOffers = result.verified;
    expiredOffers = result.expired;
    unverifiedOffers = result.unverified;
    invalidOffers = result.invalid;
  }

  // 6. Write results
  if (!dryRun && verifiedOffers.length > 0) {
    appendToPipeline(verifiedOffers);
    appendToScanHistory(verifiedOffers, date);
  }
  if (!dryRun && expiredOffers.length > 0) {
    appendToScanHistory(expiredOffers, date, 'skipped_expired');
  }
  // Pages that loaded but had no recognizable Apply control: surface to pipeline
  // flagged (never silently dropped — a live offer might just have unusual markup)
  // and record in scan-history as normal so they dedup-track on future scans.
  if (!dryRun && unverifiedOffers.length > 0) {
    appendToPipeline(unverifiedOffers, { note: '⚠️ unverified (no apply control found — check manually)' });
    appendToScanHistory(unverifiedOffers, date);
  }
  // Guard-rejected URLs (invalid / unsupported protocol / blocked host) are
  // recorded with a precise status so subsequent scans dedup-skip them via
  // loadSeenUrls, but they never reach pipeline.md.
  if (!dryRun && invalidOffers.length > 0) {
    // Group by code so the TSV reflects the actual reason category.
    const byStatus = new Map();
    for (const o of invalidOffers) {
      const status = guardStatusFor(o.code);
      if (!byStatus.has(status)) byStatus.set(status, []);
      byStatus.get(status).push(o);
    }
    for (const [status, group] of byStatus) {
      appendToScanHistory(group, date, status);
    }
  }

  // 6.5. Write the JSON snapshot (full current set) for the static board.
  // Independent of --dry-run: it never touches pipeline.md/scan-history.tsv,
  // so it's safe to generate a snapshot without mutating the personal pipeline.
  if (jsonPath) {
    // Collapse cross-source duplicates (same role mirrored across an aggregator
    // and a direct ATS). Config-driven and fail-safe: only multi-host groups are
    // touched, and it's disableable via `snapshot_dedup.enabled: false`.
    const dedupCfg = config.snapshot_dedup || {};
    let snapJobs = snapshot;
    if (dedupCfg.enabled !== false) {
      // Config aliases EXTEND the shipped defaults (not replace) so a user adding
      // one pair keeps the built-in high-confidence ones.
      const cfgAliases = dedupCfg.company_aliases || dedupCfg.companyAliases || [];
      const { jobs: deduped, collapsed, collapsedByLink, collapsedById, collapsedByHeuristic } = dedupeSnapshot(snapshot, {
        aggregators: dedupCfg.aggregators || DEFAULT_AGGREGATORS,
        lastResort: dedupCfg.last_resort || dedupCfg.lastResort || DEFAULT_LAST_RESORT,
        companyAliases: [...DEFAULT_COMPANY_ALIASES, ...(Array.isArray(cfgAliases) ? cfgAliases : [])],
      });
      snapJobs = deduped;
      if (collapsed > 0) {
        console.log(`Dedup: collapsed ${collapsed} duplicate(s) — ${collapsedByLink} by apply link, ${collapsedById} by posting ID, ${collapsedByHeuristic} aggregator mirror(s)`);
      }
    }
    // Optional weekly staleness recheck: curl-recheck the aged tail and drop only
    // confirmed-dead postings. Runs on the deduped snapshot so we never waste a
    // fetch on a row that dedup already collapsed.
    if (recheck) {
      const rc = config.recheck || {};
      const expiredUrls = await recheckStaleSnapshot(snapJobs, {
        ...(rc.min_age_days != null ? { minAgeDays: rc.min_age_days } : {}),
        ...(rc.concurrency != null ? { concurrency: rc.concurrency } : {}),
        ...(rc.timeout_ms != null ? { timeoutMs: rc.timeout_ms } : {}),
      });
      if (expiredUrls.size > 0) {
        snapJobs = snapJobs.filter((j) => !expiredUrls.has(j.url));
      }
    }
    const out = {
      generated: new Date().toISOString(),
      count: snapJobs.length,
      jobs: snapJobs,
    };
    mkdirSync(path.dirname(jsonPath) || '.', { recursive: true });
    writeFileSync(jsonPath, JSON.stringify(out));
    console.log(`Snapshot: ${snapJobs.length} jobs → ${jsonPath}`);

    // Project the group-schema targeting alongside the snapshot so the board
    // seeds its default filters from the SAME definition the scanner uses — no
    // second, hand-maintained copy. Only the new `groups:` schema is projected
    // (the board speaks groups); a legacy flat config emits nothing and the
    // board keeps its built-in fallback. Both jobs.json and targeting.json are
    // gitignored generated data, so this never clobbers anything committed; the
    // board's preferred personal seed (targeting.local.json) comes from
    // `npm run board:dev` and is left untouched here.
    if (Array.isArray(config.targeting?.groups)) {
      const targetingPath = path.join(path.dirname(jsonPath) || '.', 'targeting.json');
      writeFileSync(targetingPath, JSON.stringify({ groups: config.targeting.groups }));
      console.log(`Targeting: ${config.targeting.groups.length} groups → ${targetingPath}`);
    }
  }

  // 7. Print summary
  console.log(`\n${'━'.repeat(45)}`);
  console.log(`Portal Scan — ${date}`);
  console.log(`${'━'.repeat(45)}`);
  console.log(`Companies scanned:     ${targets.length}`);
  console.log(`Total jobs found:      ${totalFound}`);
  console.log(`Filtered by title:     ${totalFilteredTitle} removed`);
  console.log(`Filtered by location:  ${totalFilteredLocation} removed`);
  if (totalFilteredCompany > 0) {
    console.log(`Filtered by company:   ${totalFilteredCompany} removed`);
  }
  if (totalHidden > 0) {
    console.log(`Flagged (hidden):      ${totalHidden} kept in snapshot, hidden by default`);
  }
  console.log(`Duplicates:            ${totalDupes} skipped`);
  if (totalEnrichFailures > 0) {
    console.log(`Detail enrich misses:  ${totalEnrichFailures} (posting kept, detail skipped)`);
  }
  if (totalEnrichDropped > 0) {
    console.log(`Detail-proved dead:    ${totalEnrichDropped} (expired page, omitted from snapshot)`);
  }
  if (verify) {
    console.log(`Expired (verified):    ${expiredOffers.length} dropped`);
    console.log(`Unverified (surfaced): ${unverifiedOffers.length} flagged in pipeline`);
    console.log(`Invalid (guarded):     ${invalidOffers.length} dropped`);
  }
  console.log(`New offers added:      ${verifiedOffers.length}`);

  // Partition failures: throttles/blocks are "misses" (we never saw the jobs);
  // everything else is a plain error. Surface them separately so a rate-limit
  // wave can't hide inside a generic error list.
  const throttledErrors = errors.filter(e => e.kind === 'throttled' || e.kind === 'blocked');
  const otherErrors = errors.filter(e => e.kind !== 'throttled' && e.kind !== 'blocked');

  if (throttledErrors.length > 0) {
    console.log(`\n⚠ Throttled / blocked (${throttledErrors.length}) — these companies were NOT scanned:`);
    for (const e of throttledErrors) {
      const tag = e.kind === 'blocked' ? 'blocked' : 'throttled';
      console.log(`  ⚠ ${e.company} [${tag}${e.status ? ' ' + e.status : ''}]: ${e.error}`);
    }
  }

  if (otherErrors.length > 0) {
    console.log(`\nErrors (${otherErrors.length}):`);
    for (const e of otherErrors) {
      console.log(`  ✗ ${e.company}: ${e.error}`);
    }
  }

  // Publish gate: halt ONLY on a provider blackout — a whole source where every
  // attempt failed to throttling/blocking and ZERO jobs came back. That's the
  // broad, transient signature of an IP-level ban; we'd rather skip the publish
  // and keep the last-good board than ship one silently missing a whole source.
  //
  // A SINGLE company failing (404/403/network/…) does NOT halt — it can't be
  // told apart from "this company left its ATS" in one run, and halting on it
  // would freeze the board forever. Those failures feed the per-company tally
  // below instead, which flags a departure after N straight misses without ever
  // stopping the publish.
  const blackouts = [];
  for (const [id, h] of providerHealth) {
    const dark = h.throttled + h.blocked;
    if (h.ok === 0 && h.attempted >= 2 && dark === h.attempted) {
      blackouts.push({ id, ...h });
    }
  }
  if (blackouts.length > 0) {
    console.log(`\n${'═'.repeat(45)}`);
    console.log(`🚨 PROVIDER BLACKOUT — a whole source returned nothing:`);
    for (const b of blackouts) {
      console.log(`   ${b.id}: 0/${b.attempted} companies returned (${b.throttled} throttled, ${b.blocked} blocked)`);
    }
    console.log(`   Likely an IP-level rate-limit/ban. The snapshot is INCOMPLETE.`);
    console.log(`${'═'.repeat(45)}`);
    if (failOnDegraded) {
      process.exitCode = 1;
      console.log(`   Exiting non-zero so the publish is skipped (use --no-fail-on-degraded to override).`);
    }
  }

  // Per-company failure tally — fold this run's outcomes into the prior state
  // and write it back so the board can flag companies that have likely left
  // their ATS. Only runs when --health-out is given (i.e. the CI board scan).
  if (healthOut) {
    let prevHealth = null;
    if (healthIn && existsSync(healthIn)) {
      try { prevHealth = JSON.parse(readFileSync(healthIn, 'utf-8')); }
      catch { console.log(`\n⚠ Could not parse --health-in ${healthIn}; starting tally fresh.`); }
    }
    const outcomes = [...companyOutcomes].map(([name, o]) => ({ name, ...o }));
    // Studios that currently have a resolvable feed (ignoring this run's filter).
    // Passed so mergeHealth drops the stale streak of any studio that's been
    // unwired/removed from studios.yml — otherwise a removed studio's 10+ failure
    // record would carry forward forever and keep firing the departed-ATS banner.
    const trackedNames = companies
      .filter((c) => c && typeof c.name === 'string' && c.enabled !== false && resolveProvider(c, providers))
      .map((c) => c.name);
    const newHealth = mergeHealth(prevHealth, outcomes, { threshold: healthThreshold, tracked: trackedNames });
    mkdirSync(path.dirname(healthOut) || '.', { recursive: true });
    writeFileSync(healthOut, JSON.stringify(newHealth));
    const flagged = Object.entries(newHealth.companies)
      .filter(([, r]) => r.fails > 0)
      .sort((a, b) => b[1].fails - a[1].fails);
    console.log(`\nHealth tally → ${healthOut} (${flagged.length} compan${flagged.length === 1 ? 'y' : 'ies'} on a failure streak, alert at ${healthThreshold})`);
    for (const [name, r] of flagged.slice(0, 10)) {
      const mark = r.fails >= healthThreshold ? '🔴' : '  ';
      console.log(`  ${mark} ${name}: ${r.fails} straight (since ${r.since})${r.lastError ? ` — ${r.lastError.slice(0, 80)}` : ''}`);
    }
    if (newHealth.alerts.length > 0) {
      console.log(`\n🔴 DEPARTED-ATS ALERT (${newHealth.alerts.length}) — ${healthThreshold}+ straight failures, check studios.yml:`);
      console.log(`   ${newHealth.alerts.join(', ')}`);
    }
  }

  if (verifiedOffers.length > 0) {
    console.log('\nNew offers:');
    for (const o of verifiedOffers) {
      console.log(`  + ${o.company} | ${o.title} | ${o.location || 'N/A'}`);
    }
    if (dryRun) {
      console.log('\n(dry run — run without --dry-run to save results)');
    } else {
      console.log(`\nResults saved to ${PIPELINE_PATH} and ${SCAN_HISTORY_PATH}`);
    }
  }

  console.log(`\n→ Run /career-ops pipeline to evaluate new offers.`);
  console.log('→ Share results and get help: https://discord.gg/8pRpHETxa4');
}

// Only run main() when invoked directly (`node scan.mjs`), not when imported by tests.
// `|| ''` guards the case where Node is invoked without a script arg (e.g. `node -e`).
if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main().catch(err => {
    console.error('Fatal:', err.message);
    process.exit(1);
  });
}
