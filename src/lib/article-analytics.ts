import type { D1Database } from '@cloudflare/workers-types';
import type { AnalyticsReport } from './analytics-types';
import { documentHref } from './cms';

type RankedArticle = Omit<AnalyticsReport['top'][number], 'href'> & { path: string };
type AnalyticsRow = {
  currentArticles: number;
  previousArticles: number;
  viewsByDate: string;
  likesByDate: string;
  top: string;
};

// Share one snapshot and aggregate each engagement table independently.
// Only daily counts and ten ranked articles cross the D1 boundary.
const analyticsSql = `
  WITH published AS MATERIALIZED (
    SELECT d.id FROM documents d
    WHERE d.status = 'published' AND (
      d.kind = 'essay' OR (d.kind = 'learn' AND EXISTS (
        SELECT 1 FROM learn_nodes n
        WHERE n.document_id = d.id AND n.path = d.path AND n.node_type = 'article'
      ))
    )
  ),
  article_days AS MATERIALIZED (
    SELECT v.document_id, v.viewed_on AS day, COUNT(*) AS views
    FROM published p JOIN document_daily_views v ON v.document_id = p.id
    WHERE v.viewed_on >= ? AND v.viewed_on < ?
    GROUP BY v.document_id, v.viewed_on
  ),
  daily_views AS (
    SELECT day, SUM(views) AS views FROM article_days GROUP BY day
  ),
  daily_likes AS (
    SELECT substr(l.created_at, 1, 10) AS day, COUNT(*) AS likes
    FROM published p JOIN document_likes l ON l.document_id = p.id
    WHERE l.created_at >= ? AND l.created_at < ?
    GROUP BY day
  ),
  article_totals AS MATERIALIZED (
    SELECT document_id,
      SUM(CASE WHEN day >= ? THEN views ELSE 0 END) AS views,
      SUM(CASE WHEN day < ? THEN views ELSE 0 END) AS previousViews
    FROM article_days GROUP BY document_id
  ),
  top_articles AS (
    SELECT d.title, d.path, d.kind, a.views, a.previousViews
    FROM article_totals a JOIN documents d ON d.id = a.document_id
    WHERE a.views > 0
    ORDER BY a.views DESC, d.path ASC LIMIT 10
  )
  SELECT COUNT(*) FILTER (WHERE views > 0) AS currentArticles,
         COUNT(*) FILTER (WHERE previousViews > 0) AS previousArticles,
         (SELECT json_group_object(day, views) FROM daily_views) AS viewsByDate,
         (SELECT json_group_object(day, likes) FROM daily_likes) AS likesByDate,
         (SELECT json_group_array(json_object(
           'title', title, 'path', path, 'kind', kind, 'views', views, 'previousViews', previousViews
         )) FROM top_articles) AS top
  FROM article_totals
`;

export async function getArticleAnalytics(
  db: D1Database, days: 7 | 30, now = new Date()
): Promise<Omit<AnalyticsReport, 'cloud'>> {
  const generatedAt = now.toISOString();
  const today = generatedAt.slice(0, 10);
  const midnight = Date.parse(today);
  const dateAgo = (n: number) => new Date(midnight - n * 86_400_000).toISOString().slice(0, 10);
  const start = dateAgo(days);
  const previousStart = dateAgo(days * 2);
  const row = await db.prepare(analyticsSql)
    .bind(previousStart, today, previousStart, today, start, start)
    .first<AnalyticsRow>();
  if (!row) throw new Error('Missing article analytics result.');

  const viewsByDate: Record<string, number> = JSON.parse(row.viewsByDate);
  const likesByDate: Record<string, number> = JSON.parse(row.likesByDate);
  const ranked: RankedArticle[] = JSON.parse(row.top);
  const current = { views: 0, articles: row.currentArticles, likes: 0 };
  const previous = { views: 0, articles: row.previousArticles, likes: 0 };
  const daily: AnalyticsReport['daily'] = [];
  for (let n = days * 2; n > 0; n--) {
    const date = dateAgo(n);
    const views = viewsByDate[date] ?? 0;
    const likes = likesByDate[date] ?? 0;
    const period = n <= days ? current : previous;
    period.views += views;
    period.likes += likes;
    if (n <= days) daily.push({ date, views, likes });
  }
  const top = ranked.map(({ title, kind, path, views, previousViews }) => ({
    title, kind, href: documentHref({ kind, path }), views, previousViews
  }));
  return { days, start, end: dateAgo(1), generatedAt, current, previous, daily, top };
}
