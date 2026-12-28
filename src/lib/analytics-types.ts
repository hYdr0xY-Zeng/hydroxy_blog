type ArticleTotals = { views: number; articles: number; likes: number };

export type CloudAnalytics =
  | { status: 'unconfigured' | 'unavailable' }
  | {
      status: 'ok';
      requests: number;
      pageViews: number;
      errors5xx: number;
      notFound: number;
      bytes: number;
      countries: { code: string; requests: number }[];
      daily: { date: string; requests: number; pageViews: number }[];
    };

export type AnalyticsReport = {
  days: 7 | 30;
  start: string;
  end: string;
  generatedAt: string;
  current: ArticleTotals;
  previous: ArticleTotals;
  daily: { date: string; views: number; likes: number }[];
  top: { title: string; href: string; kind: 'learn' | 'essay'; views: number; previousViews: number }[];
  cloud: CloudAnalytics;
};
