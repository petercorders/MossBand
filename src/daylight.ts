type Period = "morning" | "day" | "evening" | "night";

export interface Daylight {
  from: Period;
  to: Period;
  mix: number;
}

const turns: { hour: number; from: Period; to: Period }[] = [
  { hour: 5, from: "night", to: "morning" },
  { hour: 9, from: "morning", to: "day" },
  { hour: 17, from: "day", to: "evening" },
  { hour: 20, from: "evening", to: "night" },
];

export function daylightAt(date: Date, alwaysDay: boolean): Daylight {
  if (alwaysDay) return { from: "day", to: "day", mix: 0 };
  const hour = date.getHours() + date.getMinutes() / 60 + date.getSeconds() / 3600;
  let period: Period = "night";
  for (const { hour: middle, from, to } of turns) {
    if (hour <= middle - 0.5) break;
    if (hour < middle + 0.5) {
      const progress = hour - (middle - 0.5);
      return { from, to, mix: progress * progress * (3 - 2 * progress) };
    }
    period = to;
  }
  return { from: period, to: period, mix: 0 };
}
