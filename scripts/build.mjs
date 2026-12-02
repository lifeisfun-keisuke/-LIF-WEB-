/**
 * ブログの静的HTML生成（Vercel のビルド時に `npm run build` で実行）
 *
 *   1. microCMS（blogs）から公開済み記事を全件取得（GETのみ・下書きは含まない）
 *   2. ルートの静的ファイルを dist/ にコピー
 *   3. 記事ページ   dist/post/<id>/index.html
 *      一覧ページ   dist/blog.html（2ページ目以降は dist/blog/page/<n>/index.html）
 *      404ページ    dist/404.html
 *      サイトマップ dist/sitemap.xml（ルートの sitemap.xml ＋ 全記事）
 *
 * 必要な環境変数（Vercel の Environment Variables、またはローカルの .env.local）
 *   MICROCMS_SERVICE_DOMAIN … lif-blog
 *   MICROCMS_API_KEY        … microCMS の APIキー（GET 権限のみで十分）
 *
 * 取得に失敗した場合・記事が0件の場合はビルドを失敗させます
 * （記事が空のサイトが公開されるのを防ぐため）。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'dist');
const TEMPLATES = path.join(ROOT, 'templates');

const SITE_URL = 'https://www.lif.jp';
const SITE_NAME = '株式会社LIF';
const TITLE_SUFFIX = '｜株式会社LIF（リフ）';
const DEFAULT_OGP = `${SITE_URL}/lif-ogp.png`;
const FALLBACK_EYECATCH = '/hero-img.jpg';
const PER_PAGE = 12;
const DESCRIPTION_LENGTH = 120;

/** dist/ にコピーするファイル（ルート直下のみ・この拡張子だけ） */
const COPY_EXTENSIONS = new Set([
  '.html', '.css', '.js', '.png', '.jpg', '.jpeg', '.gif', '.svg', '.webp', '.ico', '.txt',
]);
/** ルートにあってもコピーしないファイル（生成するもの・テンプレート由来のもの） */
const COPY_EXCLUDE = new Set(['post.html', 'blog.html', '404.html', 'sitemap.xml']);

const PUBLISHER = {
  '@type': 'Organization',
  name: SITE_NAME,
  url: `${SITE_URL}/`,
  logo: { '@type': 'ImageObject', url: `${SITE_URL}/logo.png` },
};

// ---------------------------------------------------------------- 環境変数

function loadEnv() {
  const envFile = path.join(ROOT, '.env.local');
  if (fs.existsSync(envFile)) {
    process.loadEnvFile(envFile);
    console.log('.env.local を読み込みました');
  }
  const domain = process.env.MICROCMS_SERVICE_DOMAIN?.trim();
  const apiKey = process.env.MICROCMS_API_KEY?.trim();
  const missing = [];
  if (!domain) missing.push('MICROCMS_SERVICE_DOMAIN');
  if (!apiKey) missing.push('MICROCMS_API_KEY');
  if (missing.length) {
    throw new Error(
      `環境変数 ${missing.join(' と ')} が設定されていません。` +
        'ローカルでは .env.local、Vercel では Project Settings → Environment Variables に設定してください。',
    );
  }
  if (!/^[a-z0-9-]+$/i.test(domain)) {
    throw new Error('MICROCMS_SERVICE_DOMAIN にはサービスID（例: lif-blog）だけを入れてください。');
  }
  return { domain, apiKey };
}

// ---------------------------------------------------------------- microCMS（GETのみ）

