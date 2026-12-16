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
    };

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

export function noteRead(event: ProbeEvent): void {
  probe?.(event);
}
