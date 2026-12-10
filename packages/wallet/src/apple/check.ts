import { now } from '@birtalanrobert/clock';
import type { PassContent } from '../content';
import { buildPkPass } from './build';
import { generateDevelopmentCertificate, type CertificateAndKey } from './development-certificate';
import { validateContent } from './validate';
import { verifyPkPass, type PassVerdict } from './verify';

/** Who the pass says it is from, as a Pass Type ID certificate would. */
export interface CheckIdentity {
  /** e.g. `pass.com.example.loyalty`. */
  passTypeIdentifier: string;
  /** The ten-character team identifier. */
  teamIdentifier: string;
}

export interface CheckOptions {
  /** The moment written into the archive. Left out, the installed time source. */
  builtAt?: Date;
}

/**
 * Checks a pass against Apple's format, with no certificate from Apple.
 *
 * A product that has no paid developer account yet — or a test suite, or a
 * local build — still needs to know that the pass it will one day sign is one
 * a device would accept. This builds the archive exactly as a signed one is
 * built, with a development certificate made for the purpose, and runs every
 * rule over the result: `pass.json`, the images, the manifest, the signature's
 * structure.
 *
 * **A valid verdict means Apple's format, not Apple's trust.** The signature
 * verifies and nothing says whose it is (`signature.chainChecked` is false), so
 * no device would install this archive. Which certificate Apple issued is the
 * one question only the real certificate answers; `verifyPkPass` with Apple's
 * root answers it once there is one.
 *
 * Problems in the content are reported, not thrown: nothing is built from
 * content that breaks a rule, and the verdict lists every rule it breaks.
 */
export async function checkApplePass(
  content: PassContent,
  identity: CheckIdentity,
  options: CheckOptions = {},
): Promise<PassVerdict> {
  const problems = validateContent(content);
  if (problems.length > 0) {
    return {
      valid: false,
      problems,
      files: [],
      signature: { present: false, verified: false, chainChecked: false },
    };
  }

  const builtAt = options.builtAt ?? now();
  const certificate = await developmentCertificateFor(identity, builtAt);
  const pass = await buildPkPass(
    content,
    { certificate: certificate.certificatePem, privateKey: certificate.privateKeyPem },
    { builtAt },
  );

  return verifyPkPass(pass.bytes);
}

/**
 * One development certificate per identity per process.
 *
 * Making one generates an RSA key, which is the slow part of a check by an
 * order of magnitude; a product checking every pass it builds should not pay
 * that per pass. It is made again once the moment checked falls outside it,
 * which an adjustable clock can do.
 *
 * Unbounded on purpose: an identity is a pass type identifier and a team, which
 * a deployment configures, a handful at most, and never something a customer
 * or a tenant supplies.
 */
const certificates = new Map<
  string,
  { validFrom: Date; validTo: Date; made: Promise<CertificateAndKey> }
>();

const DAY_MS = 86_400_000;

function developmentCertificateFor(identity: CheckIdentity, at: Date): Promise<CertificateAndKey> {
  const key = JSON.stringify([identity.passTypeIdentifier, identity.teamIdentifier]);
  const held = certificates.get(key);
  if (held && held.validFrom <= at && at < held.validTo) return held.made;

  const validFrom = new Date(at.getTime() - DAY_MS);
  const validTo = new Date(at.getTime() + 365 * DAY_MS);
  const made = generateDevelopmentCertificate({
    passTypeIdentifier: identity.passTypeIdentifier,
    teamIdentifier: identity.teamIdentifier,
    organisation: 'Format check, not issued by Apple',
    validFrom,
    validTo,
  });
  /* A failed generation is not kept, so the next check tries again. */
  made.catch(() => certificates.delete(key));
  certificates.set(key, { validFrom, validTo, made });
  return made;
}
