// Exercise the actual built SSR route with an ephemeral test issuer and no network access.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { experimental_AstroContainer as Container } from 'astro/container';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { page as analyticsPage } from '../dist/_worker.js/pages/admin/analytics.astro.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const screenshots = await mkdtemp(join(tmpdir(), 'hydroxy-analytics-'));
const assets = new URL('../dist/_astro/', import.meta.url);
const styles = (await readdir(assets)).filter(name => name.endsWith('.css'))
  .map(name => '<link rel="stylesheet" href="/_astro/' + name + '">').join('');
const container = await Container.create();
const { privateKey, publicKey } = await generateKeyPair('RS256');
const sign = email => new SignJWT({ email }).setProtectedHeader({ alg: 'RS256' })
  .setAudience('test').setExpirationTime('5m').sign(privateKey);
const bearer = await sign('owner@example.invalid');
let mode = 'normal';
let queries = 0;
const env = {
  CF_ACCESS_TEAM_DOMAIN: 'test.invalid', CF_ACCESS_AUD: 'test', ADMIN_EMAILS: 'owner@example.invalid',
  CF_ANALYTICS_ZONE_ID: 'test', CF_ANALYTICS_TOKEN: 'fixture-secret', HYDROXY_MEDIA: {},
  HYDROXY_DB: { prepare: () => ({ bind: (...args) => ({ first() {
    queries++;
    if (mode === 'failure') throw new Error('fixture-secret');
    const start = args.at(-1);
    const empty = mode === 'empty';
    const views = Array.from({ length: (Date.parse(args[1]) - Date.parse(start)) / 86400000 }, (_, i) =>
      [new Date(Date.parse(start) + i * 86400000).toISOString().slice(0, 10), 1 + i * 5 % 12]);
    return {
      currentArticles: empty ? 0 : 3, previousArticles: 2,
      viewsByDate: JSON.stringify(empty ? {} : Object.fromEntries(views)),
      likesByDate: JSON.stringify(empty ? {} : { [start]: 2 }),
      top: JSON.stringify(empty ? [] : ['计算流体力学基础', 'Memory hierarchy', '风与海'].map((title, i) => ({
        title: mode === 'long' ? 'LongTitle'.repeat(45) : title,
        kind: 'learn', path: 'Legacy/' + i, views: 13 - i, previousViews: i * 10
      })))
    };
  } }) }) }
};
const original = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (String(url) === 'https://test.invalid/cdn-cgi/access/certs')
    return Response.json({ keys: [await exportJWK(publicKey)] });
  assert.equal(String(url), 'https://api.cloudflare.com/client/v4/graphql');
  if (mode === 'offline') return new Response('fixture-secret', { status: 503 });
  const { from, to } = JSON.parse(init.body).variables;
  const groups = [];
  for (let ms = Date.parse(from); ms <= Date.parse(to); ms += 86400000) {
    groups.push({ dimensions: { date: new Date(ms).toISOString().slice(0, 10) }, sum: {
      requests: 1200, pageViews: 240, bytes: 2035200,
      countryMap: [{ clientCountryName: 'CN', requests: 680 }, { clientCountryName: 'US', requests: 420 }],
      responseStatusMap: [{ edgeResponseStatus: 404, requests: 50 }]
    } });
  }
  return Response.json({ data: { viewer: { zones: [{ httpRequests1dGroups: groups }] } } });
};

async function render(days, token, status) {
  const request = new Request('https://fixture.invalid/admin/analytics/?days=' + days,
    { headers: token ? { 'Cf-Access-Jwt-Assertion': token } : {} });
  const res = await container.renderToResponse(analyticsPage().default, { request, locals: { runtime: { env } } });
  const html = await res.text();
  assert.equal(res.status, status);
  assert.match(res.headers.get('cache-control'), /private, no-store/);
  assert.doesNotMatch(html, /fixture-secret|NaN|Infinity/);
  return html.replace('</head>', styles + '</head>');
}

let browser;
try {
  await render(7, '', 401);
  await render(7, await sign('other@example.invalid'), 403);
  assert.equal(queries, 0);
  const week = await render(7, bearer, 200);
  assert.match(week, /8,400/);
  mode = 'long';
  const month = await render(30, bearer, 200);
  mode = 'offline';
  assert.match(await render(7, bearer, 200), /Cloudflare 流量数据暂时不可用/);
  mode = 'empty';
  assert.match(await render('wrong', bearer, 200), /本期暂无文章阅读记录/);
  mode = 'failure';
  assert.match(await render(7, bearer, 503), /访问统计暂时不可用/);
  globalThis.fetch = original;
  browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || 'chrome' });
  const page = await browser.newPage({ javaScriptEnabled: false });
  await page.route('**/*', async route => {
    const { origin, pathname, search } = new URL(route.request().url());
    if (origin !== 'https://fixture.invalid') return route.abort();
    if (pathname === '/admin/analytics/') return route.fulfill({
      contentType: 'text/html; charset=utf-8', body: search === '?days=30' ? month : week
    });
    if (!/^\/(?:_astro|fonts|images)\//.test(pathname)) return route.abort();
    const base = pathname.startsWith('/_astro/') ? '../dist' : '../public';
    const file = new URL(base + pathname, import.meta.url);
    return route.fulfill({ body: await readFile(file), contentType: file.href.endsWith('.css') ? 'text/css' : 'application/octet-stream' });
  });
  for (const width of [1440, 768, 390, 320]) {
    await page.setViewportSize({ width, height: 1000 });
    await page.goto('https://fixture.invalid/admin/analytics/');
    for (const days of [7, 30]) {
      if (days === 30) await page.locator('a[href$="days=30"]').click();
      await page.evaluate(() => document.fonts.ready);
      assert.equal(await page.locator('.analytics-day').count(), days);
      assert.ok(await page.locator('.analytics-bar').first().evaluate(bar => bar.offsetHeight > 0));
      if (days === 7 && [1440, 390].includes(width))
        await page.screenshot({ path: join(screenshots, width + '.png'), fullPage: true });
      await page.locator('summary').first().click();
      assert.equal(await page.locator('details[open] tbody tr').count(), days);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'overflow ' + width);
    }
  }
  console.log('Analytics SSR and browser checks passed.', screenshots);
} finally {
  globalThis.fetch = original;
  await browser?.close();
}
