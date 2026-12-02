export function isOfflineDockStatus(status?: string | null): boolean {
  const normalized = status?.trim().toLowerCase();
  return normalized === 'offline' || normalized === 'blocked';
}
