export interface ParsedCron {
  expression: string;
  minutes: ReadonlySet<number>;
  hours: ReadonlySet<number>;
  daysOfMonth: ReadonlySet<number>;
  months: ReadonlySet<number>;
  daysOfWeek: ReadonlySet<number>;
  dayOfMonthWildcard: boolean;
  dayOfWeekWildcard: boolean;
}

interface FieldRange { name: string; min: number; max: number; normalize?: (v: number) => number; }

const RANGES: readonly FieldRange[] = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "day-of-month", min: 1, max: 31 },
  { name: "month", min: 1, max: 12 },
  { name: "day-of-week", min: 0, max: 7, normalize: (v) => (v === 7 ? 0 : v) },
];

const pad = (n: number) => String(n).padStart(2, "0");

export const formatLocalDate = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
export const formatLocalMinuteKey = (d: Date) => `${formatLocalDate(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
export const formatLocalDateTime = (d: Date) => `${formatLocalDate(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;

export function parseCron(expression: string): ParsedCron {
  const trimmed = expression.trim();
  const fields = trimmed.split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(`Invalid cron expression '${expression}': expected 5 fields (minute hour day-of-month month day-of-week)`);
  }
  const [minutes, hours, daysOfMonth, months, daysOfWeek] = fields.map((f, i) => parseField(f, RANGES[i]!)) as [
    Set<number>, Set<number>, Set<number>, Set<number>, Set<number>,
  ];
  return {
    expression: trimmed,
    minutes,
    hours,
    daysOfMonth,
    months,
    daysOfWeek,
    dayOfMonthWildcard: fields[2] === "*",
    dayOfWeekWildcard: fields[4] === "*",
  };
}

export function matchesCron(cron: ParsedCron, date: Date): boolean {
  if (!cron.minutes.has(date.getMinutes()) || !cron.hours.has(date.getHours()) || !cron.months.has(date.getMonth() + 1)) {
    return false;
  }
  const dom = cron.daysOfMonth.has(date.getDate());
  const dow = cron.daysOfWeek.has(date.getDay());
  return !cron.dayOfMonthWildcard && !cron.dayOfWeekWildcard ? dom || dow : dom && dow;
}

export function getNextCronDate(cron: ParsedCron, after: Date = new Date()): Date | null {
  const c = new Date(after.getTime());
  c.setSeconds(0, 0);
  c.setMinutes(c.getMinutes() + 1);
  const limitYear = after.getFullYear() + 5;

  while (c.getFullYear() <= limitYear) {
    if (!cron.months.has(c.getMonth() + 1)) {
      c.setMonth(c.getMonth() + 1, 1);
      c.setHours(0, 0, 0, 0);
      continue;
    }
    const dom = cron.daysOfMonth.has(c.getDate());
    const dow = cron.daysOfWeek.has(c.getDay());
    const dayOk = !cron.dayOfMonthWildcard && !cron.dayOfWeekWildcard ? dom || dow : dom && dow;
    if (!dayOk) {
      c.setDate(c.getDate() + 1);
      c.setHours(0, 0, 0, 0);
      continue;
    }
    if (!cron.hours.has(c.getHours())) {
      c.setHours(c.getHours() + 1, 0, 0, 0);
      continue;
    }
    if (!cron.minutes.has(c.getMinutes())) {
      c.setMinutes(c.getMinutes() + 1, 0, 0);
      continue;
    }
    return c;
  }
  return null;
}

function parseStrictInt(raw: string, label: string): number {
  if (!/^\d+$/.test(raw)) throw new Error(`Invalid ${label} value '${raw}'`);
  return Number(raw);
}

function checkBounds(v: number, r: FieldRange): void {
  if (v < r.min || v > r.max) throw new Error(`Out-of-range ${r.name} value ${v} (expected ${r.min}-${r.max})`);
}

function parseField(field: string, range: FieldRange): Set<number> {
  const values = new Set<number>();
  const upper = range.normalize ? range.max - 1 : range.max;

  for (const part of field.split(",")) {
    if (!part) throw new Error(`Invalid ${range.name} cron field '${field}'`);
    const slashParts = part.split("/");
    if (slashParts.length > 2) throw new Error(`Invalid ${range.name} cron token '${part}'`);

    const [base, stepStr] = slashParts as [string, string | undefined];
    const step = stepStr !== undefined ? parseStrictInt(stepStr, `${range.name} step`) : 1;
    if (step < 1) throw new Error(`Invalid ${range.name} step '${stepStr}': must be >= 1`);

    let start: number;
    let end: number;
    if (base === "*") {
      start = range.min;
      end = upper;
    } else if (base.includes("-")) {
      const bounds = base.split("-");
      if (bounds.length !== 2) throw new Error(`Invalid ${range.name} range '${base}'`);
      start = parseStrictInt(bounds[0]!, range.name);
      end = parseStrictInt(bounds[1]!, range.name);
      checkBounds(start, range);
      checkBounds(end, range);
      if (start > end) throw new Error(`Invalid ${range.name} range '${base}': start > end`);
    } else {
      start = parseStrictInt(base, range.name);
      checkBounds(start, range);
      end = stepStr !== undefined ? upper : start;
    }

    for (let v = start; v <= end; v += step) values.add(range.normalize ? range.normalize(v) : v);
  }

  if (values.size === 0) throw new Error(`Empty ${range.name} cron field '${field}'`);
  return values;
}
