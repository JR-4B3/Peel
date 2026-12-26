import { createCliRenderer } from "@opentui/core";
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import "./ui/printable";
import { AppleMusic } from "./apple";
import { cacheDir, readAppleSignIn, readCache, readPreferences, saveJson, savePreferences, saveTerminalConfig } from "./config";
import { Engine, ensureEngine, stopEngine } from "./engine";
import { Hires, ensureHires, hiresSelected } from "./hires";
import { DevicePlayer, validHost } from "./remote";
import { DeviceNetwork } from "./devices";
import { Model } from "./model";
import { openInterface } from "./ui/shell";
import { memoryUse } from "./memory";
import { testLabel } from "./try-runs";
import { checkForUpdate, currentBuild, installCommand, installLauncher, installRoot, readyVersion, restartCommand, type Ready } from "./update";
import { appDir, commandEnv } from "./app";

// Peel plays through its own engine. Where hi-res is set up (peel --hires setup), Apple Music's
// Android app plays in hi-res unless PEEL_PLAYER=web.
const useHires = hiresSelected();

try {
  if (process.argv.includes("--remote-host")) {
    await (await import("./remote-host")).runRemoteHost();
  } else if (process.argv.includes("--stop-host")) {
    await Promise.allSettled([new Engine().quit(), new Hires().quit()]);
  } else if (process.argv.includes("--hires")) {
    const atl = await import("./atl");
    const command = process.argv[process.argv.indexOf("--hires") + 1];
    const say = atl.terminalSay();
    const release = ["setup", "signin", "update"].includes(command ?? "") ? await atl.holdSetup() : undefined;
    try {
      if (command === "setup") await atl.atlSetup(say);
      else if (command === "signin") { await atl.signIn(say); say("An open Peel offers the switch to hi-res under Audio quality in Settings."); }
      else if (command === "update") { await atl.installRuntime(say); await atl.updateApple(say, process.argv.includes("--force")); }
      else if (command === "status") console.log(JSON.stringify(atl.atlStatus(), null, 2));
      else { console.log("peel --hires setup|signin|update|status"); process.exitCode = 2; }
    } finally { release?.(); }
  } else if (process.argv.includes("--try")) {
    process.exitCode = await (await import("./try")).runTry(process.argv.slice(2));
  } else if (process.argv[2] === "--install-release") {
    process.exitCode = await installCommand(process.argv.slice(3));
  } else if (process.argv.includes("--install-launcher")) {
    process.exitCode = await installLauncher();
  } else if (process.argv.includes("--interface")) {
    process.exitCode = await (await import("./ui/interface-command")).runInterface();
  } else if (process.argv.includes("--version")) {
    const build = await currentBuild();
    console.log(build ? `Peel ${build.version} (${build.channel}, ${build.commit.slice(0, 7)}, built ${build.date})` : "Peel from a source folder");
  } else if (process.argv.includes("--help")) {
    console.log("Peel, an OpenTUI Apple Music interface\n\npeel --connect   Sign in to Apple Music once\npeel             Open the player\n\nAn Apple Music subscription is required.\nPress ? in Peel to see every key, and d to choose which device on the network plays.\n\npeel --remote HOST  Control HOST through SSH, keeping its queue there\npeel --local        Control this computer\npeel --stop-host    Stop the playback engine on this computer at once\npeel --interface    Create interface.json, which holds the look and the keys, and check it\npeel --install-launcher  Write the peel command and the menu entry again\npeel --try [NUMBER]  Start the code of pull request NUMBER, or of the open pull request changed last\npeel --try main     Start the newest code on main before the nightly release has it\npeel --hires setup  Set up hi-res playback (Linux): Apple Music in 24-bit up to 192 kHz\npeel --hires signin|update|status  Sign in again, update Apple Music, or show the setup\n\nWhere hi-res is set up, Peel plays through it. Set PEEL_PLAYER=web for the web engine.");
  } else if (process.argv.includes("--connect")) {
    const engine = new Engine();
    await ensureEngine(engine, console.log);
    await saveJson("apple.json", await engine.appleTokens());
    console.log("Signed in to Apple Music. Run peel, or open Peel from your applications.");
  } else {
    const preferences = await readPreferences();
    const remoteOption = process.argv.indexOf("--remote");
    if (remoteOption >= 0) {
      const host = process.argv[remoteOption + 1];
      if (!host || !validHost(host)) throw new Error("Use peel --remote <ssh-host>.");
      preferences.remote = host;
      preferences.remotes = [...new Set([...(preferences.remotes ?? []), host])];
      await saveJson("layout.json", preferences);
    }
    if (process.argv.includes("--local")) { delete preferences.remote; await saveJson("layout.json", preferences); }
    const signIn = await readAppleSignIn();
    const startup = new AbortController();
    const status = (text: string) => { model.status = text; model.changed(); };
    const player = useHires ? new DevicePlayer(preferences.remote, status, new Hires(), ensureHires) : new DevicePlayer(preferences.remote, status);
    // Without a saved sign-in, Peel waits for the engine, which has one.
    const wake = (): Promise<void> => player.ensure(startup.signal);
    // A rejected Apple sign-in is renewed from the player once it runs.
    const library = new AppleMusic(signIn.userToken, {
      renewUser: async () => {
        // The hi-res player signs in inside Android and has no token for Peel. This computer's web
        // engine renews it then, also when the player is a hi-res host reached over SSH. An engine
        // started only for this is released afterwards; one that was running keeps running.
        const viaWebEngine = async () => {
          const web = new Engine(), running = await web.state().then(() => true, () => false);
          try { await ensureEngine(web, status, startup.signal); return await web.appleTokens(); }
          finally { if (!running) stopEngine(web); }
        };
        let fresh: { userToken: string; storefront?: string };
        if (useHires) fresh = await viaWebEngine();
        else {
          await model.ensurePlayback();
          fresh = await player.appleTokens().catch(viaWebEngine);
        }
        await saveJson("apple.json", fresh);
        return fresh.userToken;
      },
    });
    const renderer = await createCliRenderer({ exitOnCtrlC: false, useMouse: true, targetFps: 10, openConsoleOnError: false });
    // Ghostty's config is written again at each start, so it matches the saved Text size.
    if (process.platform !== "win32") await saveTerminalConfig(preferences).catch(() => {});
    const model: Model = new Model(library, player, preferences, (value): Promise<void> => savePreferences(value, model.preferences), {
      read: () => readCache("home.json"), write: value => saveJson("home.json", value, cacheDir),
    });
    model.wake = wake;
    model.readMemory = () => memoryUse();
    model.outputTargets = preferences.remotes ?? [];
    model.onOutput = async host => { await player.select(host); model.target = player.target; model.targetId = player.peer; };
    // Every Peel on the network is a device. PEEL_DEVICES=off keeps this one off the network.
    if (process.env.PEEL_DEVICES !== "off") {
      const network = new DeviceNetwork({ local: player.localPlayer() });
      player.attach(network);
      const show = () => { model.devices = network.views(); model.pairing = network.pairing; model.target = player.target; model.targetId = player.peer; model.changed(); };
      network.on("change", show);
      network.on("pairing", (pairing: { name: string }) => { model.status = `${pairing.name} wants to pair. Check the code on both screens.`; show(); });
      model.onPlayOn = id => player.playOn(id);
      model.onPair = id => { try { network.pair(id); show(); } catch (error) { model.fail(error); } };
      model.onForgetDevices = () => network.forget();
      model.onDevicesOpened = () => network.openForPairing();
      // A Peel that controlled an SSH host and followed the music elsewhere stays on the device
      // network after a restart too, as if its listener had chosen the device.
      player.onRetarget = () => void model.retarget(async () => {
        const text = await player.applyTarget(); model.target = player.target; model.targetId = player.peer;
        if (!player.sshHost) await model.forgetRemote();
        return text;
      });
      void network.start().catch(error => model.fail(new Error(`Devices on the network are unavailable: ${error instanceof Error ? error.message : String(error)}`)));
    }
    // Start the player alongside browsing, as early as the device network allows, so it is usually
    // ready by the first song.
    model.ensurePlayback().catch(error => { if (!renderer.isDestroyed) model.fail(error); });
    // Updates install in the background and start the next time Peel opens. The settings page
    // shows the result, and choosing another channel checks it at once.
    // A Peel that plays through the web engine while hi-res has since been set up restarts into
    // hi-res. The new Peel never uses the web engine, so the restart counts as a new engine: the
    // row says the music stops, and this Peel releases the web engine instead of keeping it.
    const switchesToHires = () => !useHires && hiresSelected();
    // Only the player this Peel plays through matters: a Peel that plays in hi-res keeps playing
    // when only the web engine changed, and stops when the new Peel restarts the hi-res host.
    const interrupts = (next: Ready) => ({ newEngine: !useHires && (!!next.newEngine || switchesToHires()), newHires: useHires && !!next.newHires });
    const updates = (force: boolean) => {
      const channel = model.preferences.channel;
      model.update = { ...model.update, checking: true }; model.changed();
      void checkForUpdate(channel, force).then(result => {
        if (channel !== model.preferences.channel) return;
        const announce = result.ready && !result.older && result.ready !== model.update.ready;
        model.update = { installed: !!result.build, version: result.build?.version, channel: result.build?.channel, message: result.message, ready: result.ready, older: result.older, ...interrupts(result) };
        if (announce) model.status = `Peel ${result.ready} is ready. Restart Peel from Settings to start it.`;
        model.changed();
      }, error => {
        model.update = { ...model.update, checking: false, message: `Could not check for updates: ${error instanceof Error ? error.message : String(error)}` };
        model.changed();
      });
    };
    model.onChannel = () => { model.update = { ...model.update, message: "Checking for updates..." }; model.changed(); updates(true); };
    model.onCheckUpdate = () => { model.update = { ...model.update, message: "Checking for updates..." }; updates(true); };
    // A restart keeps this computer's engine, so the new Peel finds the music still playing. This
    // process waits for the new one, which keeps the engine owned until the new Peel closes.
    let restartInto: string | undefined;
    model.playsLocally = () => !player.sshHost && !player.peer;
    // The version to start is read again, since another Peel window may have changed it. A change
    // updates the row, so the listener sees what the restart would do before choosing it again.
    model.onRestart = () => void readyVersion().then(ready => {
      const next = { ...ready, ...interrupts(ready) }, shown = model.update;
      if (next.ready && next.ready === shown.ready && next.newEngine === shown.newEngine && next.newHires === shown.newHires && next.older === shown.older) { restartInto = next.ready; renderer.destroy(); return; }
      model.update = { ...shown, ...next, ready: next.ready };
      model.status = next.ready ? `Another Peel window installed ${next.ready}. Check the row and choose it again.` : "The update is no longer installed. Check for updates again.";
      model.changed();
    }, error => model.fail(error));
    const restart = async (version: string) => {
      const release = switchesToHires();
      await player.detach();
      if (release) await player.release().catch(() => {});
      // OpenTUI restores the terminal right after its destroy event, so the new Peel starts after that.
      await new Promise(resolve => setTimeout(resolve, 0));
      const { cmd, cwd, env } = restartCommand(version);
      const child = Bun.spawn(cmd, { cwd, stdio: ["inherit", "inherit", "inherit"], env: commandEnv(env) });
      // A signal meant for this Peel reaches the new one, which owns the terminal now.
      for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => child.kill(signal));
      process.exit(await child.exited);
    };
    updates(false);
    // A test build (peel --try) names its pull request and commit above the sidebar and in the
    // terminal's title for as long as it runs.
    const build = await currentBuild().catch(() => undefined);
    model.testBuild = build?.channel === "try" ? testLabel(build.version) : undefined;
    if (model.testBuild) renderer.setTerminalTitle(`Peel ${model.testBuild}`);
    // peel --hires setup run in another terminal makes hi-res available to this Peel. It says so
    // once, and the Audio quality row restarts this Peel into it.
    const hiresWatch = useHires || player.sshHost ? undefined : setInterval(() => {
      if (!hiresSelected()) return;
      clearInterval(hiresWatch);
      model.hiresReady = true;
      model.status = "Hi-res is set up. Choose Audio quality in Settings to restart Peel into Hi-Res Lossless.";
      model.changed();
    }, 3000);
    model.switchToHires = () => void currentBuild().then(build => {
      // A peel --hires command started since holds hi-res back until it ends.
      if (!hiresSelected()) { model.status = "A hi-res command is running. Restart for Hi-Res Lossless once it finishes."; model.changed(); return; }
      if (!build || !installRoot(appDir)) { model.status = "Quit Peel with q and start it again to play in Hi-Res Lossless."; model.changed(); return; }
      restartInto = build.version; renderer.destroy();
    }, error => model.fail(error));
    let interval: ReturnType<typeof setInterval> | undefined;
    // An unexpected error goes to a file and one short message, and the player stays in use. The
    // same error can come back with every change, so it is reported once.
    const reported = new Set<string>(), errors = join(cacheDir, "errors.log");
    const report = (error: unknown) => {
      const text = error instanceof Error ? error.stack ?? error.message : String(error);
      if (reported.has(text)) return;
      reported.add(text);
      try { mkdirSync(cacheDir, { recursive: true }); appendFileSync(errors, `${new Date().toISOString()} ${text}\n`); } catch {}
      model.status = `Something went wrong in Peel. The details are in ${errors}`;
      // The error can come from drawing, so the message waits until that is over.
      setTimeout(() => { if (!renderer.isDestroyed) model.changed(); }, 0);
    };
    process.on("uncaughtException", report); process.on("unhandledRejection", report);
    renderer.on("render:error", ({ error }: { error: Error }) => report(error));
    const ui = await openInterface(renderer, model, () => { clearInterval(interval); ui.dispose(); renderer.destroy(); }, { onError: report });
    // q, Ctrl+C, and closing the terminal window all destroy the renderer. The engine stops with it.
    renderer.on("destroy", () => {
      process.off("uncaughtException", report); process.off("unhandledRejection", report);
      startup.abort(); clearInterval(interval); clearInterval(hiresWatch); ui.dispose();
      if (restartInto) void restart(restartInto).catch(error => { console.error(error instanceof Error ? error.message : String(error)); process.exit(1); });
      else stopEngine(player);
    });
    interval = setInterval(() => void model.refresh(), 1000);
    void model.start();
  }
} catch (error) {
  // A setup progress line may still be on screen.
  if (process.stdout.isTTY) process.stdout.write("\r\x1b[2K");
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
