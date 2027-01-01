import { expect, it } from 'vitest';
import { htmlToText } from './html.js';

it('turns rich text into lines (TODO-568)', () => {
  expect(htmlToText('<p>A &amp; B</p><ul><li>one</li><li><code>two</code></li></ul><p>x &lt; y</p>')).toBe('A & B\n- one\n- two\nx < y');
  // Decoded once: text that talks about an entity stays as written.
  expect(htmlToText('<p>&amp;lt;</p>')).toBe('&lt;');
});
