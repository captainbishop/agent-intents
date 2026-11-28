import { mkdir, open, readFile, realpath, rmdir, unlink } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { isRepositoryPath } from "../web/lib/repository.ts";

const [apiOrigin, destination, ...extra] = process.argv.slice(2);
const api = URL.parse(apiOrigin ?? "");
if (extra.length || !destination || !api || api.origin !== apiOrigin ||
  !/^https:\/\/[a-z\d.-]+(?::\d{1,5})?$/.test(apiOrigin)) {
  throw new Error("Run npm run build:deweb -- <buyer HTTPS origin> <new folder outside the checkout>.");
}

const requested = resolve(destination);
const output = join(await realpath(dirname(requested)), basename(requested));
if (isRepositoryPath(output)) throw new Error("Choose an output folder outside the repository.");

const source = new URL("../web/app/", import.meta.url);
const [html, style, script] = await Promise.all([
  readFile(new URL("index.html", source), "utf8"),
  readFile(new URL("globals.css", source)),
  readFile(new URL("app.js", source)),
]);
const marker = '<meta name="agent-intents-buyer-api" content="">';
if (!html.includes(marker)) throw new Error("The workspace template is missing its DeWEB API setting.");
const page = html.replace(marker, '<meta name="agent-intents-buyer-api" content="' + api.origin + '">');

const files = [["app.js", script], ["styles.css", style], ["index.html", page]] as const;
const created: string[] = [];
await mkdir(output);
try {
  for (const [name, content] of files) {
    const path = join(output, name);
    const file = await open(path, "wx");
    created.push(path);
    try {
      await file.writeFile(content);
    } finally {
      await file.close();
    }
  }
} catch (error) {
  await Promise.allSettled(created.map((path) => unlink(path)));
  await rmdir(output).catch(() => {});
  throw error;
}
console.log("DeWEB website folder ready at " + output);