async function fetchAllArticles({ domain, apiKey }) {
  const endpoint = `https://${domain}.microcms.io/api/v1/blogs`;
  const articles = [];
  let offset = 0;
  let totalCount = Infinity;

  while (offset < totalCount) {
    const url = `${endpoint}?limit=100&offset=${offset}&orders=-publishedAt`;
    let res;
    try {
      res = await fetch(url, { method: 'GET', headers: { 'X-MICROCMS-API-KEY': apiKey } });
    } catch (err) {
      throw new Error(`microCMS に接続できませんでした: ${err.message}`);
    }
    if (!res.ok) {
      const hint =
        res.status === 401 ? '（APIキーが間違っているか、GET権限がありません）'
        : res.status === 404 ? '（サービスIDまたはAPI名が違います）'
        : '';
      throw new Error(`microCMS から記事を取得できませんでした: HTTP ${res.status}${hint}`);
    }
    const data = await res.json();
    if (!Array.isArray(data.contents) || typeof data.totalCount !== 'number') {
      throw new Error('microCMS の応答が想定と違う形式です。');
    }
    articles.push(...data.contents);
    totalCount = data.totalCount;
    if (data.contents.length === 0) break;
    offset += data.contents.length;
  }

  if (articles.length === 0) {
    throw new Error('公開済みの記事が0件でした。空のブログを公開しないようにビルドを止めます。');
  }
  if (articles.length !== totalCount) {
    throw new Error(`記事の取得件数（${articles.length}）が総数（${totalCount}）と一致しません。`);
  }
  for (const a of articles) {
    if (typeof a.id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(a.id)) {
      throw new Error(`想定外の記事ID です: ${JSON.stringify(a.id)}`);
    }
    if (!a.title) throw new Error(`記事 ${a.id} にタイトルがありません。`);
  }
  // 新しい順（publishedAt が無い場合は createdAt）
  articles.sort((x, y) => publishedDate(y) - publishedDate(x));
  return articles;
}

// ---------------------------------------------------------------- 小さな道具

const escapeHtml = (s) =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

/** <script type="application/ld+json"> に安全に埋め込む */
const jsonLd = (obj) =>
  `<script type="application/ld+json">\n${JSON.stringify(obj, null, 2).replace(/</g, '\\u003c')}\n</script>`;

const publishedDate = (a) => new Date(a.publishedAt || a.createdAt);
const modifiedDate = (a) => new Date(a.updatedAt || a.revisedAt || a.publishedAt || a.createdAt);

/** 表示用の日付（日本時間・今までの表示と同じ 2026/12/2 形式） */
const displayDate = (d) => d.toLocaleDateString('ja-JP', { timeZone: 'Asia/Tokyo' });

const categoryOf = (a) => (Array.isArray(a.category) ? a.category[0] : a.category) || 'その他';

const postPath = (a) => `/post/${a.id}`;
const listPath = (page, base = '/blog') => (page === 1 ? base : `${base}/page/${page}`);

function decodeEntities(s) {
  return s
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, '&');
}

/** microCMS の description 欄（テキストエリア）：前後の空白を除き、途中の改行・連続空白は1つの空白にまとめる */
function cleanDescription(s) {
  return typeof s === 'string' ? s.replace(/\s+/g, ' ').trim() : '';
}

/** 本文からHTMLタグを除いた先頭約120文字 */
function makeDescription(html) {
  const text = decodeEntities(
    String(html ?? '')
      .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<[^>]*>/g, ' '),
  )
    .replace(/\s+/g, ' ')
    .trim();
  const chars = Array.from(text);
  return chars.length > DESCRIPTION_LENGTH ? `${chars.slice(0, DESCRIPTION_LENGTH).join('')}…` : text;
}

/** 本文中の <img> に loading="lazy" / decoding="async" / alt を補う（既にあれば触らない） */
function enhanceContentImages(html, fallbackAlt) {
  return String(html ?? '').replace(/<img\b([^>]*?)(\s*\/?)>/gi, (tag, attrs, close) => {
    let a = attrs;
    if (!/\sloading\s*=/i.test(a)) a += ' loading="lazy"';
    if (!/\sdecoding\s*=/i.test(a)) a += ' decoding="async"';
    if (!/\salt\s*=/i.test(a)) a += ` alt="${escapeHtml(fallbackAlt)}"`;
    return `<img${a}${close}>`;
  });
}

