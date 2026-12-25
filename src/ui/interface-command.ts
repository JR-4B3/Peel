import { createLookFile, loadLook, lookFile } from "./look";

// peel --interface: makes sure interface.json exists, says where it is, and lists what is wrong
// in it. The exit code is 1 then, so a script or an agent can check a change it made.
export async function runInterface(dir?: string, say: (text: string) => void = console.log) {
  const created = await createLookFile(dir);
  const { problems } = await loadLook(dir);
  say(lookFile(dir));
  if (problems.length) { for (const problem of problems) say(`  ${problem}`); return 1; }
  say(created ? "Created it. Everything has its default until you change it." : "No problems found.");
  say("An open Peel shows a change as soon as the file is saved. docs/interface.md in Peel's repository lists every option.");
  return 0;
}
