export type UtcInstant = string & { readonly __brand: 'UtcInstant' };
export type LocalCheckedAt = string & { readonly __brand: 'LocalCheckedAt' };

const UTC_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const LOCAL_STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{2}:\d{2}(?: .+)?$/;

export function isUtcInstant(value: string): value is UtcInstant {
  return UTC_INSTANT.test(value);
}

export function isLocalCheckedAt(value: string): value is LocalCheckedAt {
  return LOCAL_STAMP.test(value);
}

export function utcInstantFromDate(instant: Date): UtcInstant {
  const value = instant.toISOString();
  if (!isUtcInstant(value)) throw new Error(`UTC instant was not ISO-8601: ${value}`);
  return value;
}

function pad(value: number, width: number): string {
  return String(value).padStart(width, '0');
}

export function formatCheckedAtLocal(instant: Date): LocalCheckedAt {
  const offsetMinutes = -instant.getTimezoneOffset();
  const absoluteMinutes = Math.abs(offsetMinutes);
  const stamp =
    `${pad(instant.getFullYear(), 4)}-${pad(instant.getMonth() + 1, 2)}-${pad(instant.getDate(), 2)}` +
    `T${pad(instant.getHours(), 2)}:${pad(instant.getMinutes(), 2)}:${pad(instant.getSeconds(), 2)}` +
    `.${pad(instant.getMilliseconds(), 3)}` +
    `${offsetMinutes >= 0 ? '+' : '-'}${pad(Math.floor(absoluteMinutes / 60), 2)}:${pad(absoluteMinutes % 60, 2)}`;
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const value = zone ? `${stamp} ${zone}` : stamp;
  if (!isLocalCheckedAt(value)) throw new Error(`local stamp was not zoned ISO-8601: ${value}`);
  return value;
}