function sizeAttrs(img) {
  return img?.width && img?.height ? ` width="${Number(img.width)}" height="${Number(img.height)}"` : '';
}

const TEMPLATE_NOTE = /<!-- このファイルは scripts\/build\.mjs が使うテンプレートです.*?-->\n?/;

function fill(template, values) {
  return template.replace(TEMPLATE_NOTE, '').replace(/\{\{([A-Z_]+)\}\}/g, (m, key) => {
    if (!(key in values)) throw new Error(`テンプレートの {{${key}}} に入れる値がありません。`);
    return values[key];
  });
}

function writeFile(relPath, content) {
  const target = path.join(DIST, relPath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

// ---------------------------------------------------------------- 記事ページ

function renderPost(template, a) {
  const url = `${SITE_URL}${postPath(a)}`;
  const pageTitle = `${a.title}${TITLE_SUFFIX}`;
  // microCMS の description（任意）を優先。空なら本文の先頭から作る
  const description =
    cleanDescription(a.description) ||
    makeDescription(a.content) ||
    `${a.title}｜株式会社LIF（リフ）のブログ記事です。`;
  const image = a.eyecatch?.url;
  const ogImage = image || DEFAULT_OGP;
  const published = publishedDate(a);

  const blogPosting = {
    '@context': 'https://schema.org',
    '@type': 'BlogPosting',
    mainEntityOfPage: { '@type': 'WebPage', '@id': url },
    headline: a.title,
    description,
    datePublished: published.toISOString(),
    dateModified: modifiedDate(a).toISOString(),
    author: { '@type': 'Organization', name: SITE_NAME, url: `${SITE_URL}/` },
    publisher: PUBLISHER,
  };
  if (image) blogPosting.image = [image];

  const breadcrumb = {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: 'ホーム', item: `${SITE_URL}/` },
      { '@type': 'ListItem', position: 2, name: 'ブログ・お知らせ', item: `${SITE_URL}/blog` },
      { '@type': 'ListItem', position: 3, name: a.title, item: url },
    ],
  };

  const ogImageSize =
    image && a.eyecatch.width && a.eyecatch.height
      ? `<meta property="og:image:width" content="${Number(a.eyecatch.width)}">\n<meta property="og:image:height" content="${Number(a.eyecatch.height)}">`
      : !image
        ? '<meta property="og:image:width" content="1200">\n<meta property="og:image:height" content="630">'
        : '';

  const headMeta = [
    `<title>${escapeHtml(pageTitle)}</title>`,
    `<link rel="canonical" href="${url}">`,
    `<meta name="description" content="${escapeHtml(description)}">`,
    '',
    '<!-- OGP / SNSシェア -->',
    `<meta property="og:title" content="${escapeHtml(pageTitle)}">`,
    `<meta property="og:description" content="${escapeHtml(description)}">`,
    `<meta property="og:url" content="${url}">`,
    '<meta property="og:type" content="article">',
    `<meta property="og:image" content="${escapeHtml(ogImage)}">`,
    ogImageSize,
    `<meta property="og:site_name" content="${SITE_NAME}">`,
    '<meta property="og:locale" content="ja_JP">',
    `<meta property="article:published_time" content="${published.toISOString()}">`,
    `<meta property="article:modified_time" content="${modifiedDate(a).toISOString()}">`,
    '<meta name="twitter:card" content="summary_large_image">',
    `<meta name="twitter:title" content="${escapeHtml(pageTitle)}">`,
    `<meta name="twitter:description" content="${escapeHtml(description)}">`,
    `<meta name="twitter:image" content="${escapeHtml(ogImage)}">`,
    '',
    '<!-- 構造化データ（BlogPosting / BreadcrumbList） -->',
    jsonLd(blogPosting),
    jsonLd(breadcrumb),
  ]
    .filter((line) => line !== null)
    .join('\n');

  // アイキャッチは画面上部に出るので lazy にしない（表示速度の評価 LCP のため）
  const eyecatch = image
    ? ` <img src="${escapeHtml(image)}" class="post-eyecatch" alt="${escapeHtml(a.title)}"${sizeAttrs(a.eyecatch)} fetchpriority="high">\n`
    : '';

  const body =
    ` <time class="post-date" datetime="${published.toISOString()}">${displayDate(published)}</time>\n` +
    ` <h1 class="post-title">${escapeHtml(a.title)}</h1>\n` +
    eyecatch +
    ` <div class="post-content">\n${enhanceContentImages(a.content, a.title)}\n </div>`;

  return fill(template, { HEAD_META: headMeta, POST_BODY: body });
}

