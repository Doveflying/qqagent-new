export function setTimeout(ms: number): Promise<void> {
  return new Promise((r) => globalThis.setTimeout(r, ms));
}

export function setImmediate(): Promise<void> {
  return new Promise((r) => globalThis.setTimeout(r, 0));
}

export default { setTimeout, setImmediate };
