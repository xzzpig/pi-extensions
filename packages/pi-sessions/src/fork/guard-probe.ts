export type GuardEvent =
  | { kind: "header-before-open"; path: string }
  | { kind: "directory-before-open"; path: string }
  | { kind: "directory-before-check"; path: string; fd: number }
  | { kind: "before-move"; path: string; target: string }
  | { kind: "companion-before-move"; path: string; target: string }
  | { kind: "rename-before-sdk-open"; path: string }
  | { kind: "rename-before-sdk-append"; path: string }
  | { kind: "metadata-before-open"; path: string }
  | { kind: "guarded-read-after-block"; path: string; fd: number }
  | { kind: "full-text-before-open"; path: string; physical: string }
  | { kind: "sidecar-before-install"; path: string };
let observer: ((event: GuardEvent) => void) | undefined;
/** Optional synchronous race hook; inactive outside focused verification. */
export function setGuardProbe(next: (event: GuardEvent) => void): () => void {
  const old = observer;
  observer = next;
  return () => {
    observer = old;
  };
}
export function noteGuard(event: GuardEvent): void {
  observer?.(event);
}
