import { mkdir, open, readFile, realpath, rmdir, unlink } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { isRepositoryPath } from "../web/lib/repository.ts";

const vercel = process.argv[2] === "--vercel";
const [apiOrigin, destination, ...extra] = process.argv.slice(vercel ? 3 : 2);
const api = URL.parse(apiOrigin ?? "");
if (extra.length || !destination || !api || api.origin !== apiOrigin ||
  !/^https:\/\/[a-z\d.-]+(?::\d{1,5})?$/.test(apiOrigin)) {
  throw new Error("Run npm run build:vercel or npm run build:deweb with a buyer HTTPS origin and a new folder outside the checkout.");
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
const marker = '<meta name="routemill-buyer-api" content="">';
if (!html.includes(marker)) throw new Error("The workspace template is missing its buyer API setting.");
const page = html.replace(marker, '<meta name="routemill-buyer-api" content="' + api.origin + '">');

const site = vercel ? join(output, "public") : output;
const files: [string, string | Buffer][] = [
  [join(site, "app.js"), script],
  [join(site, "styles.css"), style],
  [join(site, "index.html"), page],
];
if (vercel) {
  const contentSecurityPolicy = [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self' https://fonts.googleapis.com",
    "font-src https://fonts.gstatic.com",
    "connect-src " + api.origin,
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");
  const config = {
    framework: null,
    buildCommand: "",
    installCommand: "",
    outputDirectory: "public",
    headers: [{ source: "/(.*)", headers: [
      { key: "Content-Security-Policy", value: contentSecurityPolicy },
      { key: "Referrer-Policy", value: "no-referrer" },
      { key: "X-Content-Type-Options", value: "nosniff" },
      { key: "X-Robots-Tag", value: "noindex" },
    ] }],
  };
  files.push([join(output, "vercel.json"), JSON.stringify(config, null, 2) + "\n"]);
}
const created: string[] = [];
await mkdir(output);
try {
  if (vercel) await mkdir(site);
  for (const [path, content] of files) {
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
  if (vercel) await rmdir(site).catch(() => {});
  await rmdir(output).catch(() => {});
  throw error;
}
console.log((vercel ? "Vercel" : "DeWEB") + " website folder ready at " + output);
