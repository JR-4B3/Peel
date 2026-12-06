// Verifies an APK the way Android does before it installs one, for the hi-res player, which runs
// Apple Music's APK without Android: every APK Signature Scheme v2 and v3 block must hold a valid
// signature over the APK's contents, made with the expected certificate. Android checks the
// newest scheme an APK carries. Checking every v2 and v3 block, and requiring at least one, means
// a JAR-only APK, a changed byte anywhere outside the signing block, or a block by another signer
// all fail.
//
// The format: https://source.android.com/docs/security/features/apksigning/v2 and .../v3.
import { createHash, createPublicKey, verify, X509Certificate, constants } from "node:crypto";
import { openSync, readSync, closeSync, fstatSync } from "node:fs";

const MAGIC = "APK Sig Block 42";
const SCHEMES: Record<number, string> = { 0x7109871a: "v2", 0xf05368c0: "v3", 0x1b93ad61: "v3.1" };
// Signature algorithm IDs: the digest the content is hashed with and how the signature is checked.
const ALGORITHMS: Record<number, { digest: "sha256" | "sha512"; key: "rsa" | "rsa-pss" | "ec" | "dsa" }> = {
  0x0101: { digest: "sha256", key: "rsa-pss" }, 0x0102: { digest: "sha512", key: "rsa-pss" },
  0x0103: { digest: "sha256", key: "rsa" }, 0x0104: { digest: "sha512", key: "rsa" },
  0x0201: { digest: "sha256", key: "ec" }, 0x0202: { digest: "sha512", key: "ec" },
  0x0301: { digest: "sha256", key: "dsa" },
};

export class ApkError extends Error {}

// A view of one length-prefixed value, read with bounds checks.
class Reader {
  constructor(private data: Buffer, private at = 0, private end = data.length) {}
  get left() { return this.end - this.at; }
  u32() { this.need(4); const value = this.data.readUInt32LE(this.at); this.at += 4; return value; }
  u64() { this.need(8); const value = Number(this.data.readBigUInt64LE(this.at)); this.at += 8; return value; }
  bytes(length: number) { this.need(length); const value = this.data.subarray(this.at, this.at + length); this.at += length; return value; }
  // A uint32 length and that many bytes, as a reader of its own.
  prefixed() { const length = this.u32(); this.need(length); const inner = new Reader(this.data, this.at, this.at + length); this.at += length; return inner; }
  rest() { return this.bytes(this.left); }
  private need(length: number) { if (length < 0 || this.at + length > this.end) throw new ApkError("the signing block is truncated"); }
}

function read(fd: number, at: number, length: number) {
  const buffer = Buffer.alloc(length);
  if (readSync(fd, buffer, 0, length, at) !== length) throw new ApkError("the file is truncated");
  return buffer;
}

// The chunked digest of the APK's contents: everything before the signing block, the central
// directory, and the end record with the directory's offset pointing at the signing block.
function contentDigest(fd: number, sections: [number, number][], eocd: Buffer, algorithm: "sha256" | "sha512") {
  const chunk = 1 << 20, digests: Buffer[] = [];
  const add = (data: Buffer) => {
    const header = Buffer.alloc(5); header[0] = 0xa5; header.writeUInt32LE(data.length, 1);
    digests.push(createHash(algorithm).update(header).update(data).digest());
  };
  for (const [start, end] of sections) for (let at = start; at < end; at += chunk) add(read(fd, at, Math.min(chunk, end - at)));
  for (let at = 0; at < eocd.length; at += chunk) add(eocd.subarray(at, at + chunk));
  const header = Buffer.alloc(5); header[0] = 0x5a; header.writeUInt32LE(digests.length, 1);
  const top = createHash(algorithm).update(header);
  for (const digest of digests) top.update(digest);
  return top.digest();
}

const fingerprint = (der: Buffer) => createHash("sha256").update(der).digest("hex").toUpperCase().match(/../g)!.join(":");

// Throws ApkError unless the APK at path is signed by the certificate with this SHA-256 (in the
// "AA:BB:..." form) in every v2 and v3 block it has, and has at least one.
export function verifyApk(path: string, certificate: string) {
  const fd = openSync(path, "r");
  try {
    check(fd, certificate);
  } catch (error) {
    // Node's DER and key parsers throw their own errors on malformed certificates and keys.
    throw error instanceof ApkError ? error : new ApkError(`the signature data is malformed: ${(error as Error).message}`);
  } finally { closeSync(fd); }
}

