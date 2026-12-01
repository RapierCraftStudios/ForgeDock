import { defineConfig } from 'vitepress'

// Deploy base path. The site is served at the root of forgedock.io (Cloudflare
// Workers static assets, see wrangler.jsonc). SITE_HOSTNAME below derives from it
// so the two can never drift apart. (Ref: forge#2141)
const BASE_PATH = '/'

// Canonical origin for the deployed site. Shared by `sitemap.hostname`
// and the per-page canonical/og:url logic in `transformHead` below so the two can never
// drift apart (see FORGE:ARCHITECT — hostname drift was the #1 risk flagged for this file).
const SITE_HOSTNAME = `https://forgedock.io${BASE_PATH}`
const SOCIAL_IMAGE = 'https://avatars.githubusercontent.com/in/4051319?s=400'

export default defineConfig({
  title: 'ForgeDock',
  description: 'Autonomous AI development pipeline that uses GitHub as a structured knowledge graph for Claude Code agents.',
  lang: 'en-US',

  // Served at the domain root (Cloudflare Workers, wrangler.jsonc)
  base: BASE_PATH,

  // Emits sitemap.xml at build time, listing every page under SITE_HOSTNAME.
  sitemap: {
    hostname: SITE_HOSTNAME,
  },

  // The landing page is designed dark-first; the toggle still works.
  appearance: 'dark',

  head: [
    ['link', { rel: 'preconnect', href: 'https://fonts.googleapis.com' }],
    ['link', { rel: 'preconnect', href: 'https://fonts.gstatic.com', crossorigin: '' }],
    ['link', { rel: 'stylesheet', href: 'https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:opsz,wght@12..96,600;12..96,700;12..96,800&family=JetBrains+Mono:wght@400;600&display=swap' }],
    ['link', { rel: 'icon', href: '/favicon.ico' }],
    ['meta', { name: 'theme-color', content: '#7C3AED' }],
    ['meta', { property: 'og:type', content: 'website' }],
    ['meta', { property: 'og:site_name', content: 'ForgeDock' }],
    ['meta', { property: 'og:image', content: SOCIAL_IMAGE }],
    ['meta', { name: 'twitter:card', content: 'summary_large_image' }],
    ['meta', { name: 'twitter:image', content: SOCIAL_IMAGE }],
  ],

  // Per-page canonical URL + og/twitter tags derived from each page's own resolved
  // title/description (VitePress already resolves these from frontmatter), plus a
  // JSON-LD SoftwareApplication block on the landing page only.
  transformHead({ page, title, description, siteConfig }) {
    // `page` is the source-relative path (e.g. "index.md", "getting-started.md").
    // Map it to the deployed URL path, respecting `base` and VitePress's clean-URL
    // output (index.md -> root, foo.md -> foo.html). Index pages at any depth
    // (e.g. a future "guide/index.md") map to their directory route ("guide/"),
    // not a literal "guide/index.html" — VitePress serves nested index pages at
    // the directory URL, so the flat `.html` suffix would be wrong for those.
    // (Ref: forge#2142 — flat-page assumption flagged as a review finding on #2139)
    const routePath = page.endsWith('/index.md')
      ? page.slice(0, -'index.md'.length)
      : page === 'index.md'
        ? ''
        : page.replace(/\.md$/, '.html')
    const canonicalUrl = `${SITE_HOSTNAME}${routePath}`

    const head = [
      ['link', { rel: 'canonical', href: canonicalUrl }],
      ['meta', { property: 'og:url', content: canonicalUrl }],
      ['meta', { property: 'og:title', content: title }],
      ['meta', { property: 'og:description', content: description }],
      ['meta', { name: 'twitter:title', content: title }],
      ['meta', { name: 'twitter:description', content: description }],
    ]

    // WIRE:PROVEN — verified via `npm run docs:build`: the JSON-LD block appears
    // exactly once in dist/index.html and zero times in dist/getting-started.html
    // (and by extension every other built page, since none matches 'index.md').
    if (page === 'index.md') {
      head.push([
        'script',
        { type: 'application/ld+json' },
        // Defense-in-depth: JSON.stringify does not escape `<`, so a `</script>` or
        // `<!--` substring embedded in any interpolated value could prematurely close
        // this inline <script> tag. The values below are static repo-controlled
        // strings today, but escaping `<` -> `<` protects against this becoming
        // exploitable if these values are ever sourced from something less trusted
        // (e.g. per-page frontmatter). < is valid inside a JSON string and is
        // parsed back to `<` identically by JSON.parse / schema.org consumers.
        // (Ref: forge#2140 — review finding on PR #2139)
        JSON.stringify({
          '@context': 'https://schema.org',
          '@type': 'SoftwareApplication',
          name: siteConfig.site.title,
          description: siteConfig.site.description,
          url: SITE_HOSTNAME,
          applicationCategory: 'DeveloperApplication',
          operatingSystem: 'Cross-platform',
          offers: {
            '@type': 'Offer',
            price: '0',
            priceCurrency: 'USD',
          },
        }).replace(/</g, '\\u003c'),
      ])
    }

    return head
  },

  themeConfig: {
    logo: 'https://avatars.githubusercontent.com/in/4051319?s=40',
    siteTitle: 'ForgeDock',

    nav: [
      { text: 'Docs', link: '/docs' },
      { text: 'Quick Start', link: '/getting-started' },
      { text: 'Commands', link: '/command-reference' },
      { text: 'Annotations', link: '/annotations-explained' },
      {
        text: 'GitHub',
        link: 'https://github.com/RapierCraftStudios/ForgeDock',
      },
    ],

    sidebar: [
      {
        text: 'Get Started',
        items: [
          { text: 'Overview', link: '/docs' },
          { text: 'Quick Start', link: '/getting-started' },
          { text: 'How It Works', link: '/how-it-works' },
          { text: 'Troubleshooting', link: '/troubleshooting' },
        ],
      },
      {
        text: 'Reference',
        items: [
          { text: 'Command Reference', link: '/command-reference' },
          { text: 'Command Learning Path', link: '/command-learning-path' },
          { text: 'FORGE Annotation Protocol', link: '/forge-annotation-protocol' },
          { text: 'Annotations Explained', link: '/annotations-explained' },
        ],
      },
      {
        text: 'Guides',
        items: [
          { text: 'Start a New Project', link: '/start-a-new-project' },
          { text: 'ForgeDock vs. Manual Workflows', link: '/vs-manual-workflows' },
        ],
      },
    ],

    socialLinks: [
      { icon: 'github', link: 'https://github.com/RapierCraftStudios/ForgeDock' },
      { icon: 'npm', link: 'https://www.npmjs.com/package/forgedock' },
    ],

    footer: {
      message: 'Released under the AGPL-3.0 License.',
      copyright: 'Copyright © 2024–2026 RapierCraft Studios',
    },

    editLink: {
      pattern: 'https://github.com/RapierCraftStudios/ForgeDock/edit/main/docs/site/:path',
      text: 'Edit this page on GitHub',
    },

    search: {
      provider: 'local',
    },

    outline: {
      level: [2, 3],
    },
  },

  markdown: {
    lineNumbers: false,
  },
})