// ---------------------------------------------------------------- 一覧ページ

function renderCard(a) {
  const img = a.eyecatch?.url || FALLBACK_EYECATCH;
  const size = a.eyecatch?.url ? sizeAttrs(a.eyecatch) : ' width="1200" height="800"';
  const published = publishedDate(a);
  const cat = categoryOf(a);
  return ` <a href="${postPath(a)}" class="blog-card" data-cat="${escapeHtml(cat)}">
 <img src="${escapeHtml(img)}" alt="${escapeHtml(a.title)}"${size} loading="lazy" decoding="async">
 <div class="blog-card-body">
 <div class="blog-meta">
 <span class="blog-badge">${escapeHtml(cat)}</span>
 <time class="blog-date" datetime="${published.toISOString()}">${displayDate(published)}</time>
 </div>
 <h2>${escapeHtml(a.title)}</h2>
 </div>
 </a>`;
}

/**
 * 記事一覧（ページ分割つき）を生成する。
 * 将来カテゴリ別ページを作るときは、絞り込んだ記事と basePath（例: '/blog/category/sns'）、
 * 見出し用の title を渡して同じ関数を呼べばよい。
 */
function renderListPages(template, articles, { basePath = '/blog', title = 'ブログ・お知らせ' } = {}) {
  const totalPages = Math.max(1, Math.ceil(articles.length / PER_PAGE));
  const pages = [];

  for (let page = 1; page <= totalPages; page++) {
    const items = articles.slice((page - 1) * PER_PAGE, page * PER_PAGE);
    const canonical = `${SITE_URL}${listPath(page, basePath)}`;
    const pageTitle = page === 1 ? `${title}${TITLE_SUFFIX}` : `${title}（${page}ページ目）${TITLE_SUFFIX}`;

    const headExtra = [];
    if (page > 1) headExtra.push(`<link rel="prev" href="${SITE_URL}${listPath(page - 1, basePath)}">`);
    if (page < totalPages) headExtra.push(`<link rel="next" href="${SITE_URL}${listPath(page + 1, basePath)}">`);

    let pagination = '';
    if (totalPages > 1) {
      const prev = page > 1 ? `<a href="${listPath(page - 1, basePath)}" rel="prev">← 前へ</a>` : '';
      const next = page < totalPages ? `<a href="${listPath(page + 1, basePath)}" rel="next">次へ →</a>` : '';
      pagination = ` <nav class="pager" aria-label="ページ送り">${prev}<span class="pager-num">${page} / ${totalPages}</span>${next}</nav>`;
    }

    const html = fill(template, {
      PAGE_TITLE: escapeHtml(pageTitle),
      CANONICAL: canonical,
      HEAD_EXTRA: headExtra.length ? `\n${headExtra.join('\n')}` : '',
      ARTICLE_CARDS: items.map(renderCard).join('\n'),
      PAGINATION: pagination,
    });

    const relFile = page === 1 ? `${basePath.slice(1)}.html` : `${listPath(page, basePath).slice(1)}/index.html`;
    pages.push({ relFile, html, url: canonical });
  }
  return pages;
}

