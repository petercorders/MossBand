import { CylinderGeometry, LatheGeometry, TorusGeometry, Vector2 } from "three";

// The low, flared caps catch the light above a pale band of gills.
export const mushroomCap = new LatheGeometry([
  new Vector2(0, 0), new Vector2(0.72, 0), new Vector2(1, 0.17),
  new Vector2(0.79, 0.66), new Vector2(0.38, 0.96), new Vector2(0, 1),
], 8);
export const capColors = [0xd29352, 0xc16d45, 0xe0bb7d] as const;
export const strawColor = 0xd4a66a;
export const willowColor = 0x877348;
export const wick = new CylinderGeometry(0.8, 1, 1, 5);

// The profile includes the floor and the inside of the basket so the opening reads from above.
export const wickerShell = new LatheGeometry([
  new Vector2(0, 0), new Vector2(0.74, 0), new Vector2(0.87, 0.32),
  new Vector2(0.92, 0.67), new Vector2(1, 1), new Vector2(0.90, 1),
  new Vector2(0.77, 0.16), new Vector2(0, 0.16),
], 10);
export const wickerBand = new TorusGeometry(1, 0.042, 4, 10).rotateX(-Math.PI / 2);
export const wickerHandle = new TorusGeometry(1, 0.132, 5, 10, Math.PI);

// A shoulder catches the light below the neck. The mouth has a lip and a recessed inside.
export const clayPot = new LatheGeometry([
  new Vector2(0, 0), new Vector2(0.62, 0), new Vector2(1, 0.41), new Vector2(0.91, 0.68),
  new Vector2(0.56, 0.86), new Vector2(0.66, 1), new Vector2(0.49, 1),
  new Vector2(0.46, 0.78), new Vector2(0, 0.67),
], 10);
export const terracotta = 0xc76e49;
export const celadon = 0x45958a;
export const honey = 0xe99422;
export const jar = new LatheGeometry([
  new Vector2(0, 0), new Vector2(0.86, 0), new Vector2(1, 0.13),
  new Vector2(1, 0.7), new Vector2(0.78, 0.83), new Vector2(0.78, 1), new Vector2(0, 1),
], 8);
export const combCell = new CylinderGeometry(1, 1, 1, 6).rotateX(Math.PI / 2);
