import { describe, expect, it } from 'vitest';
import { sampleContent } from '../testing';
import { checkApplePass } from './check';

const IDENTITY = { passTypeIdentifier: 'pass.test.loyalty', teamIdentifier: 'TEAM123456' };
const BUILT_AT = new Date('2026-06-01T09:00:00Z');

describe('checking a pass with no certificate from Apple', () => {
  it('passes a well-formed pass, and does not claim anybody vouches for it', async () => {
    const verdict = await checkApplePass(sampleContent(), IDENTITY, { builtAt: BUILT_AT });

    expect(verdict.problems).toEqual([]);
    expect(verdict.valid).toBe(true);
    expect(verdict.files).toEqual(
      expect.arrayContaining(['pass.json', 'manifest.json', 'signature']),
    );
    // Signed, and verified against the key in the archive; whose key it is was
    // not checked, because no certificate Apple issued was there to check.
    expect(verdict.signature).toMatchObject({ present: true, verified: true, chainChecked: false });
    expect(verdict.passJson).toMatchObject(IDENTITY);
  });

  it('fails a deliberately wrong pass, and names every rule it breaks', async () => {
    const wrong = sampleContent({
      primary: [
        { key: 'reward', value: '1' },
        { key: 'other', value: '2' },
      ],
      secondary: [
        { key: 'member', value: 'Ana' },
        { key: 'member', value: 'Ion' },
      ],
    });

    const verdict = await checkApplePass(wrong, IDENTITY, { builtAt: BUILT_AT });

    expect(verdict.valid).toBe(false);
    expect(verdict.problems.map((problem) => problem.rule)).toEqual(
      expect.arrayContaining(['fieldCounts', 'fieldKeysUnique']),
    );
    // Nothing is built from content that breaks a rule.
    expect(verdict.files).toEqual([]);
  });

  it('checks a second identity with a certificate of its own', async () => {
    const other = { passTypeIdentifier: 'pass.test.ticket', teamIdentifier: 'TEAM654321' };

    const first = await checkApplePass(sampleContent(), IDENTITY, { builtAt: BUILT_AT });
    const second = await checkApplePass(sampleContent(), other, { builtAt: BUILT_AT });

    expect(first.passJson).toMatchObject(IDENTITY);
    expect(second.passJson).toMatchObject(other);
    expect(second.signature.signer).not.toEqual(first.signature.signer);
  });
});