// ---------------------------------------------------------------- 404 ページ

function render404(postTemplate) {
  const headMeta = [
    `<title>ページが見つかりません${TITLE_SUFFIX}</title>`,
    '<meta name="robots" content="noindex">',
  ].join('\n');
  const body =
    ' <span class="eyebrow">404 Not Found</span>\n' +
    ' <h1 class="post-title" style="margin-top:12px;">ページが見つかりません</h1>\n' +
    ' <div class="post-content">\n' +
    ' <p>お探しのページは削除されたか、URLが変更された可能性があります。</p>\n' +
    ' <p><a href="/">トップページへ戻る</a></p>\n' +
    ' </div>';
  return fill(postTemplate, { HEAD_META: headMeta, POST_BODY: body });
}

// ---------------------------------------------------------------- sitemap.xml

function renderSitemap(extraUrls) {
  const base = fs.readFileSync(path.join(ROOT, 'sitemap.xml'), 'utf8');
  const closing = '</urlset>';
  if (!base.includes(closing)) throw new Error('ルートの sitemap.xml に </urlset> がありません。');
  const existing = new Set([...base.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1].trim()));
  const lines = extraUrls
    .filter(({ loc }) => !existing.has(loc))
    .map(({ loc, lastmod }) =>
      lastmod ? `  <url><loc>${loc}</loc><lastmod>${lastmod}</lastmod></url>` : `  <url><loc>${loc}</loc></url>`,
    );
  return base.replace(closing, `${lines.join('\n')}${lines.length ? '\n' : ''}${closing}`);
}

// ---------------------------------------------------------------- 実行

function copyStaticFiles() {
  fs.rmSync(DIST, { recursive: true, force: true });
  fs.mkdirSync(DIST, { recursive: true });
  const copied = [];
  for (const entry of fs.readdirSync(ROOT, { withFileTypes: true })) {
    if (!entry.isFile() || entry.name.startsWith('.')) continue;
    if (COPY_EXCLUDE.has(entry.name)) continue;
    if (!COPY_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) continue;
    fs.copyFileSync(path.join(ROOT, entry.name), path.join(DIST, entry.name));
    copied.push(entry.name);
  }
  return copied;
}

async function main() {
  const env = loadEnv();
  console.log(`microCMS（${env.domain} / blogs）から記事を取得しています…`);
  const articles = await fetchAllArticles(env);
  console.log(`  → 公開済み記事 ${articles.length} 件`);

  const postTemplate = fs.readFileSync(path.join(TEMPLATES, 'post.html'), 'utf8');
  const blogTemplate = fs.readFileSync(path.join(TEMPLATES, 'blog.html'), 'utf8');

  const copied = copyStaticFiles();
  console.log(`静的ファイル ${copied.length} 個を dist/ にコピーしました`);

  for (const a of articles) writeFile(`post/${a.id}/index.html`, renderPost(postTemplate, a));
  console.log(`記事ページ ${articles.length} 件を生成しました（dist/post/<id>/index.html）`);

  const listPages = renderListPages(blogTemplate, articles);
  for (const p of listPages) writeFile(p.relFile, p.html);
  console.log(`一覧ページ ${listPages.length} ページを生成しました`);

  writeFile('404.html', render404(postTemplate));

  const sitemapUrls = [
    ...listPages.slice(1).map((p) => ({ loc: p.url })),
    ...articles.map((a) => ({
      loc: `${SITE_URL}${postPath(a)}`,
      lastmod: modifiedDate(a).toISOString(),
    })),
  ];
  writeFile('sitemap.xml', renderSitemap(sitemapUrls));
  console.log(`sitemap.xml に ${sitemapUrls.length} 件のURLを追加しました`);

  console.log('ビルド完了 ✅');
}

main().catch((err) => {
  console.error(`\n❌ ビルド失敗: ${err.message}`);
  process.exit(1);
});
