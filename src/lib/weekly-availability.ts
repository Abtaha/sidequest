import { z } from "zod";

export const weekdays = [
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
  "Sunday",
] as const;

const weeklyWindow = z
  .object({
    day: z.number().int().min(1).max(7),
    start: z.number().int().min(0).max(1438),
    end: z.number().int().min(1).max(1439),
  })
  .refine(({ start, end }) => start < end, "End must follow start");

export const weeklyAvailabilitySchema = z.array(weeklyWindow).max(30);
export type WeeklyAvailability = z.infer<typeof weeklyAvailabilitySchema>;

export function weeklyPresets(labels: string[]): WeeklyAvailability {
  const presets: Record<string, [number[], number, number]> = {
    "Weekday mornings": [[1, 2, 3, 4, 5], 9, 12],
    "Weekday afternoons": [[1, 2, 3, 4, 5], 12, 18],
    "Weekday evenings": [[1, 2, 3, 4, 5], 18, 22],
    Weekends: [[6, 7], 9, 22],
  };
  return labels.flatMap((label) => {
    const preset = presets[label];
    if (!preset) return [];
    const [days, start, end] = preset;
    return days.map((day) => ({ day, start: start * 60, end: end * 60 }));
  });
}

export function upcomingWeeklyWindows(weekly: WeeklyAvailability, now: Date) {
  const dayMs = 86_400_000;
  const koreaOffset = 9 * 60 * 60_000;
  const midnight =
    Math.floor((+now + koreaOffset) / dayMs) * dayMs - koreaOffset;
  const firstDay = new Date(midnight + koreaOffset).getUTCDay() || 7;
  const windows: { start: string; end: string }[] = [];
  for (let offset = 0; offset <= 30; offset++) {
    const day = ((firstDay + offset - 1) % 7) + 1;
    const date = midnight + offset * dayMs;
    const daily = weekly
      .filter((window) => window.day === day)
      .sort((a, b) => a.start - b.start);
    const merged: WeeklyAvailability = [];
    for (const window of daily) {
      const prior = merged.at(-1);
      if (prior && window.start <= prior.end)
        prior.end = Math.max(prior.end, window.end);
      else merged.push({ ...window });
    }
    for (const { start, end } of merged) {
      const finish = date + end * 60_000;
      if (finish > +now)
        windows.push({
          start: new Date(date + start * 60_000).toISOString(),
          end: new Date(finish).toISOString(),
        });
    }
  }
  return windows;
}

export function clockMinutes(time: string) {
  const exact = /^(\d{1,2})(?::([0-5]\d))?\s*(a\.?m\.?|p\.?m\.?)?$/iu.exec(
    time.trim(),
  );
  if (!exact || (!exact[2] && !exact[3])) return undefined;
  let hours = Number(exact[1]);
  if (exact[3]) {
    if (hours < 1 || hours > 12) return undefined;
    hours = (hours % 12) + (exact[3].toLowerCase().startsWith("p") ? 12 : 0);
  }
  return hours <= 23 ? hours * 60 + Number(exact[2] ?? 0) : undefined;
}

export function formatWeeklyTime(minutes: number) {
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
}

function recurringDays(value: string) {
  const text = value.toLowerCase().trim();
  if (
    /^(?:every\s+)?(?:weekdays|monday\s+(?:to|through)\s+friday)$/u.test(text)
  )
    return [1, 2, 3, 4, 5];
  if (/^(?:every\s+)?weekends$/u.test(text)) return [6, 7];
  if (/^(?:every day|daily)$/u.test(text)) return [1, 2, 3, 4, 5, 6, 7];
  const every = /^(?:every|each)\s+/u.test(text);
  const fields = text
    .replace(/^(?:every|each)\s+/u, "")
    .split(/\s*(?:,\s*(?:and\s+)?|\s+and\s+)\s*/u);
  const days = fields.map(
    (field) =>
      weekdays.findIndex(
        (day) =>
          (every && field === day.toLowerCase()) ||
          field === day.toLowerCase() + "s",
      ) + 1,
  );
  return days.every(Boolean)
    ? [...new Set(days)].sort((a, b) => a - b)
    : undefined;
}

export function weeklyChatChange(
  message: string,
):
  | { days: number[]; windows: WeeklyAvailability }
  | { clarification: string }
  | undefined {
  const normalized = message
    .trim()
    .replace(/[’‘]/gu, "'")
    .replace(/[.!]+$/u, "");
  const removal =
    /^(?:i (?:can't do|(?:am|'m) not available|am no longer free|can't meet) (?:on )?|i'm busy (?:on )?|remove (?:my )?)(.+?)(?: from my weekly (?:schedule|availability)| anymore)?$/iu.exec(
      normalized,
    );
  if (removal?.[1]) {
    const days = recurringDays(removal[1]);
    if (days) return { days, windows: [] as WeeklyAvailability };
  }
  const change =
    /^(?:i(?:'m| am) (?:free|available) (?:on )?|i (?:can do|can meet) (?:on )?|(?:set|change) my (?:weekly )?availability (?:to|on) )(.+?)\s+(?:from\s+)?(\d{1,2}(?::[0-5]\d)?\s*(?:a\.?m\.?|p\.?m\.?)?)\s*(?:to|[-–])\s*(\d{1,2}(?::[0-5]\d)?\s*(?:a\.?m\.?|p\.?m\.?)?)(?:\s+(?:KST|Korea time))?$/iu.exec(
      normalized,
    );
  if (!change?.[1] || !change[2] || !change[3]) return;
  const days = recurringDays(change[1]);
  if (!days) return;
  const endSuffix = /[ap]\.?m\.?$/iu.exec(change[3].trim())?.[0];
  const start =
    clockMinutes(change[2]) ??
    (endSuffix ? clockMinutes(change[2].trim() + " " + endSuffix) : undefined);
  const end = clockMinutes(change[3]);
  if (start === undefined || end === undefined || end <= start) {
    return {
      clarification:
        "What start and end times should I save? Try 2 to 6 pm or 14:00 to 18:00, in Korea time.",
    };
  }
  return { days, windows: days.map((day) => ({ day, start, end })) };
}
