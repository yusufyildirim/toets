/**
 * Search and social metadata for every page: canonical URL, Open Graph and Twitter tags, and
 * structured data on the home page. Pages without a frontmatter `description` get their lead
 * sentence instead of the site description, so no two pages share a snippet.
 */
import type { HeadConfig } from 'vitepress';
import { leadSentence } from './llms.ts';

/** What the social card (`SiteMeta.image`) shows. */
const IMAGE_ALT =
  'toets: end-to-end testing for TV apps on web, Android TV, Google TV, Fire TV and tvOS';

export interface SiteMeta {
  /** Public site URL without a trailing slash, base path included (`https://x.dev/toets`). */
  readonly url: string;
  readonly name: string;
  readonly description: string;
  readonly repository: string;
  readonly version: string;
  /** Social card, relative to the site root (`og.png`). */
  readonly image: string;
}

/** Public URL of a page, from its path relative to the source root after rewrites. */
export function pageUrl(siteUrl: string, relativePath: string): string {
  const path = relativePath.replace(/(^|\/)index\.md$/, '$1').replace(/\.md$/, '');
  return `${siteUrl}/${path}`;
}

/** A markdown sentence as plain text, for meta tags. */
export function plainText(markdown: string): string {
  // Code spans stay verbatim (`<Video>` is text, not a tag): park them while the prose is cleaned.
  const spans: string[] = [];
  const masked = markdown.replace(
    /(`+)([\s\S]*?[^`])\1(?!`)/g,
    (_, _ticks: string, code: string) => {
      spans.push(code.trim());
      return `\uE000${spans.length - 1}\uE000`;
    },
  );
  return masked
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/(\*\*|\*)(\S(?:.*?\S)?)\1/g, '$2')
    .replace(/(?<!\w)(__|_)(\S(?:.*?\S)?)\1(?!\w)/g, '$2')
    .replace(/\uE000(\d+)\uE000/g, (_, i: string) => spans[Number(i)]!)
    .replace(/\s+/g, ' ')
    .trim();
}

/** `text` cut at a word boundary to at most `max` characters, ellipsis included. */
export function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > max / 2 ? cut.slice(0, space) : cut).replace(/[\s,;:(-]+$/, '')}…`;
}

/** The page's lead sentence as plain text, if the page opens with prose. */
export function leadDescription(content: string): string | undefined {
  const lead = leadSentence(content.replace(/<!--[\s\S]*?-->\n?/g, ''));
  // A lead that introduces a block ("...spread on `<Video>`:") still reads as a sentence.
  const text = lead === undefined ? '' : plainText(lead).replace(/:$/, '.');
  return text ? clip(text, 200) : undefined;
}

export interface PageMeta {
  readonly relativePath: string;
  /** Final document title, template applied. */
  readonly title: string;
  readonly description: string;
  readonly isHome: boolean;
}

export function headTags(site: SiteMeta, page: PageMeta): HeadConfig[] {
  const url = pageUrl(site.url, page.relativePath);
  const image = `${site.url}/${site.image}`;
  // Search shows about 160 characters; social cards less. Skill descriptions run to 360.
  const description = clip(page.description, 200);
  const tags: HeadConfig[] = [
    ['link', { rel: 'canonical', href: url }],
    ['meta', { property: 'og:type', content: page.isHome ? 'website' : 'article' }],
    ['meta', { property: 'og:site_name', content: site.name }],
    ['meta', { property: 'og:title', content: page.title }],
    ['meta', { property: 'og:description', content: description }],
    ['meta', { property: 'og:url', content: url }],
    ['meta', { property: 'og:image', content: image }],
    ['meta', { property: 'og:image:width', content: '1280' }],
    ['meta', { property: 'og:image:height', content: '640' }],
    ['meta', { property: 'og:image:alt', content: IMAGE_ALT }],
    ['meta', { name: 'twitter:card', content: 'summary_large_image' }],
    ['meta', { name: 'twitter:title', content: page.title }],
    ['meta', { name: 'twitter:description', content: description }],
    ['meta', { name: 'twitter:image', content: image }],
  ];
  if (page.isHome) {
    // `<` escaped so no string in the data can close the script element.
    const json = JSON.stringify(structuredData(site, page.description)).replace(/</g, '\\u003c');
    tags.push(['script', { type: 'application/ld+json' }, json]);
  }
  return tags;
}

/** schema.org description of the site and the project, for the home page. */
export function structuredData(site: SiteMeta, description = site.description): object {
  return {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'WebSite',
        '@id': `${site.url}/#website`,
        url: `${site.url}/`,
        name: site.name,
        description,
        inLanguage: 'en-US',
      },
      {
        '@type': 'SoftwareSourceCode',
        '@id': `${site.url}/#software`,
        name: site.name,
        description,
        url: `${site.url}/`,
        codeRepository: site.repository,
        programmingLanguage: 'TypeScript',
        runtimePlatform: 'Node.js',
        license: 'https://opensource.org/licenses/MIT',
        version: site.version,
        image: `${site.url}/${site.image}`,
        keywords: [
          'TV app testing',
          'end-to-end testing',
          'E2E testing',
          'Android TV',
          'Google TV',
          'Fire TV',
          'tvOS',
          'Apple TV',
          'smart TV',
          'React Native TV',
          'Playwright',
          'Appium',
          'D-pad',
          'focus navigation',
        ],
      },
    ],
  };
}
