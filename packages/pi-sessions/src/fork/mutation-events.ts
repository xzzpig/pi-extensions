import type { MutationResult } from "./mutation-log.ts";

const consumers = new Set<(result: MutationResult) => void>();

/** Subscribe a live picker or diagnostic observer to independently drained operations. */
export function subscribeMutations(
  consumer: (result: MutationResult) => void,
): () => void {
  consumers.add(consumer);
  return () => {
    consumers.delete(consumer);
  };
}

export function publishMutation(result: MutationResult): void {
  for (const consumer of consumers) {
    try {
      consumer(result);
    } catch {
      /* A detached picker cannot block the operation. */
    }
  }
}
