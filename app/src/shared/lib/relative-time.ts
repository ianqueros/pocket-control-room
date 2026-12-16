export function formatAge(timestamp: number, now: number) {
  const seconds = Math.max(0, Math.floor((now - timestamp) / 1_000));
  if (seconds >= 86_400) {
    const days = Math.floor(seconds / 86_400);
    return `${days} ${days === 1 ? "day" : "days"} ago`;
  }
  if (seconds >= 3_600) return `${Math.floor(seconds / 3_600)} h ago`;
  if (seconds >= 60) return `${Math.floor(seconds / 60)} min ago`;
  return seconds === 0 ? "just now" : `${seconds} s ago`;
}
