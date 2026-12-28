import type { CloudAnalytics } from './analytics-types';

const trafficQuery = `query Traffic($zone: String!, $from: Date!, $to: Date!) {
  viewer {
    zones(filter: { zoneTag: $zone }) {
      httpRequests1dGroups(limit: 30, orderBy: [date_ASC], filter: { date_geq: $from, date_leq: $to }) {
        dimensions { date }
        sum {
          requests pageViews bytes
          countryMap { clientCountryName requests }
          responseStatusMap { edgeResponseStatus requests }
        }
      }
    }
  }
}`;

type TrafficDay = {
  dimensions: { date: string };
  sum: {
    requests: number;
    pageViews: number;
    bytes: number;
    responseStatusMap: { edgeResponseStatus: number; requests: number }[];
    countryMap: { clientCountryName: string; requests: number }[];
  };
};

type TrafficResponse = {
  data?: { viewer: { zones: { httpRequests1dGroups: TrafficDay[] }[] } };
  errors?: unknown[];
};

function count(value: number) {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('Invalid traffic count');
  return value;
}

function summarize(rows: TrafficDay[], dates: string[]): CloudAnalytics {
  // A missing day or a partial GraphQL result must not look like a zero-traffic day.
  if (rows.length !== dates.length) return { status: 'unavailable' };
  const countries = new Map<string, number>();
  let requests = 0, pageViews = 0, bytes = 0, notFound = 0, errors5xx = 0;
  const daily = rows.map(({ dimensions: { date }, sum }, index) => {
    if (date !== dates[index]) throw new Error('Unexpected traffic date');
    requests += count(sum.requests);
    pageViews += count(sum.pageViews);
    bytes += count(sum.bytes);
    for (const entry of sum.responseStatusMap) {
      const status = count(entry.edgeResponseStatus);
      if (status === 404) notFound += count(entry.requests);
      if (status >= 500 && status < 600) errors5xx += count(entry.requests);
    }
    for (const entry of sum.countryMap) {
      const code = entry.clientCountryName;
      countries.set(code, (countries.get(code) ?? 0) + count(entry.requests));
    }
    return { date, requests: sum.requests, pageViews: sum.pageViews };
  });
  return {
    status: 'ok', daily, requests, pageViews, bytes, errors5xx, notFound,
    countries: Array.from(countries, ([code, requests]) => ({ code, requests }))
      .sort((a, b) => b.requests - a.requests || a.code.localeCompare(b.code)).slice(0, 8)
  };
}

export async function getCloudAnalytics(
  env: Pick<Env, 'CF_ANALYTICS_ZONE_ID' | 'CF_ANALYTICS_TOKEN'>,
  dates: string[],
  request: typeof fetch = fetch
): Promise<CloudAnalytics> {
  const zone = env.CF_ANALYTICS_ZONE_ID?.trim();
  const token = env.CF_ANALYTICS_TOKEN?.trim();
  if (!zone || !token) return { status: 'unconfigured' };
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 4000);
  try {
    const response = await request('https://api.cloudflare.com/client/v4/graphql', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      // workerd supports manual/follow only. Reject all redirects via response.ok.
      redirect: 'manual',
      signal: controller.signal,
      body: JSON.stringify({
        query: trafficQuery,
        variables: { zone, from: dates[0], to: dates[dates.length - 1] }
      })
    });
    if (!response.ok) return { status: 'unavailable' };
    const result = await response.json() as TrafficResponse;
    if (result.errors?.length || result.data?.viewer.zones.length !== 1) return { status: 'unavailable' };
    return summarize(result.data.viewer.zones[0].httpRequests1dGroups, dates);
  } catch {
    // Do not expose provider errors, request headers or credentials in the page or logs.
    return { status: 'unavailable' };
  } finally {
    clearTimeout(timeout);
  }
}
