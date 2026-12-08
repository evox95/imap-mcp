import { describe, expect, it } from 'vitest';
import { ToolError } from '../../src/errors.js';
import {
  dedupe,
  normalizeAddress,
  parseRecipient,
  replyRecipients,
  type Recipient,
} from '../../src/mail/address.js';
import type { Address } from '../../src/mail/summary.js';

const address = (email: string, name: string | null = null): Address => ({ name, address: email });
const recipient = (email: string): Recipient => ({ name: null, address: email });

function invalidRecipient(input: string): void {
  try {
    parseRecipient(input);
  } catch (error) {
    expect(error).toBeInstanceOf(ToolError);
    expect(error).toMatchObject({ code: 'INVALID_ARGUMENT' });
    return;
  }
  throw new Error(`Expected ${JSON.stringify(input)} to be rejected`);
}

describe('parseRecipient', () => {
  it.each([
    ['a@example.com', { name: null, address: 'a@example.com' }],
    ['Name <a@example.com>', { name: 'Name', address: 'a@example.com' }],
    ['"Quoted Name" <a@example.com>', { name: 'Quoted Name', address: 'a@example.com' }],
  ])('parses %s', (input, expected) => expect(parseRecipient(input)).toEqual(expected));

  it.each([
    'a@example.com\nBcc: b@example.com',
    'a@example.com\rBcc: b@example.com',
    'a@example.com, b@example.net',
    'Team: a@example.com;',
    '<>',
    'Bad <Name> <a@example.com>',
    '"Bad"Name <a@example.com>',
    'Bad\\Name <a@example.com>',
    '',
  ])('rejects unsafe or missing recipient %s', invalidRecipient);
});

describe('address normalization and deduplication', () => {
  it('lowercases the local part and converts IDN domains to punycode', () => {
    expect(normalizeAddress('User@Przykład.pl')).toBe('user@xn--przykad-rjb.pl');
  });

  it('removes case-insensitive duplicates and excluded addresses while keeping order', () => {
    const values = [
      recipient('First@example.com'),
      recipient('second@example.com'),
      recipient('FIRST@EXAMPLE.COM'),
    ];
    expect(dedupe(values, new Set(['second@example.com']))).toEqual([recipient('First@example.com')]);
  });
});

describe('replyRecipients', () => {
  const self = new Set(['self@example.com']);

  it('prefers Reply-To over From', () => {
    expect(
      replyRecipients(
        { from: [address('author@example.com')], replyTo: [address('reply@example.net')], to: [], cc: [] },
        self,
        false,
      ).to,
    ).toEqual([recipient('reply@example.net')]);
  });

  it('uses From when Reply-To is absent', () => {
    expect(
      replyRecipients({ from: [address('author@example.com')], replyTo: [], to: [], cc: [] }, self, false).to,
    ).toEqual([recipient('author@example.com')]);
  });

  it('replies to original To when the source From is self and has no Reply-To', () => {
    expect(
      replyRecipients(
        { from: [address('SELF@example.com')], replyTo: [], to: [address('recipient@example.net')], cc: [] },
        self,
        false,
      ).to,
    ).toEqual([recipient('recipient@example.net')]);
  });

  it('adds original To and Cc for reply-all without self, primary, or duplicates', () => {
    const result = replyRecipients(
      {
        from: [address('author@example.com')],
        replyTo: [address('reply@example.net')],
        to: [address('self@example.com'), address('reply@example.net'), address('to@example.org')],
        cc: [address('TO@example.org'), address('cc@example.org')],
      },
      self,
      true,
    );
    expect(result.to).toEqual([recipient('reply@example.net')]);
    expect(result.cc).toEqual([recipient('to@example.org'), recipient('cc@example.org')]);
  });

  it('drops invalid reply-all recipients and reports a warning', () => {
    const result = replyRecipients(
      {
        from: [address('author@example.com')],
        replyTo: [],
        to: [address('no-address', 'Missing')],
        cc: [address('valid@example.net'), address('bad address')],
      },
      self,
      true,
    );
    expect(result.cc).toEqual([recipient('valid@example.net')]);
    expect(result.warnings).toEqual(['Some original recipients had no valid address and were left out.']);
  });

  it('does not add addresses absent from To and Cc as Bcc-only recipients would be', () => {
    const result = replyRecipients(
      { from: [address('author@example.com')], replyTo: [], to: [], cc: [] },
      self,
      true,
    );
    expect([...result.to, ...result.cc]).toEqual([recipient('author@example.com')]);
  });
});
