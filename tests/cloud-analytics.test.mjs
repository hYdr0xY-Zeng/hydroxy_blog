import assert from 'node:assert/strict';
import test from 'node:test';
import { getCloudAnalytics } from '../src/lib/cloud-analytics.ts';

const env = { CF_ANALYTICS_ZONE_ID: 'example-zone', CF_ANALYTICS_TOKEN: 'example-secret' };
const dates = ['2026-01-01', '2026-01-02'];
const rows = dates.map((date, index) => ({
  dimensions: { date }, sum: {
    requests: 30, pageViews: 5 + index, bytes: 1234,
    countryMap: [{ clientCountryName: 'CN', requests: 12 }, { clientCountryName: index ? 'US' : 'DE', requests: 18 }],
    responseStatusMap: [404, 499, 500, 503, 599].map(edgeResponseStatus => ({ edgeResponseStatus, requests: 2 }))
  }
}));
const result = (groups = rows) => ({ data: { viewer: { zones: [{ httpRequests1dGroups: groups }] } } });

test('cloud report only queries the configured zone, groups edge counts and matches D1 dates', async () => {
  const report = await getCloudAnalytics(env, dates, async (url, init) => {
    assert.equal(url, 'https://api.cloudflare.com/client/v4/graphql');
    assert.equal(init.headers.Authorization, 'Bearer example-secret');
    assert.equal(init.redirect, 'manual');
    assert.deepEqual(JSON.parse(init.body).variables, { zone: 'example-zone', from: dates[0], to: dates[1] });
    return Response.json(result());
  });
  assert.deepEqual(report, {
    status: 'ok', requests: 60, pageViews: 11, bytes: 2468, notFound: 4, errors5xx: 12,
    countries: [{ code: 'CN', requests: 24 }, { code: 'DE', requests: 18 }, { code: 'US', requests: 18 }],
    daily: dates.map((date, i) => ({ date, requests: 30, pageViews: 5 + i }))
  });
});

test('no request without credentials, no fabricated zeros from partial or failed data', async () => {
  let sent = false;
  assert.deepEqual(await getCloudAnalytics({}, dates, async () => { sent = true; }), { status: 'unconfigured' });
  assert.equal(sent, false);
  for (const request of [
    () => Response.json({ ...result(), errors: [{ message: 'private error' }] }),
    () => Response.json(result(rows.slice(1))),
    () => Response.json(result([...rows].reverse())),
    () => Response.json(result([{ ...rows[0], sum: {} }, rows[1]])),
    () => Response.redirect('https://elsewhere.invalid/', 307),
    () => new Response('denied', { status: 403 }),
    () => { throw new Error(env.CF_ANALYTICS_TOKEN); }
  ]) assert.deepEqual(await getCloudAnalytics(env, dates, request), { status: 'unavailable' });
});

test('workerd accepts the real fetch options and never follows a redirect with the bearer', async t => {
  const { build } = await import('esbuild');
  const { Miniflare, convertV4MiniflareOptions } = await import('miniflare');
  const bundle = await build({
    stdin: {
      resolveDir: process.cwd(),
      contents: `import { getCloudAnalytics } from './src/lib/cloud-analytics';
        export default { async fetch() {
          return Response.json(await getCloudAnalytics(${JSON.stringify(env)}, ${JSON.stringify(dates)}));
        }};`
    },
    bundle: true, format: 'esm', write: false
  });
  const calls = [];
  const mf = new Miniflare(convertV4MiniflareOptions({
    name: 'analytics', modules: true, compatibilityDate: '2026-08-27',
    script: bundle.outputFiles[0].text,
    outboundService: async request => {
      calls.push(request.url);
      return calls.length === 1 ? Response.json(result()) : Response.redirect('https://elsewhere.invalid/', 307);
    }
  }));
  t.after(() => mf.dispose());
  const check = async () => (await mf.dispatchFetch('https://test.invalid/')).json();
  assert.equal((await check()).status, 'ok');
  assert.deepEqual(await check(), { status: 'unavailable' });
  assert.deepEqual(calls, Array(2).fill('https://api.cloudflare.com/client/v4/graphql'));
});
