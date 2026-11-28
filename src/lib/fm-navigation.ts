// The main window's FM session installs this delegate. Keep player independent
// of recommendation providers, and leave ordinary playback synchronous to enter.
let handler: (() => Promise<void> | null) | null = null;

export function registerFmNext(next: () => Promise<void> | null): void {
  handler = next;
}

export function requestFmNext(): Promise<void> | null {
  return handler?.() ?? null;
}
