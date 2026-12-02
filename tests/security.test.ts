import { afterEach, expect, setSystemTime, test } from "bun:test";
import { createSocket } from "node:dgram";
import { mkdtemp, rm } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BoxRenderable, TextRenderable, fg, t } from "@opentui/core";
import { createTestRenderer } from "@opentui/core/testing";
import { artworkHost } from "../src/artwork";
import { DeviceNetwork } from "../src/devices";
import { Ephemeral, commitment } from "../src/link";
import { printable } from "../src/ui/printable";

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });

const local = { send: async () => null, summary: async () => undefined, pause: async () => {} };
async function network(options: Partial<ConstructorParameters<typeof DeviceNetwork>[0]> = {}) {
  const dir = await mkdtemp(join(tmpdir(), "peel-security-"));
  const created = new DeviceNetwork({ local, dir, name: "Victim", port: 0, discovery: false, announceEvery: 100000, ...options });
  await created.start();
  cleanup.push(() => rm(dir, { recursive: true, force: true }), () => created.close());
  return created;
}

test("text drawn on screen loses the control characters that would reach the terminal", async () => {
  expect(printable("A\x1b]52;c;aGk=\x07B\u009b31mC\r\x7fD")).toBe("A]52;c;aGk=B31mCD");
  expect(printable("line\nnext\tcell")).toBe("line\nnext\tcell");

  const { renderer, renderOnce, captureCharFrame } = await createTestRenderer({ width: 40, height: 6 });
  cleanup.push(() => renderer.destroy());
  const box = new BoxRenderable(renderer, { border: true, title: "T\x1b]0;title\x07", width: 40, height: 5 });
  box.add(new TextRenderable(renderer, { content: "A\x1b]0;name\x07B" }));
  box.add(new TextRenderable(renderer, { content: t`${fg("#ff0000")("S\x1b]52;c;aGk=\x07Y")}` }));
  renderer.root.add(box);
  await renderOnce();
  const frame = captureCharFrame();
  expect(frame).toContain("A]0;nameB");
  expect(frame).toContain("S]52;c;aGk=Y");
  expect(frame).toContain("T]0;title");
  expect(frame).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/);
});

test("covers load only from Apple's image servers over HTTPS", () => {
  expect(artworkHost("https://is1-ssl.mzstatic.com/image/thumb/Music/x/{w}x{h}bb.jpg")).toBe(true);
  for (const url of ["http://is1-ssl.mzstatic.com/x.jpg", "https://127.0.0.1/x.jpg", "https://192.168.1.1/x.jpg", "https://localhost/x.jpg",
    "https://mzstatic.com.example.org/x.jpg", "https://user:pass@is1.mzstatic.com/x.jpg", "https://is1.mzstatic.com:8443/x.jpg", "file:///etc/passwd", "not a url"])
    expect(artworkHost(url)).toBe(false);
});

test("a nearby announcement from loopback is ignored", async () => {
  const discoveryPort = 20000 + Math.floor(Math.random() * 20000);
  const victim = await network({ discovery: true, discoveryPort });
  const udp = createSocket("udp4");
  cleanup.push(() => udp.close());
  const announce = (id: string, name: string) => udp.send(Buffer.from(JSON.stringify({ peel: 1, id, name, port: 4000, keys: victim.groupKeys.map(key => key.id) })), discoveryPort, "127.0.0.1");
  announce("loopback-device-1", "Loopback");
  await Bun.sleep(300);
  // The announcement came from 127.0.0.1, so it lists no device and Peel connects nowhere.
  expect(victim.views().filter(device => !device.self)).toEqual([]);
});

test("device names with control characters are refused when the network reads them", async () => {
  const victim = await network({ allowOwnAddresses: true, discovery: true, discoveryPort: 20000 + Math.floor(Math.random() * 20000) });
  const udp = createSocket("udp4");
  cleanup.push(() => udp.close());
  const port = (victim as any).options.discoveryPort;
  udp.send(Buffer.from(JSON.stringify({ peel: 1, id: "escape-device-1", name: "Evil \x1b]52;c;aGk=\x07", port: 4000, keys: [] })), port, "127.0.0.1");
  udp.send(Buffer.from(JSON.stringify({ peel: 1, id: "plain-device-1", name: "Kitchen", port: 4000, keys: [] })), port, "127.0.0.1");
  for (let count = 0; count < 100 && !victim.views().some(device => device.name === "Kitchen"); count++) await Bun.sleep(10);
  expect(victim.views().map(device => device.name)).toContain("Kitchen");
  expect(victim.views().some(device => device.id === "escape-device-1")).toBe(false);
});

