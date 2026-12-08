import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import { htmlToText } from '../../src/mail/html.js';

describe('htmlToText', () => {
  it('drops script, style, head, and comment content', () => {
    expect(
      htmlToText(
        '<head>head text</head><script>secret()</script><style>.x{}</style><!-- comment --><p>Visible</p>',
      ),
    ).toBe('Visible');
  });

  it('converts br and paragraphs into line breaks and list items into bullets', () => {
    expect(htmlToText('one<br>two<p>three</p><ul><li>alpha</li><li>beta</li></ul>')).toBe(
      'one\ntwo\nthree\n\n- alpha\n- beta',
    );
  });

  it('renders safe link targets and drops unsafe schemes', () => {
    expect(
      htmlToText(
        '<a href="https://example.com/path">site</a> <a href="mailto:a@example.com">email</a> <a href="javascript:alert(1)">bad</a>',
      ),
    ).toBe('site (https://example.com/path) email (mailto:a@example.com) bad');
  });

  it('decodes common and numeric entities', () => {
    expect(htmlToText('<p>&amp; &lt; &#x1F600; &#261; &nbsp;</p>')).toBe('& < 😀 ą');
  });

  it('keeps image alt text and removes images without alt text', () => {
    expect(htmlToText('<img src="one.png" alt="sunset"><img src="two.png">')).toBe('[image: sunset]');
  });

  it('removes markup tags from the result', () => {
    expect(htmlToText('<div><b>plain text</b></div>')).not.toMatch(/<[^>]*>/);
  });

  it('converts 200,000 unclosed anchor tags in under two seconds', () => {
    const html = '<a href=x>'.repeat(200_000);
    const started = performance.now();
    const result = htmlToText(html);
    expect(result).toBe('');
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it('converts 100,000 unclosed script openings in under two seconds', () => {
    // Without any ">" no tag can be formed, so the input is returned as text.
    const html = '<script'.repeat(100_000);
    const started = performance.now();
    const result = htmlToText(html);
    expect(result).toBe(html);
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it('stays linear on hostile markup that defeats regex-based conversion', () => {
    for (const html of [
      '<'.repeat(2_000_000),
      '<img '.repeat(400_000),
      '<a href=x>'.repeat(200_000),
      '<!--'.repeat(500_000),
    ]) {
      const started = performance.now();
      htmlToText(html);
      expect(performance.now() - started).toBeLessThan(2000);
    }
  });

  it('skips script content even when it contains markup', () => {
    expect(htmlToText('<p>a</p><script>if (x < y) { document.write("<b>") }</script><p>b</p>')).toBe(
      'a\n\nb',
    );
  });

  it('handles tag names, quoted ">" and nested hidden elements correctly', () => {
    expect(htmlToText('<script-card>visible</script-card> after')).toBe('visible after');
    expect(htmlToText('<img alt="a > b" src="x" onerror="leak">text')).toBe('[image: a > b]text');
    expect(htmlToText('<template><template>x</template>hidden</template>shown')).toBe('shown');
    expect(htmlToText('<a data-href="https://evil.example" href="https://good.example">l</a>')).toBe(
      'l (https://good.example)',
    );
    expect(htmlToText('1 < 2 and 3 > 2')).toBe('1 < 2 and 3 > 2');
  });

  it('honors comments, raw text and self-closing rules when skipping hidden elements', () => {
    expect(htmlToText('<template><!-- </template> -->hidden</template>visible')).toBe('visible');
    expect(htmlToText('<style/>hidden</style>visible')).toBe('visible');
    expect(htmlToText('<script_card>visible</script_card>')).toBe('visible');
    expect(htmlToText('<svg/>after')).toBe('after');
    expect(htmlToText('<script>a="</scr"+"ipt>";</script>ok')).toBe('ok');
  });
});
