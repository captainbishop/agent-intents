import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { deserialize, serialize } from "node:v8";
import { keccak256, stringToHex } from "viem";
import type { Hex } from "viem";
import type { ChainSnapshot } from "./chain.ts";
import type { ExchangeSnapshot } from "../../web/lib/exchange.ts";

type Snapshot = {
  version: 1; seed: string; chain: ChainSnapshot; exchange: ExchangeSnapshot;
};

export function openSession(directory: string) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const lockPath = join(directory, "session.lock");
  const statePath = join(directory, "session.bin");
  let lock: number;
  try {
    lock = openSync(lockPath, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new Error("This session is already open. Remove a stale session.lock only after confirming the previous coordinator stopped.", { cause: error });
    }
    throw error;
  }

  function close() {
    closeSync(lock);
    unlinkSync(lockPath);
  }

  try {
    writeFileSync(lock, String(process.pid));
    const checkpoint = existsSync(statePath) ? deserialize(readFileSync(statePath)) as Snapshot : undefined;
    if (checkpoint && (checkpoint.version !== 1 || !/^[0-9a-f]{64}$/.test(checkpoint.seed) ||
      !checkpoint.chain || !Array.isArray(checkpoint.exchange?.jobs) || typeof checkpoint.exchange?.nonce !== "bigint"
      || !(checkpoint.exchange.trackRecords instanceof Map)
      || checkpoint.exchange.jobs.some((job) => !job || typeof job.id !== "string"
        || typeof job.deadline !== "number" || !(job.bids instanceof Map) || !job.work))) {
      throw new Error("Session checkpoint has an unsupported format.");
    }
    const seed = checkpoint?.seed ?? randomBytes(32).toString("hex");
    return {
      checkpoint,
      id: keccak256(stringToHex(seed + ":browser")),
      workerKey(index: number): Hex { return keccak256(stringToHex(seed + ":solver:" + index)); },
      save(chain: ChainSnapshot, exchange: ExchangeSnapshot) {
        const temporary = join(directory, "session-" + randomBytes(8).toString("hex") + ".tmp");
        const descriptor = openSync(temporary, "wx", 0o600);
        try {
          try {
            writeFileSync(descriptor, serialize({ version: 1, seed, chain, exchange } satisfies Snapshot));
            fsyncSync(descriptor);
          } finally {
            closeSync(descriptor);
          }
          renameSync(temporary, statePath);
        } catch (error) {
          if (existsSync(temporary)) unlinkSync(temporary);
          throw error;
        }
      },
      close,
    };
  } catch (error) {
    close();
    throw error;
  }
}