test("a compromised device cannot push the claim out of reach, so playback cannot be locked for good", async () => {
  const victim = await network(), other = await network();
  // The clock stands still, so the limit is checked to the exact generation.
  const now = Math.floor(Date.now() / 1000) + 10, window = 60, attacker = "z".repeat(64);
  setSystemTime(new Date(now * 1000));
  cleanup.push(() => setSystemTime());
  // One claim with the largest generation there is would never be out-claimed. It is refused.
  victim.adopt({ device: attacker, generation: 2 ** 40 - 1 });
  expect(victim.claim.generation).toBe(0);
  // Claiming again and again only reaches a minute ahead of the clock, however many claims are sent.
  for (let generation = now; generation <= now + window + 2; generation++) victim.adopt({ device: attacker, generation });
  expect(victim.claim).toEqual({ device: attacker, generation: now + window });
  other.adopt(victim.claim);
  expect(other.claim).toEqual({ device: attacker, generation: now + window });
  // The next real move is newer. The other devices take it once a second has passed, and the
  // regular status check repeats it until they do.
  victim.claimOutput(victim.id);
  other.adopt(victim.claim);
  expect(other.claim.device).toBe(attacker);
  setSystemTime(new Date((now + 1) * 1000));
  other.adopt(victim.claim);
  expect(other.claim).toEqual({ device: victim.id, generation: now + window + 1 });
});

test("a device far behind catches up with any real claim, however many moves the group made", async () => {
  const fresh = await network();
  fresh.adopt({ device: "busy-group-device", generation: 200000 });
  expect(fresh.claim).toEqual({ device: "busy-group-device", generation: 200000 });
});

