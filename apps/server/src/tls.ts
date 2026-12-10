/**
 * Zero-dependency TLS certificate management for `@rp/server`.
 *
 * - Supports user-provided PEM cert/key files (`--tls-cert` / `--tls-key`).
 * - When none are supplied, generates and persists a self-signed ECDSA P-256 X.509 v3 certificate
 *   (`tls-cert.pem` + `tls-key.pem`, mode `0600`) using only `node:crypto` — no external `openssl`
 *   binary required.
 * - Exposes the lowercase hex SHA-256 fingerprint of the DER certificate (`tlsFingerprint`) so
 *   clients can pin self-signed servers securely during pairing.
 */
import { X509Certificate, createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as path from 'node:path';

export interface TlsMaterial {
  certPem: string;
  keyPem: string;
  /** Lowercase 64-char SHA-256 hex digest of the DER-encoded X.509 certificate. */
  fingerprintSha256: string;
  selfSigned: boolean;
}

export interface LoadTlsOptions {
  /** Directory to store auto-generated `tls-cert.pem` and `tls-key.pem`. */
  dir: string;
  /** Common Name embedded in an auto-generated certificate. */
  commonName?: string;
  /** Extra hostnames or IPs to include as Subject Alternative Names. */
  hosts?: string[];
  /** Optional path to a user-provided PEM certificate chain. */
  certFile?: string;
  /** Optional path to a user-provided PEM private key. */
  keyFile?: string;
}

/** Lowercase SHA-256 hex fingerprint of a PEM or DER X.509 certificate. */
export function certFingerprintSha256(certPemOrDer: string | Uint8Array): string {
  const x509 = new X509Certificate(certPemOrDer);
  return createHash('sha256').update(x509.raw).digest('hex');
}

/** Load user-supplied TLS cert/key or load/generate a persistent self-signed X.509 v3 certificate. */
export function loadOrCreateTls(opts: LoadTlsOptions): TlsMaterial {
  if (opts.certFile && opts.keyFile) {
    const certPem = fs.readFileSync(opts.certFile, 'utf8');
    const keyPem = fs.readFileSync(opts.keyFile, 'utf8');
    return {
      certPem,
      keyPem,
      fingerprintSha256: certFingerprintSha256(certPem),
      selfSigned: false,
    };
  }

  const certPath = path.join(opts.dir, 'tls-cert.pem');
  const keyPath = path.join(opts.dir, 'tls-key.pem');
  if (fs.existsSync(certPath) && fs.existsSync(keyPath)) {
    try {
      const certPem = fs.readFileSync(certPath, 'utf8');
      const keyPem = fs.readFileSync(keyPath, 'utf8');
      const x509 = new X509Certificate(certPem);
      // Regenerate if expired or within 30 days of expiry
      const validTo = Date.parse(x509.validTo);
      if (Number.isFinite(validTo) && validTo - Date.now() > 30 * 86_400_000) {
        return {
          certPem,
          keyPem,
          fingerprintSha256: createHash('sha256').update(x509.raw).digest('hex'),
          selfSigned: true,
        };
      }
    } catch {
      /* corrupt cert: regenerate below */
    }
  }

  const generated = generateSelfSignedCert({
    commonName: opts.commonName ?? 'rpchat-server',
    hosts: opts.hosts ?? [],
  });
  fs.mkdirSync(opts.dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(certPath, generated.certPem, { mode: 0o600, encoding: 'utf8' });
  fs.writeFileSync(keyPath, generated.keyPem, { mode: 0o600, encoding: 'utf8' });
  try {
    fs.chmodSync(certPath, 0o600);
    fs.chmodSync(keyPath, 0o600);
  } catch {
    /* best effort */
  }
  return generated;
}

/** Generate a standards-compliant self-signed ECDSA P-256 X.509 v3 certificate in pure Node.js. */
export function generateSelfSignedCert(opts: { commonName: string; hosts?: string[]; validDays?: number }): TlsMaterial {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;

  // Positive 16-byte serial number (clear MSB)
  const serialBytes = randomBytes(16);
  serialBytes[0] = (serialBytes[0]! & 0x7f) | 0x01;

  // ecdsa-with-SHA256 (1.2.840.10045.4.3.2)
  const algId = derSequence([derOid([1, 2, 840, 10045, 4, 3, 2])]);

  // Subject & Issuer: CN=<commonName>
  const cn = opts.commonName.slice(0, 64) || 'rpchat-server';
  const name = derSequence([
    derSet([derSequence([derOid([2, 5, 4, 3]), derUtf8(cn)])]),
  ]);

  const now = Date.now();
  const notBefore = new Date(now - 3600_000); // 1h back for clock skew
  const notAfter = new Date(now + (opts.validDays ?? 3650) * 86_400_000);
  const validity = derSequence([derGeneralizedTime(notBefore), derGeneralizedTime(notAfter)]);

  // Build Subject Alternative Names (always include localhost, 127.0.0.1, ::1)
  const dnsNames = new Set<string>(['localhost']);
  const ipAddrs = new Set<string>(['127.0.0.1', '::1']);
  for (const h of opts.hosts ?? []) {
    const clean = h.trim();
    if (!clean || clean === '0.0.0.0' || clean === '::') continue;
    if (net.isIP(clean)) ipAddrs.add(clean);
    else dnsNames.add(clean);
  }
  const sanEntries: Buffer[] = [];
  for (const d of dnsNames) {
    sanEntries.push(derTag(0x82, Buffer.from(d, 'ascii')));
  }
  for (const ip of ipAddrs) {
    const rawIp = encodeIp(ip);
    if (rawIp) sanEntries.push(derTag(0x87, rawIp));
  }

  // basicConstraints (2.5.29.19): CA=FALSE (or TRUE for self-signed trust)
  const extBasicConstraints = derSequence([
    derOid([2, 5, 29, 19]),
    derBoolean(true),
    derOctetString(derSequence([derBoolean(true)])),
  ]);
  // keyUsage (2.5.29.15): digitalSignature (bit 0) + keyCertSign (bit 5)
  const extKeyUsage = derSequence([
    derOid([2, 5, 29, 15]),
    derBoolean(true),
    derOctetString(derBitString(Buffer.from([0x84]), 2)),
  ]);
  // extKeyUsage (2.5.29.37): serverAuth (1.3.6.1.5.5.7.3.1)
  const extServerAuth = derSequence([
    derOid([2, 5, 29, 37]),
    derOctetString(derSequence([derOid([1, 3, 6, 1, 5, 5, 7, 3, 1])])),
  ]);
  // subjectAltName (2.5.29.17)
  const extSan = derSequence([
    derOid([2, 5, 29, 17]),
    derOctetString(derSequence(sanEntries)),
  ]);

  const extensions = derTag(0xa3, derSequence([extBasicConstraints, extKeyUsage, extServerAuth, extSan]));

  const tbsCertificate = derSequence([
    derTag(0xa0, derInteger(Buffer.from([0x02]))), // version v3 (2)
    derInteger(serialBytes),
    algId,
    name,
    validity,
    name,
    spkiDer,
    extensions,
  ]);

  const signature = sign('sha256', tbsCertificate, privateKey);
  const certDer = derSequence([tbsCertificate, algId, derBitString(signature, 0)]);

  const b64 = certDer.toString('base64');
  const lines = b64.match(/.{1,64}/g) ?? [b64];
  const certPem = `-----BEGIN CERTIFICATE-----\n${lines.join('\n')}\n-----END CERTIFICATE-----\n`;

  // Sanity-check with Node's X509Certificate parser
  const parsed = new X509Certificate(certPem);
  return {
    certPem,
    keyPem,
    fingerprintSha256: createHash('sha256').update(parsed.raw).digest('hex'),
    selfSigned: true,
  };
}

// ---- minimal DER ASN.1 helpers ----------------------------------------------

function derLength(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len]);
  const bytes: number[] = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLength(content.length), content]);
}

