import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync,
  unlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { deserialize, serialize } from "node:v8";
import { privateStateDirectory } from "./repository.ts";
import type { ExchangeSnapshot } from "./exchange.ts";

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
      typeof stored.exchange.nonce !== "bigint" || !(stored.exchange.trackRecords instanceof Map) ||
      (stored.exchange.providerApprovals !== undefined && !(stored.exchange.providerApprovals instanceof Map)))) {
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