test("a stored claim a compromised device once pushed to the maximum heals on the next start", async () => {
  const dir = await mkdtemp(join(tmpdir(), "peel-heal-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  await Bun.write(join(dir, "devices.json"), JSON.stringify({ id: "healing-device-1", keys: [], known: [], output: { device: "z".repeat(64), generation: 2 ** 40 - 1 } }));
  const healed = await network({ dir });
  expect(healed.claim).toEqual({ device: "healing-device-1", generation: 0 });
});

test("gossiped addresses are kept only in private ranges, and no stored address on the internet is tried or shared", async () => {
  // A public address an older Peel stored from gossip.
  const dir = await mkdtemp(join(tmpdir(), "peel-legacy-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  await Bun.write(join(dir, "devices.json"), JSON.stringify({ id: "legacy-store-01", keys: [], known: [{ id: "legacy-public-1", name: "Legacy", address: "198.51.100.23", port: 10770 }] }));
  const victim = await network({ dir });
  // Documentation ranges and private addresses no test computer uses, so its own networks do not matter.
  victim.merge([], [
    { id: "gossip-public-01", name: "Public", address: "203.0.113.8", port: 10770 },
    { id: "gossip-mixed-01", name: "Mixed", addresses: ["203.0.113.9", "100.100.2.3", "10.213.47.91"] },
    { id: "gossip-vlan-001", name: "Vlan", address: "192.168.213.77", port: 10770 },
  ]);
  const known = (victim as any).known as Map<string, { address?: string; addresses?: string[] }>;
  expect(known.get("gossip-public-01")?.address).toBeUndefined();
  expect(known.get("gossip-mixed-01")?.addresses).toEqual(["100.100.2.3", "10.213.47.91"]);
  // A private address on another network, such as a routed VLAN, is still reached.
  expect(known.get("gossip-vlan-001")?.address).toBe("192.168.213.77");

  // A device's report of its own addresses is stored as sent. Neither it nor the stored public
  // address makes Peel connect to a host on the internet, or reaches other devices.
  victim.remember({ id: "self-report-01", name: "Self", port: 10770, address: "198.51.100.40", addresses: ["203.0.113.50", "172.29.181.7"] });
  expect(known.get("self-report-01")?.address).toBe("198.51.100.40");
  expect(known.get("legacy-public-1")?.address).toBe("198.51.100.23");
  const dialed: string[] = [];
  (victim as any).connect = (_id: string, address: string) => { dialed.push(address); };
  for (let round = 0; round < 6; round++) { (victim as any).connecting.clear(); (victim as any).tick(); }
  expect(dialed).toContain("172.29.181.7");
  expect(dialed).toContain("192.168.213.77");
  const shared = JSON.stringify(victim.shareList().filter(device => device.id !== victim.id));
  for (const address of ["198.51.100.23", "198.51.100.40", "203.0.113.50", "203.0.113.8", "203.0.113.9"]) {
    expect(dialed).not.toContain(address);
    expect(shared).not.toContain(address);
  }
  expect(shared).toContain("172.29.181.7");
});

test("malformed messages while pairing close the connection and leave Peel running", async () => {
  const victim = await network({ allowOwnAddresses: true });
  victim.openForPairing();
  const errors: unknown[] = [];
  const record = (error: unknown) => errors.push(error);
  process.on("uncaughtException", record);
  cleanup.push(() => process.off("uncaughtException", record));
  const send = (lines: string[]) => new Promise<void>(resolve => {
    const socket = connect({ host: "127.0.0.1", port: victim.port });
    socket.on("error", () => {});
    socket.on("close", () => resolve());
    socket.on("connect", () => { for (const line of lines) socket.write(line + "\n"); setTimeout(() => socket.destroy(), 300); });
  });
  const ephemeral = new Ephemeral();
  const offer = JSON.stringify({ t: "pair", v: 1, id: "fuzzing-device-1", name: "Fuzz", commit: commitment(ephemeral) });
  for (const junk of ["null", "1", "[]", "\"text\"", "{}", "{\"t\":\"reveal\"}", "{\"t\":\"reveal\",\"e\":1,\"n\":null}", "{\"t\":\"reveal\",\"e\":\"AAAA\",\"n\":\"AAAA\"}"]) {
    await send([junk]);
    await send([offer, junk]);
    await send([offer, JSON.stringify({ t: "reveal", e: ephemeral.public, n: ephemeral.nonce }), junk, "{\"t\":\"accept\"}", "{not json"]);
    victim.pairing?.decline();
    (victim as any).declined = 0;
  }
  await Bun.sleep(100);
  expect(errors).toEqual([]);
  // A paired device still reaches it afterwards.
  expect((victim as any).server?.listening).toBe(true);
});

// Builds an APK-shaped zip: a JAR signature naming certificate jar, then an APK Signing Block
// whose v2 or v3 signer is certificate block. Certificates are opaque DER here: the checker only
// compares their hashes, and Android verifies the signatures when it installs.
const apkFixture = `
import struct, sys, zipfile
out, jar, scheme, block = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]
def tlv(tag, body):
    n = len(body)
    head = bytes([n]) if n < 128 else bytes([0x82, n >> 8, n & 255])
    return bytes([tag]) + head + body
cert = lambda name: tlv(0x30, tlv(0x04, name.encode()))
p = lambda b: struct.pack("<I", len(b)) + b
with zipfile.ZipFile(out, "w") as z:
    z.writestr("AndroidManifest.xml", b"manifest")
    if jar != "-":
        oid = lambda dotted: tlv(0x06, bytes.fromhex(dotted))
        signed = tlv(0x30, tlv(0x02, b"\\x01") + tlv(0x31, b"") + tlv(0x30, oid("2a864886f70d010701")) + tlv(0xA0, cert(jar)))
        z.writestr("META-INF/CERT.RSA", tlv(0x30, oid("2a864886f70d010702") + tlv(0xA0, signed)))
if scheme != "-":
    data = open(out, "rb").read()
    eocd = data.rindex(b"PK\\x05\\x06")
    (cd,) = struct.unpack_from("<I", data, eocd + 16)
    ident = {"v2": 0x7109871A, "v3": 0xF05368C0}[scheme]
    signer = p(p(p(b"") + p(p(cert(block)))))  # one signer: its signed data, holding digests and certificates
    value = p(signer)
    pairs = struct.pack("<QI", len(value) + 4, ident) + value
    size = len(pairs) + 8 + 16
    sig = struct.pack("<Q", size) + pairs + struct.pack("<Q", size) + b"APK Sig Block 42"
    eocd += len(sig)
    data = data[:cd] + sig + data[cd:]
    data = data[:eocd + 16] + struct.pack("<I", cd + len(sig)) + data[eocd + 20:]
    open(out, "wb").write(data)
`;

test("the Apple Music installer refuses an APK that a v2 or v3 block signs as someone else", async () => {
  const dir = await mkdtemp(join(tmpdir(), "peel-apk-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const checker = join(import.meta.dir, "..", "hires", "bin", "apk-signers");
  const make = (name: string, jar: string, scheme: string, block: string) => {
    const path = join(dir, name);
    const made = Bun.spawnSync(["python3", "-c", apkFixture, path, jar, scheme, block], { stderr: "pipe" });
    expect(made.stderr.toString()).toBe("");
    return path;
  };
  const listed = Bun.spawnSync(["python3", checker, make("apple.apk", "apple", "-", "")]).stdout.toString().trim().split(" ");
  const apple = listed[1]!;
  expect(listed[0]).toBe("v1");
  const check = (...apks: string[]) => Bun.spawnSync(["python3", checker, "--expect", apple, ...apks], { stderr: "pipe" });

  expect(check(join(dir, "apple.apk")).exitCode).toBe(0);
  expect(check(make("both.apk", "apple", "v3", "apple")).exitCode).toBe(0);
  // Android installs under the v3 signer, so Apple's JAR signature beside it proves nothing.
  const forged = check(make("v3.apk", "apple", "v3", "someone"));
  expect(forged.exitCode).toBe(1);
  expect(forged.stderr.toString()).toContain("v3 signer");
  expect(check(make("v2.apk", "apple", "v2", "someone")).exitCode).toBe(1);
  expect(check(make("unsigned.apk", "-", "-", "")).exitCode).toBe(1);
  // One bad APK fails the whole set.
  expect(check(join(dir, "apple.apk"), join(dir, "v3.apk")).exitCode).toBe(1);
});
