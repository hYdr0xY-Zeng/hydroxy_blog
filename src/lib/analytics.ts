import type { AnalyticsReport } from './analytics-types';
import { getArticleAnalytics } from './article-analytics';
import { getCloudAnalytics } from './cloud-analytics';
import { getEnv } from './runtime';

export async function getAnalyticsReport(locals: App.Locals, days: 7 | 30): Promise<AnalyticsReport> {
  const env = getEnv(locals);
  const report = await getArticleAnalytics(env.HYDROXY_DB, days);
  const cloud = await getCloudAnalytics(env, report.daily.map(day => day.date));
  return { ...report, cloud };
}
