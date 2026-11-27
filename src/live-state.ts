import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync,
  unlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { deserialize, serialize } from "node:v8";
import { projectRoot } from "./chain.ts";
import type { ExchangeSnapshot } from "./exchange.ts";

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

export function openLiveState(directory: string, binding: string) {
  directory = privateStateDirectory(directory);
  const lockPath = join(directory, "session.lock");
  const statePath = join(directory, "live-state.bin");
  let lock: number;
  try {
    lock = openSync(lockPath, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new Error("This workspace is locked. Confirm the previous coordinator stopped before clearing its session lock.");
    }
    throw error;
  }
  const close = () => {
    closeSync(lock);
    unlinkSync(lockPath);
  };
  try {
    writeFileSync(lock, String(process.pid));
    const stored = existsSync(statePath) ? deserialize(readFileSync(statePath)) : undefined;
    if (stored && (stored.version !== 1 || stored.binding !== binding || !Array.isArray(stored.exchange?.jobs) ||
      typeof stored.exchange.nonce !== "bigint" || !(stored.exchange.trackRecords instanceof Map))) {
      throw new Error("Live workspace state belongs to another deployment or could not be read.");
    }
    return {
      exchange: stored?.exchange as ExchangeSnapshot | undefined,
      save(exchange: ExchangeSnapshot) {
        const temporary = join(directory, "session-" + randomBytes(8).toString("hex") + ".tmp");
        const descriptor = openSync(temporary, "wx", 0o600);
        try {
          try {
            writeFileSync(descriptor, serialize({ version: 1, binding, exchange }));
            fsyncSync(descriptor);
          } finally {
            closeSync(descriptor);
          }
          renameSync(temporary, statePath);
        } finally {
          if (existsSync(temporary)) unlinkSync(temporary);
        }
      },
      close,
    };
  } catch (error) {
    close();
    throw error;
  }
}
