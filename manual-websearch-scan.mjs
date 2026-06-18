#!/usr/bin/env node

/**
 * Manual websearch/company-careers scraper for companies that scan.mjs does not
 * cover directly, especially disabled `scan_method: websearch` entries.
 *
 * This is intentionally artifact-first: it writes raw pages, extracted jobs,
 * shortlisted roles, detail previews, and liveness results under batch/scrape-audit.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import yaml from 'js-yaml';
import { chromium } from 'playwright';
import { buildLocationFilter, buildTitleFilter } from './scan.mjs';
import { checkUrlLivenessWithFallback, newLivenessPage } from './liveness-browser.mjs';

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

function parseArgs(argv) {
  const args = {};
  for (const arg of argv) {
    const m = arg.match(/^--([^=]+)(?:=(.*))?$/);
    if (!m) continue;
    args[m[1]] = m[2] ?? true;
  }
  return args;
}

function slug(s) {
  return String(s || 'scan').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'scan';
}

function todayIso() {
  return new Date().toISOString().slice(0, 10);
}

function cleanText(s) {
  return String(s || '').replace(/\s+/g, ' ').trim();
}

function uniqueBy(items, keyFn) {
  const out = [];
  const seen = new Set();
  for (const item of items) {
    const key = keyFn(item);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function loadExistingUrls(pipelinePath) {
  if (!existsSync(pipelinePath)) return new Set();
  const text = readFileSync(pipelinePath, 'utf8');
  return new Set([...text.matchAll(/https?:\/\/\S+/g)].map(m => m[0].replace(/[)>.,]+$/, '')));
}

function careerSearchUrls(company, query, maxPages) {
  const base = company.careers_url.replace(/\/$/, '');
  const enc = encodeURIComponent(query);
  const urls = [base];
  if (PHENOM_HOST_PATTERNS.some(re => re.test(base))) {
    for (let i = 0; i < maxPages; i++) {
      urls.push(`${base}/global/en/search-results?keywords=${enc}&from=${i * 10}&s=1`);
    }
    return urls;
  }
  for (let i = 0; i < maxPages; i++) {
    urls.push(`${base}?search=${enc}&from=${i * 10}`);
    urls.push(`${base}/search-results?keywords=${enc}&from=${i * 10}`);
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
    .replace(/\s*\|\s*.+$/, '');
}

function isLikelyJobLink(link) {
  const u = link.href || '';
  if (!/^https?:/i.test(u)) return false;
  if (/#/.test(u) && !/\/job\//i.test(u)) return false;
  if (/jointalentcommunity|jobcart|cookiesettings|privacy|sitemap|facebook|linkedin|twitter|youtube/i.test(u)) return false;
  return /\/job\/|\/jobs\/|jobid=|jobId=|requisition|workday|greenhouse|lever|ashby|recruit/i.test(u);
}

async function extractPage(page, company, searchUrl) {
  const record = { company: company.name, searchUrl, ok: false, finalUrl: '', title: '', candidates: [], error: null };
  try {
    await page.goto(searchUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
    await page.waitForTimeout(1000);
    record.ok = true;
    record.finalUrl = page.url();
    record.title = await page.title().catch(() => '');
    const links = await page.locator('a').evaluateAll(as => as.map(a => ({
      text: a.innerText || a.getAttribute('aria-label') || '',
      href: a.href,
    })));
    record.candidates = links
      .map(l => ({ text: cleanText(l.text), href: l.href }))
      .filter(isLikelyJobLink)
      .slice(0, 300);
  } catch (e) {
    record.error = e.message;
  }
  return record;
}

async function detailAndVerify(page, item, verify) {
  const detail = { ...item, liveness: null, detailTitle: '', location: '', bodyPreview: '', error: null };
  try {
    await page.goto(item.url, { waitUntil: 'domcontentloaded', timeout: 20000 });
    await page.waitForTimeout(1000);
    const bodyText = cleanText(await page.locator('body').innerText({ timeout: 7000 }));
    detail.bodyPreview = bodyText.slice(0, 2500);
    const extracted = await page.evaluate(() => {
      const meta = (selector) => document.querySelector(selector)?.getAttribute('content')?.trim() || '';
      let jsonLd = null;
      for (const script of Array.from(document.querySelectorAll('script[type="application/ld+json"]'))) {
        try {
          const parsed = JSON.parse(script.textContent || '{}');
          const arr = Array.isArray(parsed) ? parsed : [parsed];
          const job = arr.find(x => String(x?.['@type'] || '').toLowerCase() === 'jobposting');
          if (job) {
            jsonLd = {
              title: job.title || '',
              location: Array.isArray(job.jobLocation)
                ? job.jobLocation.map(l => l?.address?.addressLocality || l?.address?.addressRegion || l?.address?.addressCountry || '').filter(Boolean).join(' / ')
                : '',
            };
            break;
          }
        } catch {
          // ignore malformed page JSON-LD
        }
      }
      return {
        title: jsonLd?.title || meta('meta[property="og:title"]') || document.title || '',
        location: jsonLd?.location || '',
      };
    });
    detail.detailTitle = cleanText(extracted.title);
    detail.location = cleanText(extracted.location);
    if (verify) {
      detail.liveness = await checkUrlLivenessWithFallback(page, item.url, {});
    }
  } catch (e) {
    detail.error = e.message;
  }
  return detail;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const portalsPath = args.portals || 'portals.yml';
  const pipelinePath = args.pipeline || 'data/pipeline.md';
  const maxPages = Number(args['max-pages'] || 6);
  const detailLimit = Number(args['detail-limit'] || 80);
  const verify = args.verify === true || args.verify === 'true';
  const outputDir = args.out || path.join('batch', 'scrape-audit', `${todayIso()}-manual-websearch`);
  const companyFilter = args.company ? slug(args.company) : null;
  const extraTerms = String(args.terms || '').split('|').map(cleanText).filter(Boolean);

  mkdirSync(outputDir, { recursive: true });

  const config = yaml.load(readFileSync(portalsPath, 'utf8'));
  const companies = (config.tracked_companies || [])
    .filter(c => c.careers_url)
    .filter(c => args['disabled-websearch'] ? c.enabled === false && c.scan_method === 'websearch' : true)
    .filter(c => !companyFilter || slug(c.name).includes(companyFilter));
  const titleFilter = buildTitleFilter(config.title_filter);
  const locationFilter = buildLocationFilter(config.location_filter);
  const existingUrls = loadExistingUrls(pipelinePath);

  const executablePath = args['chrome-path'] || process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
  const browser = await chromium.launch({ headless: true, executablePath });
  const page = await browser.newPage({ viewport: { width: 1365, height: 900 } });
  const rawPages = [];

  for (const company of companies) {
    const urls = uniqueBy(queryTermsFor(company, extraTerms).flatMap(q => careerSearchUrls(company, q, maxPages)), x => x);
    for (const searchUrl of urls) {
      const record = await extractPage(page, company, searchUrl);
      rawPages.push(record);
      writeFileSync(path.join(outputDir, 'raw-pages.json'), JSON.stringify(rawPages, null, 2));
      console.log(`${company.name}: ${record.candidates.length} candidate link(s) from ${searchUrl}`);
    }
  }

  const candidates = [];
  for (const record of rawPages) {
    for (const c of record.candidates) {
      const url = c.href.replace(/[)>.,]+$/, '');
      const title = extractBestTitle(c);
      candidates.push({
        company: record.company,
        title,
        url,
        source: record.searchUrl,
        titlePass: titleFilter(title),
        duplicate: existingUrls.has(url),
        locationPass: locationFilter(`${title} ${url}`, { title }),
      });
    }
  }
  const uniqueCandidates = uniqueBy(candidates, x => x.url);
  writeFileSync(path.join(outputDir, 'candidates.json'), JSON.stringify(uniqueCandidates, null, 2));

  const initialShortlist = uniqueCandidates
    .filter(x => !x.duplicate)
    .filter(x => x.titlePass || locationFilter(x.source, { title: x.title }));
  writeFileSync(path.join(outputDir, 'shortlist-pre-detail.json'), JSON.stringify(initialShortlist, null, 2));

  const details = [];
  for (const item of initialShortlist.slice(0, detailLimit)) {
    const detail = await detailAndVerify(page, item, verify);
    details.push(detail);
    writeFileSync(path.join(outputDir, 'details.json'), JSON.stringify(details, null, 2));
    console.log(`detail: ${detail.liveness?.result || 'unverified'} ${item.company} | ${item.title}`);
  }
  await browser.close();

  const finalShortlist = details.filter(d => {
    const title = d.detailTitle || d.title;
    const location = d.location || d.bodyPreview.slice(0, 600);
    const live = !verify || d.liveness?.result === 'active' || d.liveness?.result === 'uncertain';
    return live && titleFilter(title) && locationFilter(location, { title });
  });
  writeFileSync(path.join(outputDir, 'shortlist.json'), JSON.stringify(finalShortlist, null, 2));
  writeFileSync(path.join(outputDir, 'summary.json'), JSON.stringify({
    companies: companies.length,
    rawPages: rawPages.length,
    candidates: uniqueCandidates.length,
    shortlistPreDetail: initialShortlist.length,
    detailed: details.length,
    shortlist: finalShortlist.length,
    outputDir,
  }, null, 2));

  console.log(JSON.stringify({
    companies: companies.length,
    rawPages: rawPages.length,
    candidates: uniqueCandidates.length,
    shortlistPreDetail: initialShortlist.length,
    detailed: details.length,
    shortlist: finalShortlist.length,
    outputDir,
  }, null, 2));
}

main().catch(e => {
  console.error(e);
  process.exit(1);
});
