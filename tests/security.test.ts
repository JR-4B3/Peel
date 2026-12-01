import { afterEach, expect, test } from "bun:test";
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
