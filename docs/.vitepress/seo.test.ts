import { describe, expect, it } from 'vitest';
import { headTags, leadDescription, pageUrl, plainText, type SiteMeta } from './seo.ts';

const site: SiteMeta = {
  url: 'https://x.dev/toets',
  name: 'toets',
  description: 'TV E2E.',
  repository: 'https://github.com/o/toets',
  version: '1.2.3',
  image: 'og.png',
};

describe('pageUrl', () => {
  it('maps rewritten source paths to clean URLs', () => {
    expect(pageUrl(site.url, 'index.md')).toBe('https://x.dev/toets/');
    expect(pageUrl(site.url, 'ci/index.md')).toBe('https://x.dev/toets/ci/');
    expect(pageUrl(site.url, 'concepts/focus.md')).toBe('https://x.dev/toets/concepts/focus');
    expect(pageUrl(site.url, 'reference/core/docs/errors.md')).toBe(
      'https://x.dev/toets/reference/core/docs/errors',
    );
  });
});

describe('plainText', () => {
  it('drops markdown syntax', () => {
    expect(plainText('Use [`app.focus`](./focus.md) with **care** and `Key.SELECT`.')).toBe(
      'Use app.focus with care and Key.SELECT.',
    );
  });

  it('keeps code spans verbatim and drops HTML outside them', () => {
    expect(plainText('Spread on `<Video>`<br>.')).toBe('Spread on <Video>.');
  });

  it('keeps underscores inside identifiers', () => {
    expect(plainText('Reads `TOETS_ANDROID_SERIAL` and snake_case_names.')).toBe(
      'Reads TOETS_ANDROID_SERIAL and snake_case_names.',
    );
  });
});

describe('leadDescription', () => {
  it('is the first prose sentence, without comments', () => {
    expect(
      leadDescription('# Locators\n\n<!-- x -->\nA locator [finds](./a.md) things. More.'),
    ).toBe('A locator finds things.');
  });

  it('ends a lead that introduces a block as a sentence', () => {
    expect(leadDescription('# Media\n\nReturns props to spread on `<Video>`:\n\n```tsx\n```')).toBe(
      'Returns props to spread on <Video>.',
    );
  });

  it('is undefined when the page opens with a table or list', () => {
    expect(leadDescription('# X\n\n| a | b |\n| - | - |')).toBeUndefined();
    expect(leadDescription('# X\n\n- one\n- two')).toBeUndefined();
  });
});

describe('headTags', () => {
  const page = { relativePath: 'concepts/focus.md', title: 'Focus', description: 'About focus.' };

  it('sets canonical, Open Graph and Twitter tags', () => {
    const tags = headTags(site, { ...page, isHome: false });
    expect(tags).toContainEqual([
      'link',
      { rel: 'canonical', href: 'https://x.dev/toets/concepts/focus' },
    ]);
    expect(tags).toContainEqual(['meta', { property: 'og:type', content: 'article' }]);
    expect(tags).toContainEqual([
      'meta',
      { property: 'og:image', content: 'https://x.dev/toets/og.png' },
    ]);
    expect(tags).toContainEqual(['meta', { name: 'twitter:description', content: 'About focus.' }]);
    expect(tags.some(([tag]) => tag === 'script')).toBe(false);
  });

  it('adds structured data on the home page', () => {
    const tags = headTags(site, { ...page, relativePath: 'index.md', isHome: true });
    const script = tags.find(([tag]) => tag === 'script');
    const data = JSON.parse(String(script?.[2])) as { '@graph': { '@type': string }[] };
    expect(data['@graph'].map((n) => n['@type'])).toEqual(['WebSite', 'SoftwareSourceCode']);
    expect(tags).toContainEqual(['meta', { property: 'og:type', content: 'website' }]);
  });
});
