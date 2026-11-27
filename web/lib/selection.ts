import type { Address } from "viem";

export const selectionModes = ["balanced", "lowest_fee", "fastest"] as const;
export type Selection = typeof selectionModes[number];
export type TrackRecord = { verified: number; resolved: number };
export const weights = {
  balanced: { fee: 50, speed: 30, reliability: 20 },
  lowest_fee: { fee: 75, speed: 10, reliability: 15 },
  fastest: { fee: 25, speed: 60, reliability: 15 },
} as const;

type EligibleOffer = { fee: bigint; etaSeconds: number; solver: Address };
export function rankOffers<T extends EligibleOffer>(
  offers: T[], selection: Selection, budget: bigint, remainingSeconds: number, records: ReadonlyMap<Address, TrackRecord>,
) {
  const weight = weights[selection];
  return offers.map((offer) => {
    const history = records.get(offer.solver) ?? { verified: 0, resolved: 0 };
    const feeScore = Number((budget - offer.fee) * 10000n / budget);
    const speedScore = Math.floor((remainingSeconds - offer.etaSeconds) * 10000 / remainingSeconds);
    const reliabilityScore = Math.floor((2 + history.verified) * 10000 / (4 + history.resolved));
    const score = Math.floor((feeScore * weight.fee + speedScore * weight.speed + reliabilityScore * weight.reliability) / 100);
    return { ...offer, score, history };
  }).sort((first, second) => {
    if (first.score !== second.score) return second.score - first.score;
    if (first.fee !== second.fee) return first.fee < second.fee ? -1 : 1;
    if (first.etaSeconds !== second.etaSeconds) return first.etaSeconds - second.etaSeconds;
    return first.solver.toLowerCase().localeCompare(second.solver.toLowerCase(), "en");
  });
}
