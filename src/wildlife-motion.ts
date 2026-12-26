export type WildlifeKind = "butterfly" | "ripple" | "firefly";

export function wildlifePose(kind: "butterfly", elapsed: number): {
  x: number; y: number; z: number; wing: number; opacity: number;
} | undefined;
export function wildlifePose(kind: "ripple", elapsed: number): { radius: number; opacity: number } | undefined;
export function wildlifePose(kind: "firefly", elapsed: number): {
  x: number; y: number; z: number; opacity: number;
} | undefined;
export function wildlifePose(kind: WildlifeKind, elapsed: number) {
  if (kind === "ripple") {
    const t = elapsed / 1.25;
    if (t >= 1) return;
    return { radius: 0.055 + t * 0.41, opacity: Math.min(1, t * 8) * (1 - t) * 0.36 };
  }
  if (kind === "firefly") {
    const t = elapsed / 3.3;
    if (t >= 1) return;
    return {
      x: t * 0.73 - 0.34, y: Math.sin(t * Math.PI) * 0.27, z: Math.sin(t * Math.PI * 2) * 0.31,
      opacity: Math.min(1, t * 5, (1 - t) * 6) * (0.13 + 0.48 * Math.sin(t * Math.PI * 2) ** 2),
    };
  }
  const t = elapsed / 2.8;
  if (t >= 1) return;
  return {
    x: Math.sin(t * Math.PI * 2) * 0.39 + (t - 0.5) * 0.28,
    y: Math.sin(t * Math.PI) * 0.29 + Math.sin(t * Math.PI * 6) * 0.08,
    z: Math.sin(t * Math.PI * 2 + 0.8) * 0.30,
    wing: 0.37 + 0.57 * Math.sin(elapsed * Math.PI * 11),
    opacity: Math.min(1, t * 7, (1 - t) * 8) * 0.85,
  };
}