function check(fd: number, certificate: string) {
  const size = fstatSync(fd).size;
  const tailLength = Math.min(size, 65535 + 22), tail = read(fd, size - tailLength, tailLength);
  let eocdAt = -1;
  for (let at = tail.length - 22; at >= 0; at--) {
    if (tail.readUInt32LE(at) === 0x06054b50 && at + 22 + tail.readUInt16LE(at + 20) === tail.length) { eocdAt = at; break; }
  }
  if (eocdAt < 0) throw new ApkError("not a ZIP file");
  const eocd = Buffer.from(tail.subarray(eocdAt));
  const cdSize = eocd.readUInt32LE(12), cdOffset = eocd.readUInt32LE(16);
  if (cdOffset + cdSize !== size - tailLength + eocdAt) throw new ApkError("the central directory is not where the end record says");
  if (cdOffset < 32) throw new ApkError("no APK signing block");
  const footer = read(fd, cdOffset - 24, 24);
  if (footer.subarray(8).toString("latin1") !== MAGIC) throw new ApkError("no APK signing block (JAR-only signatures are not accepted)");
  const blockSize = Number(footer.readBigUInt64LE(0)), blockStart = cdOffset - blockSize - 8;
  if (blockSize < 24 || blockStart < 0) throw new ApkError("the signing block has an invalid size");
  const block = read(fd, blockStart, blockSize + 8);
  if (Number(block.readBigUInt64LE(0)) !== blockSize) throw new ApkError("the signing block's two sizes differ");
  // The end record as it was signed: with the central directory directly after the contents.
  const signedEocd = Buffer.from(eocd); signedEocd.writeUInt32LE(blockStart, 16);
  const sections: [number, number][] = [[0, blockStart], [cdOffset, cdOffset + cdSize]];
  const digests = new Map<string, Buffer>();
  const pairs = new Reader(block, 8, block.length - 24);
  let found = 0;
  while (pairs.left > 0) {
    const length = pairs.u64(), id = pairs.u32(), value = pairs.bytes(length - 4);
    const scheme = SCHEMES[id];
    if (!scheme) continue;
    found++;
    const signers = new Reader(value).prefixed();
    if (!signers.left) throw new ApkError(`the ${scheme} block has no signer`);
    while (signers.left) {
      const signer = signers.prefixed();
      const signedData = signer.prefixed(), signedBytes = signedData.rest();
      if (scheme !== "v2") { signer.u32(); signer.u32(); } // minimum and maximum SDK
      const signatures = signer.prefixed(), publicKey = signer.prefixed().rest();
      // The signed data: digests, certificates, then (v3) the SDK range and attributes.
      const data = new Reader(signedBytes), digestList = data.prefixed(), certificates = data.prefixed();
      const firstCertificate = certificates.prefixed().rest();
      if (fingerprint(firstCertificate) !== certificate.toUpperCase()) throw new ApkError(`the ${scheme} signer is not the expected certificate`);
      const key = createPublicKey({ key: publicKey, format: "der", type: "spki" });
      if (!new X509Certificate(firstCertificate).publicKey.equals(key)) throw new ApkError(`the ${scheme} public key is not the certificate's`);
      // The strongest supported signature is checked, as Android does.
      let best: { id: number; signature: Buffer } | undefined;
      while (signatures.left) {
        const entry = signatures.prefixed(), algorithm = entry.u32(), signature = entry.prefixed().rest();
        if (ALGORITHMS[algorithm] && (!best || (ALGORITHMS[algorithm]!.digest === "sha512" && ALGORITHMS[best.id]!.digest !== "sha512"))) best = { id: algorithm, signature };
      }
      if (!best) throw new ApkError(`the ${scheme} signer has no supported signature`);
      const algorithm = ALGORITHMS[best.id]!;
      const options = algorithm.key === "rsa-pss"
        ? { key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: algorithm.digest === "sha256" ? 32 : 64 }
        : { key };
      if (!verify(algorithm.digest, signedBytes, options, best.signature)) throw new ApkError(`the ${scheme} signature does not verify`);
      let expected: Buffer | undefined;
      while (digestList.left) {
        const entry = digestList.prefixed(), id = entry.u32(), digest = entry.prefixed().rest();
        if (id === best.id) expected = digest;
      }
      if (!expected) throw new ApkError(`the ${scheme} signer has no digest for its signature`);
      const name = algorithm.digest;
      if (!digests.has(name)) digests.set(name, contentDigest(fd, sections, signedEocd, name));
      if (!digests.get(name)!.equals(expected)) throw new ApkError(`the APK's contents do not match its ${scheme} signature`);
    }
  }
  if (!found) throw new ApkError("no v2 or v3 signature");
}

if (import.meta.main) {
  const [expect, ...files] = process.argv.slice(2);
  for (const file of files) {
    try { verifyApk(file, expect!); console.log(`ok ${file}`); }
    catch (error) { console.log(`FAIL ${file}: ${(error as Error).message}`); process.exitCode = 1; }
  }
}
