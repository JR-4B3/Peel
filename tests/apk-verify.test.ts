// The hi-res player runs Apple Music's APK without Android, so Peel checks the APK's signature
// itself before ATL loads it (src/apk-verify.ts). These tests sign small APKs the way apksigner
// does, with throwaway certificates from openssl, and change them in the ways an attacker could.
import { afterAll, expect, test } from "bun:test";
import { createHash, createPrivateKey, sign, X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApkError, verifyApk } from "../src/apk-verify";

const dir = mkdtempSync(join(tmpdir(), "peel-apk-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const openssl = !!Bun.which("openssl");

function certificate(name: string) {
  const key = join(dir, `${name}.key`), cert = join(dir, `${name}.der`);
  const made = Bun.spawnSync(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-subj", `/CN=${name}`, "-days", "2",
    "-keyout", key, "-outform", "DER", "-out", cert], { stderr: "pipe" });
  if (made.exitCode !== 0) throw new Error(made.stderr.toString());
  const der = readFileSync(cert);
  return { der, key: createPrivateKey(readFileSync(key)), fingerprint: createHash("sha256").update(der).digest("hex").toUpperCase().match(/../g)!.join(":") };
}
type Signer = ReturnType<typeof certificate>;

const u32 = (value: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(value); return b; };
const u64 = (value: number) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(value)); return b; };
const prefixed = (...parts: Buffer[]) => { const body = Buffer.concat(parts); return Buffer.concat([u32(body.length), body]); };

// A ZIP with one stored file.
function zip(content: string) {
  const name = Buffer.from("classes.dex"), data = Buffer.from(content);
  const local = Buffer.concat([u32(0x04034b50), Buffer.from([20, 0, 0, 0, 0, 0, 0, 0, 0, 0]), u32(0), u32(data.length), u32(data.length),
    Buffer.from([name.length, 0, 0, 0]), name, data]);
  const central = Buffer.concat([u32(0x02014b50), Buffer.from([20, 0, 20, 0, 0, 0, 0, 0, 0, 0, 0, 0]), u32(0), u32(data.length), u32(data.length),
    Buffer.from([name.length, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]), u32(0), name]);
  const end = Buffer.concat([u32(0x06054b50), Buffer.from([0, 0, 0, 0, 1, 0, 1, 0]), u32(central.length), u32(local.length), Buffer.from([0, 0])]);
  return { contents: local, central, end };
}

// The chunked SHA-256 digest of the signed parts, as src/apk-verify.ts and Android compute it.
function digest(parts: Buffer[]) {
  const chunks = parts.flatMap(part => { const out = []; for (let at = 0; at < part.length; at += 1 << 20) out.push(part.subarray(at, at + (1 << 20))); return out; });
  const top = createHash("sha256").update(Buffer.concat([Buffer.from([0x5a]), u32(chunks.length)]));
  for (const chunk of chunks) top.update(createHash("sha256").update(Buffer.concat([Buffer.from([0xa5]), u32(chunk.length), chunk])).digest());
  return top.digest();
}

// A v2 or v3 signer block for the ZIP's contents. The scheme decides the block ID and v3's SDK range.
function signerBlock(scheme: "v2" | "v3", signer: Signer, parts: { contents: Buffer; central: Buffer; end: Buffer }, blockOffset: number, keyOf = signer) {
  const end = Buffer.from(parts.end); end.writeUInt32LE(blockOffset, 16);
  const digests = prefixed(prefixed(u32(0x0103), prefixed(digest([parts.contents, parts.central, end]))));
  const sdk = scheme === "v3" ? Buffer.concat([u32(24), u32(0x7fffffff)]) : Buffer.alloc(0);
  const signedData = Buffer.concat([digests, prefixed(prefixed(signer.der)), sdk, prefixed()]);
  const signature = sign("sha256", signedData, keyOf.key);
  const publicKey = new X509Certificate(signer.der).publicKey.export({ type: "spki", format: "der" });
  const one = prefixed(prefixed(signedData), sdk, prefixed(prefixed(u32(0x0103), prefixed(signature))), prefixed(publicKey));
  return { id: scheme === "v2" ? 0x7109871a : 0xf05368c0, value: prefixed(one) };
}

function apk(name: string, blocks: (parts: ReturnType<typeof zip>, offset: number) => { id: number; value: Buffer }[], content = "dex") {
  const parts = zip(content);
  const offset = parts.contents.length;
  const pairs = Buffer.concat(blocks(parts, offset).map(({ id, value }) => Buffer.concat([u64(value.length + 4), u32(id), value])));
  const size = pairs.length + 8 + 16;
  const block = Buffer.concat([u64(size), pairs, u64(size), Buffer.from("APK Sig Block 42")]);
  const end = Buffer.from(parts.end); end.writeUInt32LE(offset + block.length, 16);
  const path = join(dir, name);
  writeFileSync(path, Buffer.concat([parts.contents, block, parts.central, end]));
  return path;
}

const failure = (path: string, expected: string) => {
  try { verifyApk(path, apple.fingerprint); } catch (error) { expect(error).toBeInstanceOf(ApkError); expect((error as Error).message).toContain(expected); return; }
  throw new Error(`${path} passed`);
};
const apple = openssl ? certificate("apple") : (undefined as unknown as Signer), someone = openssl ? certificate("someone") : (undefined as unknown as Signer);

test.skipIf(!openssl)("an APK signed by the expected certificate in v2 and v3 passes", () => {
  const path = apk("good.apk", (parts, offset) => [signerBlock("v2", apple, parts, offset), signerBlock("v3", apple, parts, offset)]);
  expect(() => verifyApk(path, apple.fingerprint)).not.toThrow();
});

test.skipIf(!openssl)("a changed byte, another signer, a forged signature or a missing block fails", () => {
  // The contents differ from what was signed.
  const good = apk("changed.apk", (parts, offset) => [signerBlock("v2", apple, parts, offset)]);
  const bytes = readFileSync(good); bytes[40] ^= 1; writeFileSync(good, bytes);
  failure(good, "do not match");
  // Another certificate signs the v3 block beside Apple's v2 block: Android would install it as
  // someone else's app.
  failure(apk("v3-someone.apk", (parts, offset) => [signerBlock("v2", apple, parts, offset), signerBlock("v3", someone, parts, offset)]), "v3 signer is not the expected certificate");
  // Apple's certificate copied in, signed with another key.
  failure(apk("forged.apk", (parts, offset) => [signerBlock("v2", apple, parts, offset, someone)]), "signature does not verify");
  // No v2 or v3 block at all: a JAR signature alone is not accepted.
  const parts = zip("dex");
  writeFileSync(join(dir, "jar-only.apk"), Buffer.concat([parts.contents, parts.central, parts.end]));
  failure(join(dir, "jar-only.apk"), "no APK signing block");
  failure(apk("empty-block.apk", () => []), "no v2 or v3 signature");
});

test.skipIf(!openssl)("a signer whose public key is not valid DER fails as an APK error", () => {
  const path = apk("bad-key.apk", (parts, offset) => {
    const { value } = signerBlock("v2", apple, parts, offset);
    // The public key is the signer's last field; garbage of the same length takes its place.
    const broken = Buffer.from(value), keyLength = new X509Certificate(apple.der).publicKey.export({ type: "spki", format: "der" }).length;
    broken.fill(0x41, broken.length - keyLength);
    return [{ id: 0x7109871a, value: broken }];
  });
  failure(path, "malformed");
});
