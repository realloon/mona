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

interface FieldRange {
  name: string;
  min: number;
  max: number;
  normalize?: (value: number) => number;
}

const MINUTE_RANGE: FieldRange = { name: "minute", min: 0, max: 59 };
const HOUR_RANGE: FieldRange = { name: "hour", min: 0, max: 23 };
const DOM_RANGE: FieldRange = { name: "day-of-month", min: 1, max: 31 };
const MONTH_RANGE: FieldRange = { name: "month", min: 1, max: 12 };
const DOW_RANGE: FieldRange = {
  name: "day-of-week",
  min: 0,
  max: 7,
  normalize: (v) => (v === 7 ? 0 : v),
};

export function parseCron(expression: string): ParsedCron {
  const trimmed = expression.trim();
  const fields = trimmed.split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(
      `Invalid cron expression '${expression}': expected 5 fields (minute hour day-of-month month day-of-week)`,
    );
  }

  const [minField, hourField, domField, monthField, dowField] = fields as [
    string,
    string,
    string,
    string,
    string,
  ];

  return {
    expression: trimmed,
    minutes: parseField(minField, MINUTE_RANGE),
    hours: parseField(hourField, HOUR_RANGE),
    daysOfMonth: parseField(domField, DOM_RANGE),
    months: parseField(monthField, MONTH_RANGE),
    daysOfWeek: parseField(dowField, DOW_RANGE),
    dayOfMonthWildcard: domField === "*",
    dayOfWeekWildcard: dowField === "*",
  };
}

export function matchesCron(cron: ParsedCron, date: Date): boolean {
  if (!cron.minutes.has(date.getMinutes())) return false;
  if (!cron.hours.has(date.getHours())) return false;
  if (!cron.months.has(date.getMonth() + 1)) return false;

  const domMatch = cron.daysOfMonth.has(date.getDate());
  const dowMatch = cron.daysOfWeek.has(date.getDay());

  if (!cron.dayOfMonthWildcard && !cron.dayOfWeekWildcard) {
    return domMatch || dowMatch;
  }
  return domMatch && dowMatch;
}

export function getNextCronDate(cron: ParsedCron, after: Date = new Date()): Date | null {
  const candidate = new Date(after.getTime());
  candidate.setSeconds(0, 0);
  candidate.setMinutes(candidate.getMinutes() + 1);

  // Search up to 4 years (covers leap years like Feb 29)
  const maxMinutes = 4 * 366 * 24 * 60;
  for (let i = 0; i < maxMinutes; i++) {
    if (matchesCron(cron, candidate)) {
      return candidate;
    }
    candidate.setMinutes(candidate.getMinutes() + 1);
  }

  return null;
}

export function formatLocalMinuteKey(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function formatLocalDateTime(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function parseField(field: string, range: FieldRange): Set<number> {
  const values = new Set<number>();
  const parts = field.split(",");

  for (const part of parts) {
    if (!part) {
      throw new Error(`Invalid ${range.name} cron field '${field}'`);
    }

    const slashParts = part.split("/");
    if (slashParts.length > 2) {
      throw new Error(`Invalid ${range.name} cron token '${part}'`);
    }

    const base = slashParts[0]!;
    const stepStr = slashParts[1];
    let step = 1;

    if (stepStr !== undefined) {
      step = parseStrictInt(stepStr, `${range.name} step`);
      if (step < 1) {
        throw new Error(`Invalid ${range.name} step '${stepStr}': must be >= 1`);
      }
    }

    let start: number;
    let end: number;

    if (base === "*") {
      start = range.min;
      end = range.normalize ? range.max - 1 : range.max;
    } else if (base.includes("-")) {
      const bounds = base.split("-");
      if (bounds.length !== 2) {
        throw new Error(`Invalid ${range.name} range '${base}'`);
      }
      start = parseStrictInt(bounds[0]!, range.name);
      end = parseStrictInt(bounds[1]!, range.name);
      validateBounds(start, range);
      validateBounds(end, range);
      if (start > end) {
        throw new Error(`Invalid ${range.name} range '${base}': start > end`);
      }
    } else {
      start = parseStrictInt(base, range.name);
      validateBounds(start, range);
      end = stepStr !== undefined ? (range.normalize ? range.max - 1 : range.max) : start;
    }

    for (let v = start; v <= end; v += step) {
      values.add(range.normalize ? range.normalize(v) : v);
    }
  }

  if (values.size === 0) {
    throw new Error(`Empty ${range.name} cron field '${field}'`);
  }

  return values;
}

function parseStrictInt(raw: string, label: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new Error(`Invalid ${label} value '${raw}'`);
  }
  return Number(raw);
}

function validateBounds(value: number, range: FieldRange): void {
  if (value < range.min || value > range.max) {
    throw new Error(
      `Out-of-range ${range.name} value ${value} (expected ${range.min}-${range.max})`,
    );
  }
}
