import { listPackages } from '../.vitepress/packages.ts';

/**
 * One overview page per published package, listing the pages in its own `docs/` folder.
 *
 * The list is markdown (the route's `content`, rendered at `<!-- @content -->`), not a template
 * loop over raw `<a>` tags: VitePress only prefixes the site base and checks for dead links on
 * markdown links, so raw hrefs break as soon as the site is served from a subpath.
 */
export default {
  watch: ['../../packages/*/package.json', '../../packages/*/docs/**/*.md'],
  paths() {
    return listPackages().map((pkg) => ({
      params: { pkg: pkg.dir, name: pkg.name, description: pkg.description },
      content:
        pkg.pages.length > 0
          ? pkg.pages
              .map(({ title, description, link }) => {
                const item = `- [${title}](${link})`;
                return description ? `${item}: ${description}` : item;
              })
              .join('\n')
          : 'No pages yet.',
    }));
  },
};
