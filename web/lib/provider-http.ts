export class ProviderHttpError extends Error {
  readonly status: number;

  constructor(status: number) {
    super("The provider returned HTTP " + status + ".");
    this.status = status;
  }
}

export async function providerJson(url: URL, init: RequestInit, limit = 48_000,
  jsonErrorStatuses: readonly number[] = []): Promise<unknown> {
  const response = await fetch(url, { ...init, redirect: "error" });
  if ((!response.ok && !jsonErrorStatuses.includes(response.status)) || !response.body) {
    await response.body?.cancel().catch(() => {});
    throw new ProviderHttpError(response.status);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > limit) throw new Error("The provider response is too large.");
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } finally {
    await reader.cancel().catch(() => {});
  }
}
