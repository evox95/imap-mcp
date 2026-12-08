import { describe, expect, it } from 'vitest';
import { FolderPolicy, samePath, validateFolderArgument } from '../../src/imap/folders.js';

describe('folder matching', () => {
  it('folds INBOX case with ASCII rules only', () => {
    expect(samePath('inbox', 'INBOX')).toBe(true);
    expect(samePath('InBoX', 'INBOX')).toBe(true);
    // Dotless i upper-cases to "I" in JavaScript; it must not alias INBOX.
    expect(samePath('ınbox', 'INBOX')).toBe(false);
    expect(new FolderPolicy(['ınbox']).isAllowed('INBOX')).toBe(false);
  });

  it('compares other names exactly, without Unicode normalization', () => {
    const nfc = 'Zażółć';
    const nfd = nfc.normalize('NFD');
    expect(nfc).not.toBe(nfd);
    expect(samePath(nfc, nfd)).toBe(false);
    expect(new FolderPolicy([nfc]).isAllowed(nfd)).toBe(false);
    expect(new FolderPolicy([nfc]).isAllowed(nfc)).toBe(true);
    expect(new FolderPolicy(['Archive']).isAllowed('archive')).toBe(false);
    expect(new FolderPolicy(['Archive']).isAllowed('Archive/')).toBe(false);
  });

  it('allows everything only with a lone "*"', () => {
    expect(new FolderPolicy(['*']).isAllowed('Anything/Nested')).toBe(true);
  });

  it('rejects wildcards and control characters in arguments', () => {
    for (const bad of ['*', 'Arch%', 'a\r\nb', '', 'x'.repeat(1001)]) {
      expect(() => validateFolderArgument(bad)).toThrow();
    }
  });
});
