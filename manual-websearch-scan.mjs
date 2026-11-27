#!/usr/bin/env node

/**
 * Artifact-first Playwright scraper for companies that need manual websearch,
 * especially disabled `scan_method: websearch` entries in portals.yml.
 *
 * The scanner is deliberately audit-heavy: every company gets a coverage row,
 * every candidate gets keep/reject reasons, and appends are gated by detail
 * extraction plus optional liveness verification.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as yaml from 'js-yaml';
import { chromium } from 'playwright';
import { buildLocationFilter, buildTitleFilter, persistScanOffers, PORTALS_PATH, PIPELINE_PATH, SCAN_HISTORY_PATH } from './scan.mjs';
import { getCareerOpsRoot, resolveTrackerPath } from './path-resolver.mjs';
import { pathIsInside } from './tracker-utils.mjs';
import { assertLiveDataWriteAllowed, isLiveDataRoot } from './lib/live-data-handoff.mjs';
import { localToday } from './lib/local-today.mjs';
import { isMainModule } from './lib/is-main-module.mjs';
import { annotateVerification, isGuardResult } from './local-scan-policy.mjs';
import { checkUrlLivenessWithFallback } from './liveness-browser.mjs';

const CODE_ROOT = path.dirname(fileURLToPath(import.meta.url));

const DEFAULT_QUERY_TERMS = [
  'Singapore APAC Remote',
  'diagnostics biomarker translational clinical',
  'clinical development medical affairs scientific affairs',
  'R&D product development portfolio program manager',
  'business development strategic partnerships innovation',
  'AI data strategy digital health precision medicine',
  'Senior Director Director Head VP Vice President',
];

const PHENOM_HOST_PATTERNS = [
  /jobs\.thermofisher\.com/i,
  /careers\.roche\.com/i,
  /jobs\.siemens-healthineers\.com/i,
  /jobs\.danaher\.com/i,
  /jobs\.cepheid\.com/i,
  /jobs\.leicabiosystems\.com/i,
  /jobs\.beckmancoulter\.com/i,
  /jobs\.agilent\.com/i,
  /jobs\.revvity\.com/i,
  /jobs\.bio-rad\.com/i,
];

const SOURCE_PATTERNS = [
  ['workday', /workdayjobs|myworkdayjobs|myworkdaysite/i],
  ['greenhouse', /greenhouse\.io|boards\.greenhouse/i],
  ['lever', /lever\.co/i],
  ['ashby', /ashbyhq\.com/i],
  ['smartrecruiters', /smartrecruiters\.com/i],
  ['successfactors', /successfactors\.(com|eu)|sapsf/i],
  ['icims', /icims\.com/i],
  ['hibob', /hibob\.com/i],
  ['phenom', /\/search-results|phenompeople|jobs\./i],
];

const JOB_SOURCE_RE =
  /workdayjobs|myworkdayjobs|myworkdaysite|greenhouse\.io|boards\.greenhouse|lever\.co|ashbyhq\.com|smartrecruiters\.com|successfactors|icims\.com|hibob\.com|\/join\/roles|\/careers\/jobs|\/jobs\/search|\/open-positions|\/positions/i;

const BAD_LINK_RE =
  /jointalentcommunity|jobcart|cookiesettings|cookie|privacy|sitemap|facebook|linkedin|twitter|youtube|instagram|glassdoor|mailto:|tel:|login|sign[-_]?in|alert|savedjob|job-alert|talent-community|share=/i;

const BOARD_ONLY_RE =
  /\/search-results(?:[/?#]|$)|\/jobs\/search(?:[/?#]|$)|\/careers?(?:[/?#]|$)|\/join\/roles(?:[/?#]|$)|\/open-positions(?:[/?#]|$)|\/positions(?:[/?#]|$)|[?&](search|keyword|keywords|q)=/i;

const REAL_POSTING_RE =
  /\/job\/|\/jobs\/[^/?#]+|\/careers\/[^/?#]+\/[^/?#]+|\/career\/[^/?#]+|\/jobdetail|jobid=|jobId=|gh_jid=|requisition|reqid|posting|\/job-posting\/|\/recruiting\/.+\/job\//i;

const APAC_RE =
  /singapore|apac|asia pacific|asia-pacific|asia\/pacific|southeast asia|south east asia|asean|hong kong|japan|korea|china|taiwan|india|australia|new zealand/i;

const GENERIC_REMOTE_RE =
  /\b(remote|global|worldwide|work from anywhere|distributed)\b/i;

const US_EU_RE =
  /united states|\busa\b|\bus\b|california|new york|boston|massachusetts|san francisco|seattle|europe|emea|germany|france|switzerland|netherlands|belgium|denmark|ireland|united kingdom|\buk\b|london/i;

function parseArgs(argv) {
  const args = {};
  for (const arg of argv) {
    const m = arg.match(/^--([^=]+)(?:=(.*))?$/);
    if (!m) continue;
    args[m[1]] = m[2] ?? true;
  }
  return args;
}

function numberArg(args, key, fallback) {
  const n = Number(args[key] ?? fallback);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function boolArg(args, key, fallback = false) {
  if (!(key in args)) return fallback;
  return args[key] === true || String(args[key]).toLowerCase() === 'true';
}

function slug(s) {
  return String(s || 'scan').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'scan';
}

function todayIso() {
  return localToday();
}

function cleanText(s) {
  return String(s || '').replace(/\s+/g, ' ').trim();
}

function uniqueBy(items, keyFn) {
  const out = [];
  const seen = new Set();
  for (const item of items) {
    const key = keyFn(item);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function normalizeUrl(url) {
  const cleaned = String(url || '').replace(/[)>.,\]]+$/, '');
  try {
    const parsed = new URL(cleaned);
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return cleaned;
  }
}

function loadDotEnv(envPath = '.env') {
  if (!existsSync(envPath)) return;
  for (const line of readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
    if (key && process.env[key] == null) process.env[key] = value;
  }
}

function findChromiumExecutable(browsersPath) {
  if (!browsersPath || !existsSync(browsersPath)) return null;
  const candidates = [];
  for (const entry of readdirSync(browsersPath, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith('chromium-')) continue;
    candidates.push(path.join(browsersPath, entry.name, 'chrome-win64', 'chrome.exe'));
  }
  return candidates.filter(existsSync).sort().at(-1) || null;
}

function loadExistingUrls(pipelinePath) {
  if (!existsSync(pipelinePath)) return new Set();
  const text = readFileSync(pipelinePath, 'utf8');
  return new Set([...text.matchAll(/https?:\/\/\S+/g)].map(m => normalizeUrl(m[0])));
}

function detectSourceType(url) {
  for (const [name, re] of SOURCE_PATTERNS) {
    if (re.test(url)) return name;
  }
  return 'corporate';
}

function careerSearchUrls(company, query, maxPages) {
  const base = company.careers_url.replace(/\/$/, '');
  const enc = encodeURIComponent(query);
  const urls = [base];
  const sourceType = detectSourceType(base);

  if (sourceType === 'phenom' || PHENOM_HOST_PATTERNS.some(re => re.test(base))) {
    for (const locale of ['global/en', 'us/en', 'en']) {
      for (let i = 0; i < maxPages; i++) {
        urls.push(`${base}/${locale}/search-results?keywords=${enc}&from=${i * 10}&s=1`);
      }
    }
    return urls;
  }

  for (let i = 0; i < maxPages; i++) {
    urls.push(`${base}?search=${enc}&from=${i * 10}`);
    urls.push(`${base}?keyword=${enc}&from=${i * 10}`);
    urls.push(`${base}/search-results?keywords=${enc}&from=${i * 10}`);
    urls.push(`${base}/jobs/search?query=${enc}&page=${i + 1}`);
  }
  return urls;
}

function queryTermsFor(company, extraTerms = []) {
  const fromScanQuery = cleanText(company.scan_query || '')
    .replace(/site:\S+/gi, '')
    .replace(/\bOR\b/gi, ' ')
    .replace(/[()']/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return uniqueBy([
    fromScanQuery,
    ...DEFAULT_QUERY_TERMS,
    ...extraTerms,
  ].filter(Boolean), x => x.toLowerCase());
}

function extractBestTitle(link) {
  return cleanText(link.text)
    .replace(/^Apply Now\s+/i, '')
    .replace(/\s*\|\s*.+$/, '')
    .replace(/^View job\s+/i, '');
}

function looksLikeSourceLink(link) {
  const u = link.href || '';
  if (!/^https?:/i.test(u)) return false;
  if (BAD_LINK_RE.test(u)) return false;
  return JOB_SOURCE_RE.test(u);
}

function isRealPostingUrl(url) {
  const u = normalizeUrl(url);
  if (!/^https?:/i.test(u)) return false;
  if (BAD_LINK_RE.test(u)) return false;
  if (/#/.test(u) && !/\/job\//i.test(u)) return false;
  if (BOARD_ONLY_RE.test(u)) return false;
  return REAL_POSTING_RE.test(u);
}

function isLikelyJobLink(link) {
  const u = link.href || '';
  if (!/^https?:/i.test(u)) return false;
  if (BAD_LINK_RE.test(u)) return false;
  return looksLikeSourceLink(link) || isRealPostingUrl(u);
}

function discoverLinkedSources(record, followLimit) {
  const sources = [];
  for (const link of record.links || []) {
    const url = normalizeUrl(link.href);
    if (!looksLikeSourceLink({ ...link, href: url })) continue;
    if (isRealPostingUrl(url)) continue;
    if (url === normalizeUrl(record.searchUrl) || url === normalizeUrl(record.finalUrl)) continue;
    sources.push({
      company: record.company,
      url,
      text: cleanText(link.text),
      source: record.searchUrl,
      sourceType: detectSourceType(url),
    });
  }
  return uniqueBy(sources, x => x.url).slice(0, followLimit);
}

export function classifyCandidate(candidate, config, titleFilter, locationFilter, existingUrls) {
  const title = candidate.title || '';
  const haystack = cleanText([
    title,
    candidate.url,
    candidate.source,
    candidate.location,
    candidate.bodyPreview?.slice(0, 800),
  ].filter(Boolean).join(' '));
  const titlePass = titleFilter(title);
  const locationPass = locationFilter(candidate.location || '', candidate.url, title);
  const duplicate = existingUrls.has(candidate.url);
  const realPosting = isRealPostingUrl(candidate.url);
  const reasons = [];
  const rejectReasons = [];

  let policyBucket = 'manual_review';
  if (APAC_RE.test(haystack)) policyBucket = 'apac_singapore';
  else if (GENERIC_REMOTE_RE.test(haystack) && !US_EU_RE.test(haystack)) policyBucket = 'generic_remote';
  else if (US_EU_RE.test(haystack) && locationPass) policyBucket = 'exceptional_us_eu';
  else if (!locationPass) policyBucket = 'location_rejected';

  if (titlePass) reasons.push('title_policy_match');
  else rejectReasons.push('title_policy_miss');
  if (locationPass) reasons.push(`location_policy_${policyBucket}`);
  else rejectReasons.push('location_needs_detail_confirmation');
  if (realPosting) reasons.push('real_posting_url');
  else rejectReasons.push('not_real_posting_url');
  if (duplicate) rejectReasons.push('duplicate_existing_url');

  const sourceNeedsDetail = detectSourceType(candidate.url) !== 'corporate';
  const keep =
    !duplicate &&
    realPosting &&
    (titlePass || sourceNeedsDetail || policyBucket === 'manual_review');

  return {
    ...candidate,
    titlePass,
    locationPass,
    duplicate,
    realPosting,
    policyBucket,
    keep,
    bucket: keep ? 'needs_detail' : 'reject',
    reasons,
    rejectReasons,
    sourceType: candidate.sourceType || detectSourceType(candidate.url),
  };
}

export function finalPolicyPass(detail, titleFilter, locationFilter) {
  const title = detail.detailTitle || detail.title;
  const location = cleanText(detail.location || '');
  const live = !isGuardResult(detail.liveness) && detail.liveness?.result !== 'expired';
  const titlePass = titleFilter(title);
  const locationPass = locationFilter(location, detail.url, title);
  return {
    ...annotateVerification(detail, detail.liveness || { result: 'uncertain', code: detail.error ? 'extraction_failed' : 'not_checked', reason: detail.error || 'Posting has not been verified' }),
    finalTitle: title,
    finalLocationPass: locationPass,
    finalTitlePass: titlePass,
    finalLivePass: live,
    finalKeep: live && titlePass && locationPass,
  };
}


export async function extractPage(page, company, searchUrl) {
  const record = {
    company: company.name,
    searchUrl,
    sourceType: detectSourceType(searchUrl),
    ok: false,
    finalUrl: '',
    title: '',
    links: [],
    candidates: [],
    error: null,
  };
  try {
    const checked = await checkUrlLivenessWithFallback(page, searchUrl, {});
    if (isGuardResult(checked)) throw new Error(checked.reason);
    await page.waitForTimeout(1200);
    record.ok = true;
    record.finalUrl = page.url();
    record.title = await page.title().catch(() => '');
    const links = await page.locator('a').evaluateAll(as => as.map(a => ({
      text: a.innerText || a.getAttribute('aria-label') || a.getAttribute('title') || '',
      href: a.href,
    })));
    record.links = links.map(l => ({ text: cleanText(l.text), href: normalizeUrl(l.href) })).filter(l => l.href);
    record.candidates = record.links
      .filter(isLikelyJobLink)
      .slice(0, 500);
  } catch (e) {
    record.error = e.message;
  }
  return record;
}

export async function detailAndVerify(page, item, verify) {
  const detail = { ...item, liveness: null, detailTitle: '', location: '', bodyPreview: '', error: null };
  try {
    // The shared checker guards initial URLs, DNS and redirected requests before navigation.
    const checked = await checkUrlLivenessWithFallback(page, item.url, {});
    detail.liveness = checked;
    if (isGuardResult(checked)) return detail;
    await page.waitForTimeout(1200);
    const bodyText = cleanText(await page.locator('body').innerText({ timeout: 8000 }));
    detail.bodyPreview = bodyText.slice(0, 3500);
    const extracted = await page.evaluate(() => {
      const meta = (selector) => document.querySelector(selector)?.getAttribute('content')?.trim() || '';
      let jsonLd = null;
      for (const script of Array.from(document.querySelectorAll('script[type="application/ld+json"]'))) {
        try {
          const parsed = JSON.parse(script.textContent || '{}');
          const arr = Array.isArray(parsed) ? parsed : [parsed];
          const flattened = arr.flatMap(x => Array.isArray(x?.['@graph']) ? x['@graph'] : [x]);
          const job = flattened.find(x => String(x?.['@type'] || '').toLowerCase() === 'jobposting');
          if (job) {
            const locations = Array.isArray(job.jobLocation) ? job.jobLocation : [job.jobLocation].filter(Boolean);
            jsonLd = {
              title: job.title || '',
              location: locations.map(l => {
                const a = l?.address || {};
                return [a.addressLocality, a.addressRegion, a.addressCountry].filter(Boolean).join(', ');
              }).filter(Boolean).join(' / '),
            };
            break;
          }
        } catch {
          // Ignore malformed page JSON-LD.
        }
      }
      const heading = document.querySelector('h1')?.textContent?.trim() || '';
      return {
        title: jsonLd?.title || heading || meta('meta[property="og:title"]') || document.title || '',
        location: jsonLd?.location || '',
      };
    });
    detail.detailTitle = cleanText(extracted.title);
    detail.location = cleanText(extracted.location);
    if (!verify && checked.result !== 'expired') {
      detail.liveness = { result: 'uncertain', code: 'not_checked', reason: 'Verification was not requested; retained for review' };
    }
  } catch (e) {
    detail.error = e.message;
  }
  return detail;
}

function updateCoverage(coverage, companyName, patch) {
  const row = coverage.get(companyName);
  const priorSourceTypes = row.sourceTypes || [];
  const priorWarnings = row.warnings || [];
  Object.assign(row, patch);
  if (patch.sourceTypes) row.sourceTypes = [...new Set([...priorSourceTypes, ...patch.sourceTypes])];
  if (patch.warnings) row.warnings = [...new Set([...priorWarnings, ...patch.warnings])];
}

function buildCoverageWarnings(row) {
  const warnings = [];
  if (row.pagesAttempted === 0) warnings.push('not_attempted');
  if (row.pageErrors > 0) warnings.push('page_errors');
  if (row.pagesOk > 0 && row.realPostings === 0 && row.linksSeen > 20) warnings.push('nav_noise_high_no_real_postings');
  if (row.pagesOk > 0 && row.realPostings > 0 && row.shortlistPreDetail === 0) warnings.push('real_postings_filtered_out');
  if (row.pagesOk > 0 && row.shortlist === 0) warnings.push('low_yield_requires_review');
  return warnings;
}

async function main() {
  const initialRoot = getCareerOpsRoot();
  loadDotEnv(path.join(isLiveDataRoot(initialRoot) ? CODE_ROOT : initialRoot, '.env'));
  const args = parseArgs(process.argv.slice(2));
  const dataRoot = getCareerOpsRoot();
  const live = isLiveDataRoot(dataRoot);
  const date = localToday();
  const portalsPath = path.resolve(args.portals || PORTALS_PATH);
  const pipelinePath = path.resolve(args.pipeline || PIPELINE_PATH);
  const scanHistoryPath = path.resolve(args.history || SCAN_HISTORY_PATH);
  const maxPages = numberArg(args, 'max-pages', 6);
  const followLimit = numberArg(args, 'follow-limit', 12);
  const detailLimit = numberArg(args, 'detail-limit', 120);
  const verify = boolArg(args, 'verify', false);
  const append = boolArg(args, 'append', false);
  const auditRoot = process.env.CAREER_OPS_SCAN_AUDIT_DIR
    || path.join(live ? CODE_ROOT : dataRoot, 'batch', 'scrape-audit');
  const outputDir = path.resolve(args.out || path.join(auditRoot, `${todayIso()}-manual-websearch`));
  if (append && !verify) throw new Error('--append requires --verify; unconfirmed results will remain labeled for review');
  if (append) {
    assertLiveDataWriteAllowed(dataRoot, {
      targets: [pipelinePath, scanHistoryPath],
      trackerPath: resolveTrackerPath(dataRoot),
    });
  }
  if (live) {
    let ancestor = outputDir;
    while (!existsSync(ancestor) && path.dirname(ancestor) !== ancestor) {
      ancestor = path.dirname(ancestor);
    }
    const canonicalOutput = path.resolve(realpathSync(ancestor), path.relative(ancestor, outputDir));
    if (pathIsInside(outputDir, dataRoot) || pathIsInside(canonicalOutput, realpathSync(dataRoot))) {
      throw new Error('Keep manual scan audit output outside the live data root. Choose a local --out or CAREER_OPS_SCAN_AUDIT_DIR.');
    }
  }
  const companyFilter = args.company ? slug(args.company) : null;
  const start = numberArg(args, 'start', 0);
  const count = args.count == null ? null : numberArg(args, 'count', 0);
  const extraTerms = String(args.terms || '').split('|').map(cleanText).filter(Boolean);

  mkdirSync(outputDir, { recursive: true });

  const config = yaml.load(readFileSync(portalsPath, 'utf8'));
  let companies = (config.tracked_companies || [])
    .filter(c => c.careers_url)
    .filter(c => args['disabled-websearch'] ? c.enabled === false && c.scan_method === 'websearch' : true)
    .filter(c => !companyFilter || slug(c.name).includes(companyFilter));
  if (start > 0 || count != null) companies = companies.slice(start, count == null ? undefined : start + count);

  const titleFilter = buildTitleFilter(config.title_filter);
  const locationFilter = buildLocationFilter(config.location_filter);
  // Reconcile any previous interrupted write before dedup/filtering.
  if (append) await persistScanOffers([], date, { pipelinePath, scanHistoryPath });
  const existingUrls = loadExistingUrls(pipelinePath);
  const launchOptions = { headless: true };
  const override = args['chrome-path'] || process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  if (override) {
    launchOptions.executablePath = override;
  } else if (process.platform === 'win32' && !existsSync(chromium.executablePath())) {
    // Preserve support for older Windows installs without the matching bundled browser.
    const chrome = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
    const fallback = findChromiumExecutable(process.env.PLAYWRIGHT_BROWSERS_PATH);
    if (fallback || existsSync(chrome)) launchOptions.executablePath = fallback || chrome;
  }

  const coverage = new Map(companies.map(c => [c.name, {
    company: c.name,
    status: 'pending',
    sourceTypes: [],
    pagesAttempted: 0,
    pagesOk: 0,
    pageErrors: 0,
    linksSeen: 0,
    candidates: 0,
    realPostings: 0,
    shortlistPreDetail: 0,
    detailed: 0,
    shortlist: 0,
    appended: 0,
    warnings: [],
  }]));

  const browser = await chromium.launch(launchOptions);
  const page = await browser.newPage({ viewport: { width: 1365, height: 900 } });
  const rawPages = [];
  const discoveredSources = [];

  for (const company of companies) {
    const initialUrls = uniqueBy(queryTermsFor(company, extraTerms).flatMap(q => careerSearchUrls(company, q, maxPages)), x => x);
    const pending = [...initialUrls.map(url => ({ url, discovered: false }))];
    const seenPages = new Set();

    while (pending.length > 0) {
      const { url: searchUrl, discovered } = pending.shift();
      if (seenPages.has(searchUrl)) continue;
      seenPages.add(searchUrl);

      updateCoverage(coverage, company.name, { pagesAttempted: coverage.get(company.name).pagesAttempted + 1 });
      const record = await extractPage(page, company, searchUrl);
      rawPages.push(record);
      const pageWarnings = record.error ? ['page_errors'] : [];
      updateCoverage(coverage, company.name, {
        status: 'partial',
        pagesOk: coverage.get(company.name).pagesOk + (record.ok ? 1 : 0),
        pageErrors: coverage.get(company.name).pageErrors + (record.error ? 1 : 0),
        linksSeen: coverage.get(company.name).linksSeen + (record.links?.length || 0),
        candidates: coverage.get(company.name).candidates + (record.candidates?.length || 0),
        sourceTypes: [record.sourceType],
        warnings: pageWarnings,
      });
      writeFileSync(path.join(outputDir, 'raw-pages.json'), JSON.stringify(rawPages, null, 2));

      const linkedSources = discovered ? [] : discoverLinkedSources(record, followLimit);
      discoveredSources.push(...linkedSources);
      writeFileSync(path.join(outputDir, 'sources.json'), JSON.stringify(uniqueBy(discoveredSources, x => x.url), null, 2));
      for (const source of linkedSources) {
        if (!seenPages.has(source.url)) pending.push({ url: source.url, discovered: true });
      }

      console.log(`${company.name}: ${record.candidates.length} candidate link(s), ${linkedSources.length} source(s) from ${searchUrl}`);
    }

    updateCoverage(coverage, company.name, { status: 'completed' });
    writeFileSync(path.join(outputDir, 'coverage.json'), JSON.stringify([...coverage.values()], null, 2));
  }

  const candidates = [];
  for (const record of rawPages) {
    for (const c of record.candidates) {
      const url = normalizeUrl(c.href);
      const title = extractBestTitle(c);
      candidates.push({
        company: record.company,
        title,
        url,
        source: record.searchUrl,
        sourceType: detectSourceType(url),
      });
    }
  }
  const uniqueCandidates = uniqueBy(candidates, x => x.url);
  const classifiedCandidates = uniqueCandidates.map(c => classifyCandidate(c, config, titleFilter, locationFilter, existingUrls));
  writeFileSync(path.join(outputDir, 'candidates.json'), JSON.stringify(classifiedCandidates, null, 2));
  writeFileSync(path.join(outputDir, 'raw-candidates.json'), JSON.stringify(uniqueCandidates, null, 2));

  const initialShortlist = classifiedCandidates.filter(x => x.keep);
  const rejectedCandidates = classifiedCandidates.filter(x => !x.keep);
  writeFileSync(path.join(outputDir, 'shortlist-pre-detail.json'), JSON.stringify(initialShortlist, null, 2));
  writeFileSync(path.join(outputDir, 'filtered-candidates.json'), JSON.stringify(rejectedCandidates, null, 2));

  for (const row of coverage.values()) {
    const companyCandidates = classifiedCandidates.filter(c => c.company === row.company);
    row.realPostings = companyCandidates.filter(c => c.realPosting).length;
    row.shortlistPreDetail = companyCandidates.filter(c => c.keep).length;
  }

  const details = [];
  for (const item of initialShortlist.slice(0, detailLimit)) {
    const detail = await detailAndVerify(page, item, verify);
    const finalDetail = finalPolicyPass(detail, titleFilter, locationFilter);
    details.push(finalDetail);
    writeFileSync(path.join(outputDir, 'details.json'), JSON.stringify(details, null, 2));
    console.log(`detail: ${finalDetail.liveness?.result || 'unverified'} ${item.company} | ${finalDetail.finalTitle || item.title}`);
  }
  await browser.close();

  const finalShortlist = details.filter(d => d.finalKeep);
  writeFileSync(path.join(outputDir, 'shortlist.json'), JSON.stringify(finalShortlist, null, 2));
  writeFileSync(path.join(outputDir, 'verified-shortlist.json'), JSON.stringify(finalShortlist.filter(o => o.verification.state === 'active'), null, 2));
  writeFileSync(path.join(outputDir, 'unconfirmed-shortlist.json'), JSON.stringify(finalShortlist.filter(o => o.verification.state === 'unconfirmed'), null, 2));

  let appended = [];
  if (append) {
    appended = await persistScanOffers(finalShortlist.map(o => ({ ...o, title: o.finalTitle || o.title, source: 'manual-websearch' })), date, { pipelinePath, scanHistoryPath });
    writeFileSync(path.join(outputDir, 'append-summary.json'), JSON.stringify({
      pipelinePath,
      requested: finalShortlist.length,
      appended: appended.length,
      skippedDuplicates: finalShortlist.length - appended.length,
      appendedUrls: appended.map(o => o.url),
    }, null, 2));
  }

  for (const row of coverage.values()) {
    const companyDetails = details.filter(d => d.company === row.company);
    row.detailed = companyDetails.length;
    row.shortlist = companyDetails.filter(d => d.finalKeep).length;
    row.appended = appended.filter(d => d.company === row.company).length;
    row.warnings = [...new Set([...row.warnings, ...buildCoverageWarnings(row)])];
    if (row.pageErrors > 0 && row.pagesOk === 0) row.status = 'failed';
  }
  writeFileSync(path.join(outputDir, 'coverage.json'), JSON.stringify([...coverage.values()], null, 2));

  const summary = {
    companies: companies.length,
    rawPages: rawPages.length,
    discoveredSources: uniqueBy(discoveredSources, x => x.url).length,
    candidates: uniqueCandidates.length,
    realPostings: classifiedCandidates.filter(c => c.realPosting).length,
    rejected: rejectedCandidates.length,
    shortlistPreDetail: initialShortlist.length,
    detailed: details.length,
    shortlist: finalShortlist.length,
    appended: appended.length,
    warnings: [...coverage.values()].flatMap(r => r.warnings.map(w => `${r.company}: ${w}`)),
    outputDir,
  };
  writeFileSync(path.join(outputDir, 'summary.json'), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary, null, 2));
}

if (isMainModule(import.meta.url)) main().catch(e => {
  console.error(e);
  process.exit(1);
});
