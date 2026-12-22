import { describe, expect, it } from 'vitest';
import {
  escapeHtml,
  html,
  NOT_FOUND_HTML,
  raw,
  renderCapturePage,
  renderHomePage,
  renderPrivacyPage,
} from '../../src/html.js';

describe('html escaping (CLAUDE.md rule 5)', () => {
  it('escapes the five significant characters', () => {
    expect(escapeHtml(`<a href="x" title='y'>&</a>`)).toBe(
      '&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;',
    );
  });

  it('tagged template escapes interpolations unless raw()', () => {
    expect(html`<p>${'<b>'}</p>`).toBe('<p>&lt;b&gt;</p>');
    expect(html`<p>${raw('<b>')}</p>`).toBe('<p><b></p>');
    expect(html`<p>${undefined}${null}</p>`).toBe('<p></p>');
  });
});

describe('renderCapturePage (§7)', () => {
  const base = {
    title: 'Hello <script>alert(1)</script>',
    sourceUrl: 'https://example.com/a?b=1&c="2"',
    pageUrl: 'https://shots.example.com/s/AbCdEfGhIjKlMnOpQrStUvWxYz1',
    imageUrl: 'https://shots.example.com/s/AbCdEfGhIjKlMnOpQrStUvWxYz1/image.png',
    width: 800,
    height: 600,
    createdAt: new Date('2026-08-30T12:00:00Z'),
    assets: { js: '/assets/capture-abc.js', css: ['/assets/capture-abc.css'] },
  };

  it('treats the title and URL as data, never markup', () => {
    const out = renderCapturePage(base);
    expect(out).not.toContain('<script>alert');
    expect(out).toContain('Hello &lt;script&gt;alert(1)&lt;/script&gt;');
    expect(out).toContain('href="https://example.com/a?b=1&amp;c=&quot;2&quot;"');
  });

  it('has the source link with noopener noreferrer and both copy targets', () => {
    const out = renderCapturePage(base);
    expect(out).toMatch(/<a[^>]*class="source"[^>]*rel="noopener noreferrer"/);
    expect(out).toContain('Open original page');
    expect(out).toContain(`data-copy="${base.pageUrl}"`);
    expect(out).toContain(`data-copy="${base.imageUrl}"`);
    expect(out).toContain(`src="${base.imageUrl}"`);
    expect(out).toContain('width="800"');
    expect(out).toContain('height="600"');
  });

  it('omits the source link entirely for a capture without a source page (M9)', () => {
    const out = renderCapturePage({ ...base, sourceUrl: null });
    expect(out).not.toContain('Open original page');
    expect(out).not.toContain('class="source"');
    expect(out).toContain(`data-copy="${base.pageUrl}"`);
    expect(out).toContain(`data-copy="${base.imageUrl}"`);
    expect(out).toContain('<meta property="og:image"');
    // No host to fall back to: the title is the generic word.
    expect(renderCapturePage({ ...base, title: '', sourceUrl: null })).toContain(
      '<meta property="og:title" content="Capture" />',
    );
  });

  it('never emits a non-http(s) href even if a bad URL reached it', () => {
    const out = renderCapturePage({ ...base, sourceUrl: 'javascript:alert(1)' });
    expect(out).not.toContain('javascript:');
    expect(out).toContain('href=""');
  });

  it('contains no inline script or style (CSP rule 6) and links the bundle', () => {
    const out = renderCapturePage(base);
    expect(out).not.toMatch(/<script(?![^>]*\bsrc=)/);
    expect(out).not.toMatch(/<style\b/);
    expect(out).not.toMatch(/\sstyle=/);
    expect(out).not.toMatch(/\son[a-z]+=/i);
    expect(out).toContain('<script type="module" src="/assets/capture-abc.js"></script>');
    expect(out).toContain('<link rel="stylesheet" href="/assets/capture-abc.css" />');
  });

  describe('link-preview tags (E3)', () => {
    it('emits Open Graph + Twitter card tags with absolute URLs and the row dimensions', () => {
      const out = renderCapturePage({ ...base, title: 'Plain title' });
      for (const tag of [
        '<meta property="og:type" content="website" />',
        '<meta property="og:site_name" content="snapping-turtle" />',
        '<meta property="og:title" content="Plain title" />',
        '<meta property="og:description" content="Annotated screenshot" />',
        `<meta property="og:url" content="${base.pageUrl}" />`,
        `<meta property="og:image" content="${base.imageUrl}" />`,
        '<meta property="og:image:type" content="image/png" />',
        '<meta property="og:image:width" content="800" />',
        '<meta property="og:image:height" content="600" />',
        '<meta name="twitter:card" content="summary_large_image" />',
      ]) {
        expect(out).toContain(tag);
      }
      // The tags live in <head>, before any script.
      expect(out.indexOf('og:image')).toBeLessThan(out.indexOf('</head>'));
    });

    it('escapes a hostile title inside the attribute (rule 5) — checked on the raw HTML', () => {
      const hostile = `Q&A "quoted" <b>bold</b> 'single' &amp; \u0022done`;
      const out = renderCapturePage({ ...base, title: hostile });
      expect(out).toContain(
        '<meta property="og:title" content="Q&amp;A &quot;quoted&quot; &lt;b&gt;bold&lt;/b&gt; &#39;single&#39; &amp;amp; &quot;done" />',
      );
      // Neither the raw text nor a way out of the attribute survives anywhere.
      expect(out).not.toContain(hostile);
      expect(out).not.toContain('<b>bold');
      expect(out).not.toMatch(/content="[^"]*"[^>]*"[^>]*\/>/); // no stray quote in a content value
      const contents = [...out.matchAll(/content="([^"]*)"/g)].map((m) => m[1] as string);
      for (const value of contents) {
        expect(value).not.toMatch(/[<>"]/);
        expect(value).not.toMatch(/&(?!(amp|lt|gt|quot|#39);)/); // only our named escapes
      }
    });

    it('falls back to the source host, then a generic word, for an empty title', () => {
      expect(renderCapturePage({ ...base, title: '' })).toContain(
        '<meta property="og:title" content="example.com" />',
      );
      expect(renderCapturePage({ ...base, title: '', sourceUrl: 'not a url' })).toContain(
        '<meta property="og:title" content="Capture" />',
      );
    });
  });

  describe('crop viewport (E4)', () => {
    const crop = { x: 100, y: 50, w: 320, h: 240 };
    const editor = {
      viewId: 'v'.repeat(27),
      createdAt: '2026-09-06T00:00:00.000Z',
      retentionUntil: '',
      retentionMaxDays: 365,
      originalUrl: `/api/v1/captures/${'v'.repeat(27)}/original`,
    };

    it('the <img>, the footer and og:image:width/height report the crop, not the original', () => {
      const out = renderCapturePage({ ...base, crop });
      expect(out).toContain('<meta property="og:image:width" content="320" />');
      expect(out).toContain('<meta property="og:image:height" content="240" />');
      expect(out).toMatch(/<img[^>]*width="320"[^>]*height="240"/s);
      expect(out).toContain('320×240');
      expect(out).not.toContain('800×600');
      // The image URL is unchanged: viewers, copy links and unfurls inherit the crop (§10).
      expect(out).toContain(`<meta property="og:image" content="${base.imageUrl}" />`);
    });

    it("the owner's editor mount carries the stored title and its fallback as escaped data (E13)", () => {
      const hostile = `"><script>alert(1)</script>`;
      const out = renderCapturePage({ ...base, title: hostile, editor });
      expect(out).toContain('data-title="&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;"');
      expect(out).toContain('data-title-fallback="example.com"');
      expect(out).not.toContain('<script>alert(1)</script>');
      // An empty title stays empty in the data; the fallback is what is shown.
      const cleared = renderCapturePage({ ...base, title: '', sourceUrl: null, editor });
      expect(cleared).toContain('data-title=""');
      expect(cleared).toContain('data-title-fallback="Capture"');
      expect(cleared).toContain('<h1 class="title">Capture</h1>');
      // Viewers never receive the editor's data attributes.
      expect(renderCapturePage({ ...base, title: 'x' })).not.toContain('data-title');
    });

    it("the owner's editor mount keeps the original dimensions (the canvas shows the full image)", () => {
      const out = renderCapturePage({ ...base, crop, editor });
      expect(out).toMatch(/<div[^>]*id="editor-root"[^>]*data-width="800"[^>]*data-height="600"/s);
      // ...and draws on the owner-only original, never the (cropped) flat render.
      expect(out).toContain(`data-original-url="${editor.originalUrl}"`);
      expect(out).not.toContain('data-image-url=');
      expect(out).toMatch(/<img[^>]*width="320"[^>]*height="240"/s);
      expect(out).toContain('<meta property="og:image:width" content="320" />');
    });

    it('null and absent crop render identically to the pre-E4 page', () => {
      expect(renderCapturePage({ ...base, crop: null })).toBe(renderCapturePage(base));
      expect(renderCapturePage(base)).toContain('<meta property="og:image:width" content="800" />');
    });
  });

  it('renders without a bundle (buttons degrade to read-only inputs)', () => {
    const out = renderCapturePage({ ...base, assets: { css: [] } });
    expect(out).not.toContain('<script');
    expect(out).toContain('readonly');
  });
});

describe('renderHomePage (E2)', () => {
  const assets = { js: '/assets/home-abc.js', css: ['/assets/home-abc.css'] };

  it('always renders both install cards, the description and the sign-in link', () => {
    for (const model of [
      { assets },
      { assets, firefoxInstallHref: '/ext/firefox-latest' },
      { assets, chromeExtensionUrl: 'https://chromewebstore.google.com/detail/abc' },
    ]) {
      const out = renderHomePage(model);
      expect(out).toContain('<h1>snapping-turtle</h1>');
      expect(out).toContain('data-browser="firefox"');
      expect(out).toContain('data-browser="chrome"');
      expect(out).toContain('href="/login"');
      expect(out).toMatch(/<p class="tagline">/);
    }
  });

  it('links the stable Firefox redirect when published, says so when not', () => {
    const published = renderHomePage({ assets, firefoxInstallHref: '/ext/firefox-latest' });
    expect(published).toContain('href="/ext/firefox-latest"');
    expect(published).not.toContain('Not yet published');
    const bare = renderHomePage({ assets });
    expect(bare).toContain('Not yet published');
    expect(bare).not.toContain('firefox-latest');
  });

  it('links the Chrome listing when configured, says coming soon when not', () => {
    const live = renderHomePage({
      assets,
      chromeExtensionUrl: 'https://chromewebstore.google.com/detail/abc',
    });
    expect(live).toMatch(
      /<a class="button" href="https:\/\/chromewebstore\.google\.com\/detail\/abc" rel="noopener noreferrer"/,
    );
    expect(live).not.toContain('Coming soon');
    const bare = renderHomePage({ assets });
    expect(bare).toContain('Coming soon');
    expect(bare).not.toContain('chromewebstore');
  });

  it('escapes the configured Chrome URL like any other attribute value', () => {
    const out = renderHomePage({ assets, chromeExtensionUrl: 'https://x.test/a?b=1&c="2"<s>' });
    expect(out).toContain('href="https://x.test/a?b=1&amp;c=&quot;2&quot;&lt;s&gt;"');
    expect(out).not.toContain('<s>');
  });

  it('contains no inline script or style (CSP rule 6) and renders without a bundle', () => {
    const out = renderHomePage({ assets, firefoxInstallHref: '/ext/firefox-latest' });
    expect(out).not.toMatch(/<script(?![^>]*\bsrc=)/);
    expect(out).not.toMatch(/<style\b/);
    expect(out).not.toMatch(/\sstyle=/);
    expect(out).not.toMatch(/\son[a-z]+=/i);
    expect(out).toContain('<script type="module" src="/assets/home-abc.js"></script>');
    expect(renderHomePage({ assets: { css: [] } })).not.toContain('<script');
  });

  it('links the privacy policy in its footer (E8)', () => {
    expect(renderHomePage({ assets })).toContain(
      '<footer class="foot"><a href="/privacy">Privacy policy</a></footer>',
    );
  });
});

describe('renderPrivacyPage (E8)', () => {
  const assets = { css: ['/assets/privacy-abc.css'] };

  it('wraps the rendered body in the shared chrome with a way home, no script, nothing inline', () => {
    const out = renderPrivacyPage({ body: '<h1>Policy</h1>\n<p>Text &amp; more.</p>', assets });
    expect(out).toContain('<title>Privacy policy · snapping-turtle</title>');
    expect(out).toContain('<body class="page doc">');
    expect(out).toContain('<p class="crumbs"><a href="/">snapping-turtle</a></p>');
    expect(out).toContain('<h1>Policy</h1>\n<p>Text &amp; more.</p>');
    expect(out).toContain('<link rel="stylesheet" href="/assets/privacy-abc.css" />');
    expect(out).not.toContain('<script');
    expect(out).not.toMatch(/<style\b|\sstyle=|\son[a-z]+=/i);
    // Public page: no robots meta either (the header is the route's business).
    expect(out).not.toContain('noindex');
  });
});

describe('NOT_FOUND_HTML', () => {
  it('is a fixed generic body with no dynamic content', () => {
    expect(NOT_FOUND_HTML).toContain('Not found');
    expect(NOT_FOUND_HTML).not.toMatch(/\$\{/);
  });

  it('carries no link-preview tags (E3 leaves the uniform 404 untouched)', () => {
    expect(NOT_FOUND_HTML).not.toMatch(/og:|twitter:|<meta property/);
  });
});
