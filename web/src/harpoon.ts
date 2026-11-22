/** Numbered conversation pins 1–9, like the terminal's harpoon slots. Kept
 * per browser: the terminal keeps its own slots in memory too. */
export interface HarpoonPin { spaceId: string; sessionId: string }
const KEY = "dugix.harpoon";

export function loadPins(): (HarpoonPin | null)[] {
  try {
    const value = JSON.parse(localStorage.getItem(KEY) ?? "[]") as (HarpoonPin | null)[];
    return Array.from({ length: 9 }, (_, index) => value[index] ?? null);
  } catch { return Array.from({ length: 9 }, () => null); }
}

export function savePin(slot: number, pin: HarpoonPin | null): (HarpoonPin | null)[] {
  const pins = loadPins();
  for (let index = 0; index < pins.length; index++) if (pin && pins[index]?.sessionId === pin.sessionId) pins[index] = null;
  pins[slot - 1] = pin;
  try { localStorage.setItem(KEY, JSON.stringify(pins)); } catch { /* per-browser convenience only */ }
  return pins;
}
