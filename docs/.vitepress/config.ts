import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import matter from 'gray-matter';
import { defineConfig } from 'vitepress';
import { generateLlms } from './llms.ts';
import { listPackages, repoDir } from './packages.ts';
import { headTags, leadDescription, type SiteMeta } from './seo.ts';
import { nav, sidebar } from './sidebar.ts';

const title = 'toets';
const description =
  'Cross-platform E2E testing for TV apps: one test for web, Android TV / Fire TV and tvOS, with focus and the remote as first-class primitives.';

// Public site URL, set by the deploy workflow (e.g. `https://user.github.io/toets`). Its path is
// the site base; llms.txt and the sitemap use it for absolute links. Unset: served from `/`.
const siteUrl = process.env.TOETS_DOCS_URL?.replace(/\/$/, '');
const base = siteUrl ? `${new URL(siteUrl).pathname.replace(/\/$/, '')}/` : '/';

// Pages outside docs/ (package docs, skills) import Vue from their own folders, where it is not
// installed. Resolve it from the docs package for every page.
const vueDir = dirname(createRequire(import.meta.url).resolve('vue/package.json'));

const readJson = (path: string) =>
  JSON.parse(readFileSync(join(repoDir, path), 'utf8')) as { version: string };
const site: SiteMeta | undefined = siteUrl
  ? {
      url: siteUrl,
      name: title,
      description,
      repository: 'https://github.com/yusufyildirim/toets',
      version: readJson('packages/test/package.json').version,
      image: 'og.png',
    }
  : undefined;
const packages = new Map(listPackages().map((pkg) => [pkg.dir, pkg]));

export default defineConfig({
  title,
  description,
  titleTemplate: ':title | toets TV testing',
  lang: 'en-US',
  base,
  head: [
    ['link', { rel: 'icon', type: 'image/svg+xml', href: `${base}favicon.svg` }],
    ['link', { rel: 'apple-touch-icon', href: `${base}apple-touch-icon.png` }],
    ['meta', { name: 'theme-color', content: '#5b3cc4' }],
  ],
  ...(siteUrl ? { sitemap: { hostname: `${siteUrl}/` } } : {}),
  cleanUrls: true,
  lastUpdated: false,
  // The site renders docs/, every package's docs/ and the agent skills, without copying them.
  srcDir: '..',
  srcExclude: [
    '*.md',
    '.changeset/**',
    'examples/**',
    'packages/*/*.md',
    'packages/*/src/**',
    'packages/*/test/**',
    'packages/*/fixtures/**',
    'docs/README.md',
    'docs/templates/**',
    '**/CHANGELOG.md',
  ],
  rewrites: {
    'docs/:path(.*)': ':path',
    'packages/:pkg/docs/:page(.*)': 'reference/:pkg/docs/:page',
    'skills/:name/SKILL.md': 'skills/:name.md',
  },
  vite: {
    // srcDir is the repository, so the default public dir would be `<repo>/public`.
    publicDir: join(repoDir, 'docs', 'public'),
    resolve: { alias: [{ find: /^vue(?=$|\/)/, replacement: vueDir }] },
  },
  themeConfig: {
    logo: '/favicon.svg',
    nav,
    sidebar: sidebar(),
    outline: { level: [2, 3] },
    search: { provider: 'local' },
    socialLinks: [{ icon: 'github', link: 'https://github.com/yusufyildirim/toets' }],
  },
  transformPageData(page, { siteConfig }) {
    // Package overview pages are generated from one dynamic route; title them per package. The
    // suffix keeps them apart from a package's own `docs/index.md`, which is titled by its name.
    if (typeof page.params?.name === 'string') {
      page.title = `${page.params.name} overview`;
      if (typeof page.params.description === 'string' && page.params.description) {
        page.description = page.params.description;
      }
      return;
    }
    // Package pages share titles (`Setup`, `Capabilities`): name the package in the title.
    const pkg = packages.get(/^reference\/([^/]+)\/docs\//.exec(page.relativePath)?.[1] ?? '');
    if (pkg && !page.title.includes(pkg.name)) {
      page.title = page.title ? `${page.title} - ${pkg.name}` : pkg.name;
    }
    // Without a frontmatter description every page would share the site's: use the lead sentence.
    if (!page.frontmatter.description) {
      const { content } = matter(readFileSync(join(siteConfig.srcDir, page.filePath), 'utf8'));
      page.description =
        leadDescription(content) ??
        (pkg?.description ? `${page.title}: ${pkg.description}` : description);
    }
  },
  transformHead({ pageData, title, description: pageDescription }) {
    if (!site || pageData.isNotFound) return [];
    return headTags(site, {
      relativePath: pageData.relativePath,
      title,
      description: pageDescription,
      isHome: pageData.relativePath === 'index.md',
    });
  },
  buildEnd(config) {
    generateLlms(config, {
      title,
      summary: description,
      intro: `
Pre-alpha: APIs may change. toets runs on Playwright Test; platforms are Playwright projects and tests receive one \`app\` fixture.

Rules that differ from web and mobile testing:
- There is no click. Move focus with the remote (\`app.focus.navigateTo\`, \`app.remote.press\`), then press \`Key.SELECT\`.
- Assert focus after navigating: \`await expect(locator).toBeFocused()\`.
- Assertions retry until timeout. Never sleep.
- Platform gaps are capabilities: declare \`requires\` instead of branching on the platform.
- Negative assertions need a positive anchor first (or the SDK idle signal).

Errors print \`ToetsError: [CODE] message\` with a \`Hint:\` and a \`Docs:\` page; every code is listed in [Error codes](/reference/core/docs/errors.md). Installed packages ship their reference pages offline in \`node_modules/@toets/*/docs/\`.
`,
    });
  },
});
