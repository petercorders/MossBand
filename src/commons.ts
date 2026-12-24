export const commonsResidents = 4;
export const squareLength = 17.6;
const workAreas = [
  { x: -8.0, z: -0.65 }, { x: 8.1, z: -0.85 },
  { x: -4.6, z: -5.30 }, { x: 4.6, z: -5.10 },
];

export const departmentColors = [0xb64d46, 0xeab750, 0x657296, 0x4e8a7f];
export const commonsSign = [0, 0.55, -3.0] as const;
export const gardenSpot = { x: -3.5, z: -0.7 };
export const benchSpot = { x: 3.22, z: -0.48, height: 0.49 };
export const restSeats = [
  { x: benchSpot.x - 0.56, z: benchSpot.z + 0.09, face: 0.14 },
  { x: benchSpot.x + 0.56, z: benchSpot.z + 0.09, face: -0.07 },
  { x: -0.63, z: -1.63, face: 0.11 },
  { x: 0.55, z: -1.63, face: -0.12 },
];

export function squareRange(square: number) {
  const start = square === 0 ? 0 : commonsResidents + (square - 1) * 2;
  return [start, start + (square === 0 ? commonsResidents : 2)] as const;
}

export function roomSlot(index: number) {
  const shared = index < commonsResidents;
  const square = shared ? 0 : 1 + Math.floor((index - commonsResidents) / 2);
  const area = shared ? workAreas[index] : { x: index % 2 ? 3.95 : -3.95, z: -0.85 };
  return { ...area, index, shared, square, origin: square * squareLength };
}

export type RoomSlot = ReturnType<typeof roomSlot>;

export function trailZ(worldX: number) {
  return 3.19 + 0.35 * Math.sin(worldX * 0.235);
}

export function walkPosition(slot: RoomSlot, time: number) {
  if (slot.shared) {
    const phase = Math.PI * 0.5 * slot.index + 0.49;
    const angle = phase + time * 0.42;
    // A single path, with equally spaced departures so that neighbors pass through the same places.
    return [3.23 * Math.sin(angle), 3.78 + 1.31 * Math.cos(angle)] as const;
  }
  const angle = time * 0.53 + slot.index * 2.08;
  const x = slot.x + 1.66 * Math.sin(angle);
  return [x, trailZ(x + slot.origin) - 0.88 * (1 - Math.cos(angle))] as const;
}

export function gardenPosition(slot: RoomSlot) {
  if (!slot.shared) return { x: slot.x + 1.15, z: slot.z + 0.54, face: -2.80 };
  const side = slot.index < 2 ? 1 : -1;
  return {
    x: gardenSpot.x + (slot.index % 2 ? 0.94 : -0.94),
    z: gardenSpot.z + 1.12 * side,
    face: Math.atan2(slot.index % 2 ? -0.24 : 0.24, -side),
  };
}

export function restPosition(slot: RoomSlot, seat: number) {
  return slot.shared ? restSeats[seat] : { x: slot.x - 1.12, z: slot.z + 0.66, face: 0.21 };
}
