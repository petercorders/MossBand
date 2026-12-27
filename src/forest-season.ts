const seasons = ["winter", "spring", "summer", "autumn"] as const;
export type Season = typeof seasons[number];

export interface SeasonSample {
  from: Season;
  to: Season;
  mix: number;
  current: Season;
}

const dayMs = 86_400_000;
const shoulder = 4;

// Use local calendar fields, then subtract civil dates as UTC days to avoid 23- and 25-hour days.
function civilDay(year: number, month: number, day: number) {
  return new Date(0).setUTCFullYear(year, month, day) / dayMs;
}

export function seasonAt(date: Date, southern = false): SeasonSample {
  const year = date.getFullYear();
  const month = date.getMonth();
  const today = civilDay(year, month, date.getDate());
  const start = month - (month + 1) % 3;
  const quarter = (Math.floor((month + 1) / 3) + (southern ? 2 : 0)) % 4;
  const current = seasons[quarter];
  const since = today - civilDay(year, start, 1);
  const until = civilDay(year, start + 3, 1) - today;
  if (since < shoulder) return { from: seasons[(quarter + 3) % 4], to: current, current, mix: (since + shoulder) / (2 * shoulder) };
  if (until < shoulder) return { from: current, to: seasons[(quarter + 1) % 4], current, mix: (shoulder - until) / (2 * shoulder) };
  return { from: current, to: current, current, mix: 0 };
}

export function seasonFor({ from, to, mix }: SeasonSample, threshold: number) {
  return threshold < mix ? to : from;
}

export function seasonWeight({ from, to, mix }: SeasonSample, season: Season) {
  return (from === season ? 1 - mix : 0) + (to === season ? mix : 0);
}

export function sameSeason(a: SeasonSample, b: SeasonSample) {
  return a.from === b.from && a.to === b.to && a.mix === b.mix;
}
