export function asIso(value: Date | string): string {
  const timestamp = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(timestamp.valueOf())) throw new Error('TIMESTAMP_INVALID');
  return timestamp.toISOString();
}
