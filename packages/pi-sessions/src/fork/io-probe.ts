export type LineSplitSource =
  | "lite-sync"
  | "lite-async"
  | "full-local"
  | "full-remote"
  | "sdk-header";

export type ProbeEvent =
  | { path: string; kind: "ambiguityGroup"; count: number }
  | {
      path: string;
      kind: "readdir" | "stat" | "header" | "parentResolution" | "subtreePlan";
    }
  | { path: string; kind: "firstEntry"; offset: number; length: number }
  | { path: string; kind: "scan"; requestId: string; scanId: string }
  | { path: string; kind: "readStart"; requestId: string; scanId: string }
  | {
      path: string;
      kind: "readBlock";
      requestId: string;
      scanId: string;
      bytesRead: number;
    }
  | { kind: "batchCandidatePairs"; path: string; count: number }
  | { kind: "batchComponent"; path: string; members: number }
  | {
      kind: "batchCheckpoint";
      path: string;
      checkpoint: "verify" | "beforeWrite";
      paths: number;
    }
  | {
      kind: "lineSplit";
      path: string;
      source: LineSplitSource;
      decodedChars: number;
      checkedChars: number;
    }
  | { kind: "fullTextQueueItem"; path: string }
  | {
      kind: "fullTextVerifyTask";
      path: string;
      source: "scan" | "has" | "queue";
    }
  | { kind: "fullTextProjectOpen"; path: string }
  | { kind: "catalogMerge"; path: string; rows: number; sorted: number }
  | { kind: "pickerBuildRows"; path: string; count: number }
  | { kind: "pickerSortInput"; path: string; count: number }
  | { kind: "pickerScore"; path: string };

export type ReadProbe = (event: ProbeEvent) => void;
let probe: ReadProbe | undefined;

/** Install a test/benchmark observer; returns a function restoring the prior observer. */
export function setReadProbe(next?: ReadProbe): () => void {
  const previous = probe;
  probe = next;
  return () => {
    probe = previous;
  };
}

/**
 * Emit an optional workload event. When no observer is installed nothing is
 * stored or accumulated; every event is delivered synchronously to the
 * current observer only.
 */
export function noteRead(event: ProbeEvent): void {
  probe?.(event);
}
