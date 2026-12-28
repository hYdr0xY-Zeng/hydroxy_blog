// Node 24+: node scripts/site-health.mjs. Exit 0 if all checks pass, 1 otherwise.
const site = 'https://hydroxy-wiki.com';
const www = 'https://www.hydroxy-wiki.com';
const redirects = [301, 302, 303, 307, 308];

function target(response, url) {
  const location = response.headers.get('location');
  if (!location || !redirects.includes(response.status)) return null;
  try {
    return new URL(location, url);
  } catch {
    return null;
  }
}

function accessLogin(response, url) {
  const login = target(response, url);
  return login?.protocol === 'https:' && !login.username && !login.password && !login.port &&
    login.hostname.endsWith('.cloudflareaccess.com') &&
    login.pathname.startsWith('/cdn-cgi/access/login/');
}

const home = /<title>\s*Hydroxy Wiki\s*<\/title>/i;
const xml = ['application/xml', 'text/xml'];
const checks = [
  { url: site + '/', types: ['text/html'], pattern: home },
  { url: www + '/', types: ['text/html'], pattern: home },
  { url: site + '/rss.xml', types: [...xml, 'application/rss+xml'],
    pattern: /<rss\b[^>]*>\s*<channel>[^]*?<title>Hydroxy Wiki<\/title>[^]*<\/channel>\s*<\/rss>\s*$/ },
  { url: site + '/sitemap.xml', types: xml,
    pattern: /<urlset\b[^>]*>[^]*<loc>https:\/\/hydroxy-wiki\.com\/<\/loc>[^]*<\/urlset>\s*$/ },
  { url: site + '/api/search?q=hydroxy', types: ['application/json'],
    validate: body => Array.isArray(JSON.parse(body)?.results) },
  { url: site + '/admin/', redirect: accessLogin },
  { url: site + '/admin/analytics/', redirect: accessLogin },
  { url: site + '/favicon.ico', redirect: (response, url) =>
    response.status === 301 && target(response, url)?.href === site + '/favicon.svg' },
  { url: site + '/favicon.svg', types: ['image/svg+xml'], pattern: /^\s*<svg\b[^]*<\/svg>\s*$/ }
];

async function probe(check, request, timeoutMs) {
  const { url, types, pattern, validate, redirect } = check;
  const signal = AbortSignal.timeout(timeoutMs);
  let response;
  try {
    response = await request(url, { method: 'GET', redirect: 'manual', credentials: 'omit', signal });
    const status = 'HTTP ' + response.status;
    if (redirect) return redirect(response, url) ? null : status + ' unexpected redirect or status';
    // The apex home is checked independently. Never fetch a Location supplied by the server.
    if (url === www + '/' && target(response, url)?.href === site + '/') return null;
    if (response.status !== 200) return status;
    const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
    if (!types.includes(type)) return 'unexpected content type';
    const body = await response.text();
    try {
      return (validate ? validate(body) : pattern.test(body)) ? null : 'unexpected body';
    } catch {
      return 'invalid body';
    }
  } catch {
    // Errors and Access Location headers may contain credentials.
    return signal.aborted ? 'timeout' : 'request failed';
  } finally {
    if (response?.body && !response.bodyUsed) await response.body.cancel().catch(() => {});
  }
}

export async function runHealth({ request = fetch, log = console.log, timeoutMs = 10000 } = {}) {
  const failures = await Promise.all(checks.map(check => probe(check, request, timeoutMs)));
  failures.forEach((failure, index) => {
    log(failure ? `FAIL ${checks[index].url} — ${failure}` : `OK ${checks[index].url}`);
  });
  return failures.some(Boolean) ? 1 : 0;
}

if (import.meta.main) process.exitCode = await runHealth();
