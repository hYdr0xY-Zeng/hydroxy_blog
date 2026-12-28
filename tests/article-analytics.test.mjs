import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { build } from 'esbuild';

const compiled = await build({ entryPoints: ['src/lib/article-analytics.ts'], bundle: true, platform: 'node', format: 'esm', write: false });
const { getArticleAnalytics } = await import('data:text/javascript;base64,' + Buffer.from(compiled.outputFiles[0].contents).toString('base64'));

function fixture(t) {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  for (const name of ['0001_dynamic_content', '0002_article_engagement', '0003_learn_node_types']) {
    sql.exec(readFileSync(new URL(`../migrations/${name}.sql`, import.meta.url), 'utf8'));
  }
  const db = {
    prepare(query) {
      const statement = sql.prepare(query);
      return { bind: (...args) => ({ first: async () => statement.get(...args) ?? null }) };
    }
  };
  const doc = (id, kind = 'essay', status = 'published', path = id) =>
    sql.prepare('INSERT INTO documents (id, kind, status, path, title) VALUES (?, ?, ?, ?, ?)').run(id, kind, status, path, id);
  const node = (id, type, parent = null) =>
    sql.prepare('INSERT INTO learn_nodes (path, document_id, label, node_type, parent_path) SELECT path, id, title, ?, ? FROM documents WHERE id = ?').run(type, parent, id);
  const view = (id, date, visitor = 'reader') =>
    sql.prepare('INSERT OR IGNORE INTO document_daily_views (document_id, viewed_on, visitor_hash) VALUES (?, ?, ?)').run(id, date, visitor);
  const like = (id, time, visitor = 'reader') =>
    sql.prepare('INSERT INTO document_likes (document_id, created_at, visitor_hash) VALUES (?, ?, ?)').run(id, time, visitor);
  return { sql, db, doc, node, view, like };
}

test('seven complete UTC days span the year boundary and compare the same articles by ID', async (t) => {
  const { sql, db, doc, node, view, like } = fixture(t);
  doc('Intro', 'learn', 'published', 'XCPC-Algorithm');
  node('Intro', 'directory');
  doc('Legacy', 'learn', 'published', 'XCPC-Algorithm/Old_Name');
  node('Legacy', 'article', 'XCPC-Algorithm');
  doc('Essay', 'essay', 'published', 'notes/Day_1');
  doc('Previous');
  doc('LikedOnly');

  view('Legacy', '2024-12-20');
  view('Legacy', '2024-12-21');
  view('Legacy', '2024-12-27');
  view('Previous', '2024-12-27');
  view('Legacy', '2024-12-28');
  view('Legacy', '2024-12-28'); // Same reader and UTC day.
  view('Legacy', '2024-12-28', 'other');
  view('Legacy', '2025-01-03');
  view('Essay', '2025-01-03');
  view('Legacy', '2025-01-04');
  view('Essay', '2025-01-05');

  like('Legacy', '2024-12-20 23:59:59', 'old');
  like('Legacy', '2024-12-21 00:00:00', 'first');
  like('Legacy', '2024-12-27 23:59:59', 'second');
  like('Legacy', '2024-12-28 00:00:00');
  like('Legacy', '2024-12-28 00:01:00', 'other');
  like('LikedOnly', '2025-01-03 23:59:59');
  like('Essay', '2025-01-04 00:00:00');
  like('Essay', '2025-01-02 12:00:00', 'removed');
  sql.exec("DELETE FROM document_likes WHERE document_id = 'Essay' AND visitor_hash = 'removed'");

  const now = new Date('2025-01-05T07:30:00+08:00');
  assert.deepEqual(await getArticleAnalytics(db, 7, now), {
    days: 7, start: '2024-12-28', end: '2025-01-03', generatedAt: '2025-01-04T23:30:00.000Z',
    current: { views: 4, articles: 2, likes: 3 },
    previous: { views: 3, articles: 2, likes: 2 },
    daily: [
      { date: '2024-12-28', views: 2, likes: 2 },
      { date: '2024-12-29', views: 0, likes: 0 },
      { date: '2024-12-30', views: 0, likes: 0 },
      { date: '2024-12-31', views: 0, likes: 0 },
      { date: '2025-01-01', views: 0, likes: 0 },
      { date: '2025-01-02', views: 0, likes: 0 },
      { date: '2025-01-03', views: 2, likes: 1 }
    ],
    top: [
      { title: 'Legacy', href: '/learn/XCPC-Algorithm/Old_Name/', kind: 'learn', views: 3, previousViews: 2 },
      { title: 'Essay', href: '/life/essays/notes/Day_1/', kind: 'essay', views: 1, previousViews: 0 }
    ]
  });
});

test('directory introductions, orphan Learn documents, profile and non-public articles are excluded in both periods', async (t) => {
  const { db, doc, node, view, like } = fixture(t);
  doc('directory', 'learn');
  node('directory', 'directory');
  doc('orphan', 'learn');
  doc('home', 'profile');
  doc('draft', 'learn', 'draft');
  node('draft', 'article');
  doc('archived', 'essay', 'archived');
  for (const id of ['directory', 'orphan', 'home', 'draft', 'archived']) {
    for (const date of ['2024-01-01', '2024-02-29']) {
      view(id, date);
      like(id, date + ' 12:00:00', date);
    }
  }
  const report = await getArticleAnalytics(db, 30, new Date('2024-03-01T00:00:00Z'));
  assert.deepEqual(report.current, { views: 0, articles: 0, likes: 0 });
  assert.deepEqual(report.previous, report.current);
  assert.deepEqual(report.top, []);
  assert.equal(report.daily.length, 30);
  assert.ok(report.daily.every(({ views, likes }) => views === 0 && likes === 0));
});

test('30 days include leap day, with no views required for retained likes', async (t) => {
  const { db, doc, like } = fixture(t);
  doc('essay');
  like('essay', '2023-12-31 23:59:59', 'old');
  like('essay', '2024-01-01 00:00:00', 'previous');
  like('essay', '2024-01-31 00:00:00', 'start');
  like('essay', '2024-02-29 23:59:59', 'end');
  like('essay', '2024-03-01 00:00:00', 'today');
  const report = await getArticleAnalytics(db, 30, new Date('2024-03-01T00:00:00Z'));
  assert.equal(report.start, '2024-01-31');
  assert.equal(report.end, '2024-02-29');
  assert.deepEqual(report.daily[0], { date: report.start, views: 0, likes: 1 });
  assert.deepEqual(report.daily[29], { date: report.end, views: 0, likes: 1 });
  assert.deepEqual(report.current, { views: 0, articles: 0, likes: 2 });
  assert.deepEqual(report.previous, { views: 0, articles: 0, likes: 1 });
  assert.deepEqual(report.top, []);
});

test('only the ranking is limited to ten, with ties settled by path', async (t) => {
  const { db, doc, view } = fixture(t);
  for (let i = 12; i > 0; i--) {
    const id = String(i).padStart(2, '0');
    doc(id);
    view(id, '2025-02-07');
    if (i === 12) view(id, '2025-02-06');
    if (i === 11) view(id, '2025-01-31');
  }
  const report = await getArticleAnalytics(db, 7, new Date('2025-02-08T12:00:00Z'));
  assert.deepEqual(report.current, { views: 13, articles: 12, likes: 0 });
  assert.deepEqual(report.previous, { views: 1, articles: 1, likes: 0 });
  assert.deepEqual(report.top.map(({ title }) => title), ['12', '01', '02', '03', '04', '05', '06', '07', '08', '09']);
});