function derSequence(items: Buffer[]): Buffer {
  return derTag(0x30, Buffer.concat(items));
}

function derSet(items: Buffer[]): Buffer {
  return derTag(0x31, Buffer.concat(items));
}

function derBoolean(v: boolean): Buffer {
  return derTag(0x01, Buffer.from([v ? 0xff : 0x00]));
}

function derInteger(bytes: Buffer): Buffer {
  let buf = bytes;
  while (buf.length > 1 && buf[0] === 0 && (buf[1]! & 0x80) === 0) buf = buf.subarray(1);
  if ((buf[0]! & 0x80) !== 0) buf = Buffer.concat([Buffer.from([0x00]), buf]);
  return derTag(0x02, buf);
}

function derBitString(bytes: Buffer, unusedBits: number): Buffer {
  return derTag(0x03, Buffer.concat([Buffer.from([unusedBits]), bytes]));
}

function derOctetString(bytes: Buffer): Buffer {
  return derTag(0x04, bytes);
}

function derUtf8(str: string): Buffer {
  return derTag(0x0c, Buffer.from(str, 'utf8'));
}

function derOid(arcs: number[]): Buffer {
  const out: number[] = [arcs[0]! * 40 + arcs[1]!];
  for (let i = 2; i < arcs.length; i++) {
    let v = arcs[i]!;
    const stack: number[] = [v & 0x7f];
    v >>>= 7;
    while (v > 0) {
      stack.unshift((v & 0x7f) | 0x80);
      v >>>= 7;
    }
    out.push(...stack);
  }
  return derTag(0x06, Buffer.from(out));
}

function derGeneralizedTime(date: Date): Buffer {
  const pad = (n: number, w = 2) => String(n).padStart(w, '0');
  const s =
    pad(date.getUTCFullYear(), 4) +
    pad(date.getUTCMonth() + 1) +
    pad(date.getUTCDate()) +
    pad(date.getUTCHours()) +
    pad(date.getUTCMinutes()) +
    pad(date.getUTCSeconds()) +
    'Z';
  return derTag(0x18, Buffer.from(s, 'ascii'));
}

function encodeIp(ip: string): Buffer | undefined {
  if (net.isIPv4(ip)) {
    const parts = ip.split('.').map(Number);
    if (parts.length === 4 && parts.every((n) => n >= 0 && n <= 255)) return Buffer.from(parts);
    return undefined;
  }
  if (net.isIPv6(ip)) {
    // Expand :: shorthand into 8 16-bit groups
    const [leftRaw, rightRaw] = ip.split('::');
    const left = leftRaw ? leftRaw.split(':').filter(Boolean) : [];
    const right = rightRaw ? rightRaw.split(':').filter(Boolean) : [];
    const missing = 8 - (left.length + right.length);
    if (missing < 0) return undefined;
    const groups = [...left, ...Array<string>(missing).fill('0'), ...right];
    if (groups.length !== 8) return undefined;
    const out = Buffer.alloc(16);
    for (let i = 0; i < 8; i++) out.writeUInt16BE(parseInt(groups[i]!, 16), i * 2);
    return out;
  }
  return undefined;
}
