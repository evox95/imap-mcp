import PostalMime from 'postal-mime';
import { describe, expect, it } from 'vitest';
import {
  buildDraft,
  messageIdDomain,
  quoteBody,
  replyReferences,
  replySubject,
  type DraftContent,
} from '../../src/mail/compose.js';
import type { Recipient } from '../../src/mail/address.js';

const recipient = (address: string, name: string | null = null): Recipient => ({ name, address });

describe('replySubject', () => {
  it.each([
    ['Hello', 'Re: Hello'],
    ['Re: Hello', 'Re: Hello'],
    ['RE:x', 'RE:x'],
    [null, 'Re:'],
  ] as const)('formats %s as %s', (subject, expected) => expect(replySubject(subject)).toBe(expected));
});

describe('replyReferences', () => {
  it('appends the source message ID to the existing reference chain', () => {
    expect(replyReferences(['<first@example.com>'], null, '<source@example.com>')).toEqual([
      '<first@example.com>',
      '<source@example.com>',
    ]);
  });

  it('uses In-Reply-To when the reference chain is empty', () => {
    expect(replyReferences([], '<parent@example.com>', null)).toEqual(['<parent@example.com>']);
  });

  it('deduplicates IDs and caps at 20 while retaining the first ID', () => {
    const chain = Array.from({ length: 25 }, (_, index) => `<id-${index}@example.com>`);
    const result = replyReferences([...chain, chain[3]!], null, '<new@example.com>');
    expect(result).toHaveLength(20);
    expect(result[0]).toBe(chain[0]);
    expect(result.at(-1)).toBe('<new@example.com>');
    expect(new Set(result).size).toBe(20);
  });
});

describe('quoteBody', () => {
  it('prefixes nonempty lines with > and empty lines with >', () => {
    expect(quoteBody('first\n\nthird', 'Alice', 'today', 200)).toBe(
      'On today, Alice wrote:\n> first\n>\n> third',
    );
  });

  it('truncates the quote with a marker within maxLength', () => {
    const result = quoteBody('A long body that must be cut somewhere', 'Sender', 'today', 40);
    expect(result).toContain('[...]');
    expect(result.length).toBeLessThanOrEqual(40);
    expect(result.endsWith('\n> [...]')).toBe(true);
  });
});

describe('messageIdDomain', () => {
  it('converts an internationalized domain to punycode', () => {
    expect(messageIdDomain('sender@Przykład.pl')).toBe('xn--przykad-rjb.pl');
  });
});

describe('buildDraft', () => {
  it('builds a CRLF RFC 5322 draft with recipients, threading headers, and Unicode text intact', async () => {
    const content: DraftContent = {
      from: recipient('sender@example.com', 'Nadawca'),
      to: [recipient('to@example.com', 'Odbiorca')],
      cc: [recipient('cc@example.com')],
      bcc: [recipient('hidden@example.com')],
      subject: 'Zażółć gęślą jaźń 📬',
      text: 'Witaj, świecie! 👋\nDruga linia.',
      messageId: '<draft-1@example.com>',
      inReplyTo: '<parent@example.com>',
      references: ['<root@example.com>', '<parent@example.com>'],
      date: new Date('2025-01-02T03:04:05.000Z'),
    };
    const raw = await buildDraft(content);
    const source = raw.toString('utf8');
    expect(source).toContain('\r\n');
    expect(source).not.toMatch(/(?<!\r)\n/);
    expect(source).not.toMatch(/^X-[^:]+:/im);

    const parsed = await PostalMime.parse(raw);
    expect(parsed.from).toMatchObject({ address: 'sender@example.com', name: 'Nadawca' });
    expect(parsed.to?.map((address) => address.address)).toEqual(['to@example.com']);
    expect(parsed.cc?.map((address) => address.address)).toEqual(['cc@example.com']);
    expect(parsed.bcc?.map((address) => address.address)).toEqual(['hidden@example.com']);
    expect(parsed.subject).toBe(content.subject);
    expect(parsed.messageId).toBe(content.messageId);
    expect(parsed.inReplyTo).toBe(content.inReplyTo);
    expect(parsed.references).toContain('<root@example.com>');
    expect(parsed.references).toContain('<parent@example.com>');
    expect(parsed.text?.trimEnd()).toBe(content.text);
  });

  it('never returns a quote longer than the room it was given', () => {
    for (const room of [0, 1, 5, 8, 9, 30, 200]) {
      expect(
        quoteBody('line one\nline two\n'.repeat(50), 'A <a@example.test>', null, room).length,
      ).toBeLessThanOrEqual(room);
    }
  });

  it('does not leave an empty quote line for a trailing newline', () => {
    expect(quoteBody('hello\n\n', null, null, 1000).endsWith('> hello')).toBe(true);
  });
});
