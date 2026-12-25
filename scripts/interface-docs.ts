import { join } from "node:path";
import { lookReference, lookSchema } from "../src/ui/look";

// Writes the options of interface.json from src/ui/look.ts into docs/interface.md, between its two
// markers, and into docs/interface.schema.json. Run it after changing an option or a key.
const docs = join(import.meta.dir, "..", "docs"), page = Bun.file(join(docs, "interface.md"));
const [start, end] = ["<!-- options -->", "<!-- /options -->"], text = await page.text();
if (!text.includes(start) || !text.includes(end)) throw new Error("docs/interface.md has lost its markers.");
await Bun.write(page, `${text.slice(0, text.indexOf(start) + start.length)}\n\n${lookReference()}\n\n${text.slice(text.indexOf(end))}`);
await Bun.write(join(docs, "interface.schema.json"), JSON.stringify(lookSchema(), null, 2) + "\n");
console.log("Wrote docs/interface.md and docs/interface.schema.json.");
