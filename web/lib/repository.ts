import { mkdirSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const projectRoot = fileURLToPath(new URL("../..", import.meta.url));

export function isRepositoryPath(path: string) {
  const repository = realpathSync(projectRoot);
  const location = relative(repository, path);
  return !location || (!isAbsolute(location) && location !== ".." && !location.startsWith(".." + sep));
}

export function privateStateDirectory(directory: string) {
  if (isRepositoryPath(resolve(directory))) throw new Error("Keep live state outside the repository.");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const path = realpathSync(directory);
  if (isRepositoryPath(path)) throw new Error("Keep live state outside the repository.");
  return path;
}
