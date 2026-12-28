import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { runHealth } from '../scripts/site-health.mjs';
import { GET } from '../src/pages/favicon.ico.ts';

const site = 'https://hydroxy-wiki.com';
const www = 'https://www.hydroxy-wiki.com/';
const reply = (type, body) => new Response(body, { headers: { 'content-type': type } });
const home = () => reply('text/html; charset=utf-8', '<title>Hydroxy Wiki</title>');
const fixtures = {
  [site + '/']: home,
  [www]: home,
  [site + '/rss.xml']: () => reply('application/xml',
    '<rss version="2.0"><channel><title>Hydroxy Wiki</title></channel></rss>'),
  [site + '/sitemap.xml']: () => reply('application/xml',
    '<urlset><url><loc>https://hydroxy-wiki.com/</loc></url></urlset>'),
  [site + '/api/search?q=hydroxy']: () => Response.json({ results: [] }),
  [site + '/admin/']: () => Response.redirect('https://team.cloudflareaccess.com/cdn-cgi/access/login/hydroxy-wiki.com?token=SECRET'),
  [site + '/admin/analytics/']: () => Response.redirect('https://team.cloudflareaccess.com/cdn-cgi/access/login/hydroxy-wiki.com?token=SECRET'),
  [site + '/favicon.ico']: GET,
  [site + '/favicon.svg']: () => reply('image/svg+xml', '<svg><path/></svg>')
};

async function simulate(overrides = {}, timeoutMs) {
  const calls = [];
  const lines = [];
  const code = await runHealth({
    timeoutMs,
    log: line => lines.push(line),
    request(url, options) {
      calls.push({ url, options });
      return (overrides[url] ?? fixtures[url])(options);
    }
  });
  assert.deepEqual(calls.map(call => call.url).sort(), Object.keys(fixtures).sort());
  for (const { options } of calls) {
    const { signal, ...rest } = options;
    assert.ok(signal instanceof AbortSignal);
    assert.deepEqual(rest, { method: 'GET', credentials: 'omit', redirect: 'manual' });
  }
  assert.equal(lines.length, calls.length);
  assert.doesNotMatch(lines.join('\n'), /SECRET|cloudflareaccess/);
  return { code, failures: lines.filter(line => line.startsWith('FAIL ')) };
}

test('only fixed GETs, including the actual favicon endpoint and independent SVG check', async () => {
  assert.deepEqual(await simulate(), { code: 0, failures: [] });
  assert.equal((await simulate({ [www]: () => Response.redirect(site, 301) })).code, 0);
});

test('rejects wrong bodies, MIME, errors and unsafe redirects without following them', async () => {
  const result = await simulate({
    [site + '/']: () => reply('text/html', '<title>Challenge</title>'),
    [www]: () => Response.redirect(site + '/learn/article/'),
    [site + '/rss.xml']: () => reply('application/xml', '<rss/>'),
    [site + '/sitemap.xml']: () => reply('application/xml', '<urlset/>'),
    [site + '/api/search?q=hydroxy']: () => Response.json({ results: {} }),
    [site + '/admin/']: () => Response.redirect('https://team.cloudflareaccess.com.invalid/cdn-cgi/access/login/SECRET'),
    [site + '/favicon.ico']: () => Response.redirect('https://example.org/favicon.svg', 301),
    [site + '/favicon.svg']: () => reply('text/html', '<svg></svg>')
  });
  assert.equal(result.code, 1);
  assert.equal(result.failures.length, 8);
});

test('public admin, 404, invalid JSON and network errors fail independently without leaking details', async () => {
  const result = await simulate({
    [site + '/admin/']: () => reply('text/html', 'SECRET'),
    [site + '/admin/analytics/']: () => reply('text/html', 'SECRET'),
    [site + '/favicon.ico']: () => new Response(null, { status: 404 }),
    [site + '/api/search?q=hydroxy']: () => reply('application/json', 'SECRET'),
    [www]: () => { throw new Error('SECRET'); }
  });
  assert.equal(result.code, 1);
  assert.equal(result.failures.length, 5);
  assert.match(result.failures.join('\n'), /HTTP 404/);
});

test('timeout aborts a pending request', async () => {
  const result = await simulate({ [www]: ({ signal }) => delay(1000, null, { signal }) }, 20);
  assert.equal(result.code, 1);
  assert.deepEqual(result.failures, ['FAIL ' + www + ' — timeout']);
});
