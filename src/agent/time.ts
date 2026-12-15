const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const pad = (n: number) => String(n).padStart(2, "0");

export function formatRfc9557Local(
  date: Date,
  timeZone: string = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
): string {
  const offset = -date.getTimezoneOffset();
  const sign = offset >= 0 ? "+" : "-";
  const abs = Math.abs(offset);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}[${timeZone}] (${WEEKDAYS[date.getDay()]})`;
}

export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  if (total < 60) return `${total}s`;
  const days = Math.floor(total / 86_400);
  const hours = Math.floor((total % 86_400) / 3_600);
  const minutes = Math.floor((total % 3_600) / 60);
  const seconds = total % 60;
  if (days > 0) return [`${days}d`, hours ? `${hours}h` : "", minutes ? `${minutes}m` : ""].filter(Boolean).join(" ");
  if (hours > 0) return minutes ? `${hours}h ${minutes}m` : `${hours}h`;
  return seconds ? `${minutes}m ${seconds}s` : `${minutes}m`;
}

export function buildTimeContextText(now: Date, previousMessageAt?: Date | null, timeZone?: string): string {
  const base = `Current time: ${formatRfc9557Local(now, timeZone)}`;
  return previousMessageAt
    ? `${base}\nElapsed since previous message: ${formatElapsed(now.getTime() - previousMessageAt.getTime())}`
    : base;
}
