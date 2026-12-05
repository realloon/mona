const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

export function formatRfc9557Local(
  date: Date,
  timeZone: string = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const y = date.getFullYear();
  const m = pad(date.getMonth() + 1);
  const d = pad(date.getDate());
  const hh = pad(date.getHours());
  const mm = pad(date.getMinutes());
  const ss = pad(date.getSeconds());

  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const absOffset = Math.abs(offsetMinutes);
  const offH = pad(Math.floor(absOffset / 60));
  const offM = pad(absOffset % 60);
  const weekday = WEEKDAYS[date.getDay()]!;

  return `${y}-${m}-${d}T${hh}:${mm}:${ss}${sign}${offH}:${offM}[${timeZone}] (${weekday})`;
}

export function formatElapsed(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }

  const days = Math.floor(totalSeconds / 86_400);
  const hours = Math.floor((totalSeconds % 86_400) / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;

  if (days > 0) {
    const parts = [`${days}d`];
    if (hours > 0) parts.push(`${hours}h`);
    if (minutes > 0) parts.push(`${minutes}m`);
    return parts.join(" ");
  }

  if (hours > 0) {
    return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  }

  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
}

export function buildTimeContextText(
  now: Date,
  previousMessageAt?: Date | null,
  timeZone?: string,
): string {
  const lines = [`Current time: ${formatRfc9557Local(now, timeZone)}`];
  if (previousMessageAt) {
    lines.push(`Elapsed since previous message: ${formatElapsed(now.getTime() - previousMessageAt.getTime())}`);
  }
  return lines.join("\n");
}
