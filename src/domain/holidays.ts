// @aitri-trace domain:holidays — feature ingreso-en-ciclo-futuro (FR-3509).
//
// Module:       src/domain/holidays.ts
// Purpose:      Los festivos de Colombia de un año y si un día es hábil. La ventana del pago
//               adelantado (FR-3509) se cuenta en días hábiles, y el salario que llega antes de un
//               puente tiene que caer dentro: el 21 que es lunes festivo empuja la ventana al
//               miércoles anterior.
// Dependencies: ninguna.
//
// PURO Y SIN RELOJ: el año y el día entran como argumento. Sin servicio externo (ADR-03): las reglas
// de la Ley 51 de 1983 (festivos fijos, trasladados al lunes y los que dependen de la Pascua) se
// calculan, así que valen para cualquier año sin mantener tablas.

const DAY_MS = 86_400_000;
const SUNDAY = 0;
const SATURDAY = 6;
const MONDAY = 1;
const DAYS_PER_WEEK = 7;
/** Años en los que el cálculo es fiable; fuera de ellos solo cuentan los fines de semana. */
export const HOLIDAY_YEAR_MIN = 1900;
export const HOLIDAY_YEAR_MAX = 2199;

/** Festivos que caen siempre en su fecha (mes, día). */
const FIXED: readonly (readonly [number, number])[] = [[1, 1], [5, 1], [7, 20], [8, 7], [12, 8], [12, 25]];
/** Festivos que se trasladan al lunes siguiente si no caen en lunes (Ley Emiliani). */
const MOVED_TO_MONDAY: readonly (readonly [number, number])[] = [[1, 6], [3, 19], [6, 29], [8, 15], [10, 12], [11, 1], [11, 11]];
/** Desplazamientos desde el Domingo de Pascua que NO se trasladan: Jueves y Viernes Santo. */
const EASTER_FIXED_OFFSETS: readonly number[] = [-3, -2];
/** Desplazamientos desde la Pascua YA trasladados al lunes: Ascensión, Corpus Christi y Sagrado Corazón. */
const EASTER_MONDAY_OFFSETS: readonly number[] = [43, 64, 71];

const cache = new Map<number, ReadonlySet<string>>();

/** «YYYY-MM-DD» de una fecha UTC. */
function iso(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * El Domingo de Pascua de un año gregoriano (algoritmo anónimo de Meeus/Jones/Butcher).
 *
 * @param y Año.
 * @returns Milisegundos UTC del domingo de Pascua.
 * @throws Nunca.
 */
function easter(y: number): number {
  const a = y % 19;
  const b = Math.floor(y / 100);
  const c = y % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return Date.UTC(y, month - 1, day);
}

/** El lunes de la fecha si es lunes, o el siguiente. */
function nextMonday(ms: number): number {
  const wd = new Date(ms).getUTCDay();
  return ms + ((MONDAY - wd + DAYS_PER_WEEK) % DAYS_PER_WEEK) * DAY_MS;
}

/**
 * Los festivos de Colombia de un año, como «YYYY-MM-DD». Memoizado por año.
 *
 * @param year Año gregoriano.
 * @returns El conjunto de festivos (18 por año); vacío fuera de HOLIDAY_YEAR_MIN..HOLIDAY_YEAR_MAX.
 * @throws Nunca.
 *
 * @aitri-trace FR-ID: FR-3509, US-ID: US-3509, AC-ID: AC-3509a, TC-ID: TC-ICF-080h, TC-ICF-086e, TC-ICF-089e
 */
export function colombianHolidays(year: number): ReadonlySet<string> {
  if (!Number.isInteger(year) || year < HOLIDAY_YEAR_MIN || year > HOLIDAY_YEAR_MAX) return new Set();
  const hit = cache.get(year);
  if (hit) return hit;
  const out = new Set<string>();
  for (const [m, d] of FIXED) out.add(iso(Date.UTC(year, m - 1, d)));
  for (const [m, d] of MOVED_TO_MONDAY) out.add(iso(nextMonday(Date.UTC(year, m - 1, d))));
  const e = easter(year);
  for (const off of EASTER_FIXED_OFFSETS) out.add(iso(e + off * DAY_MS));
  for (const off of EASTER_MONDAY_OFFSETS) out.add(iso(e + off * DAY_MS));
  cache.set(year, out);
  return out;
}

/**
 * ¿Es hábil el día? De lunes a viernes y no festivo de Colombia.
 *
 * @param isoDay «YYYY-MM-DD» (lo que siga se ignora: admite «YYYY-MM-DDTHH:mm»).
 * @returns true si es hábil; false en fin de semana, festivo o fecha ilegible.
 * @throws Nunca.
 *
 * @aitri-trace FR-ID: FR-3509, US-ID: US-3509, AC-ID: AC-3509d, TC-ID: TC-ICF-089e
 */
export function isBusinessDay(isoDay: string): boolean {
  const day = isoDay.slice(0, 10);
  const ms = Date.parse(`${day}T00:00:00Z`);
  if (Number.isNaN(ms)) return false;
  const wd = new Date(ms).getUTCDay();
  if (wd === SUNDAY || wd === SATURDAY) return false;
  return !colombianHolidays(Number(day.slice(0, 4))).has(day);
}
