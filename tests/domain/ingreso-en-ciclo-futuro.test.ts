/**
 * Feature ingreso-en-ciclo-futuro · EP-01 — el dominio.
 *
 * Módulo:       tests/domain/ingreso-en-ciclo-futuro.test.ts
 * Propósito:    La regla única del periodo válido (FR-3501), la ventana del pago adelantado en días
 *               hábiles con festivos de Colombia (FR-3509), la edición que conserva el ciclo elegido
 *               (FR-3504), la reubicación que respeta los ingresos diferidos (FR-3507) y las opciones
 *               del selector «Cuenta en» (FR-3502). Más las regresiones de dominio (NFR-3501/3502/3503/3507).
 * Dependencias: el dominio puro; ninguna base de datos.
 *
 * Cifras inventadas. Ciclo con día de pago 21: «2026-12» va del 21-nov-2026 al 20-dic-2026.
 */
import { describe, expect, it } from "vitest";
import {
  buildCalendar, countsInOptions, isValidMovementPeriod, MONTH_CALENDAR, periodRange, proposeOpeningCycle, relocate,
} from "@/domain";
import { editMovement, OPENING_ADJUSTMENT_PREFIX, repairOpeningAdjustmentDates } from "@/domain/adjust";
import { colombianHolidays, isBusinessDay } from "@/domain/holidays";
import { movementEditVerdict, type MovementDraft } from "@/domain/movementEditVerdict";
import { addMovement } from "@/domain/mutations";
import type { CycleConfig, CycleVersion, LedgerNode, LedgerState, Movement, NodeType, PeriodKey } from "@/domain/types";

const HOY = "2026-12-09";
const version = (over: Partial<CycleVersion> = {}): CycleVersion => ({
  seq: 1, mode: "cycle", anchorDay: 21, eomPolicy: "last_day", effectiveFrom: "2026-01-01", firstPay: null,
  restoreStartMonth: "2026-01", createdAt: "2026-01-01T00:00:00.000Z", ...over,
});
const CFG21: CycleConfig = { mode: "cycle", versions: [version()] };
const BOUNDS = { from: "2026-01" as PeriodKey, to: "2029-06" as PeriodKey };
const CAL = buildCalendar(CFG21, BOUNDS);
/** El día de pago pasa a `day` desde `firstPay`. */
const cfgCambio = (day: number, firstPay: string): CycleConfig => ({
  mode: "cycle",
  versions: [version(), version({ seq: 2, anchorDay: day, effectiveFrom: firstPay, firstPay, restoreStartMonth: null, createdAt: `${firstPay}T00:00:00.000Z` })],
});
const ACTIVOS: PeriodKey[] = CAL.keys("2026-01", "2027-12");

const NODES: LedgerNode[] = [
  { id: "g-ing", ownerId: "local", type: "income", level: "group", parentId: null, name: "Trabajo", icon: null, order: 0 },
  { id: "primas", ownerId: "local", type: "income", level: "category", parentId: "g-ing", name: "Primas", icon: null, order: 1 },
  { id: "g-gas", ownerId: "local", type: "expense", level: "group", parentId: null, name: "Casa", icon: null, order: 2 },
  { id: "mercado", ownerId: "local", type: "expense", level: "category", parentId: "g-gas", name: "Mercado", icon: null, order: 3 },
];

const mov = (over: Partial<Movement> & { period: PeriodKey; date: string }): Movement => ({
  id: "m1", ownerId: "local", type: "income", catId: "primas", subId: null, target: "primas", amount: 1_000_000, createdAt: 1, ...over,
});
/** Estado con UN movimiento y su celda de Ejecutado cuadrada. */
const conUno = (m: Movement, extra: Partial<LedgerState> = {}): LedgerState => ({
  ownerId: "local", nodes: NODES, budgets: {}, actuals: { [m.target]: { [m.period]: m.amount } }, movements: [m], cycles: CFG21,
  ...extra,
} as LedgerState);
const draft = (m: Movement, over: Partial<MovementDraft> = {}): MovementDraft => ({
  amount: String(m.amount), note: m.note ?? "", date: m.date!, target: m.target, ...over,
});
const estadoDe = (r: ReturnType<typeof editMovement>): LedgerState => {
  if (!("state" in r)) throw new Error(`rechazado: ${JSON.stringify(r)}`);
  return r.state;
};
const valido = (type: NodeType, date: string, period: string, cal = CAL, kind?: Movement["kind"]) =>
  isValidMovementPeriod(cal, { type, date, period, ...(kind ? { kind } : {}) });

describe("FR-3501 · la regla única del periodo válido", () => {
  it("TC-ICF-001h: un ingreso vale en el periodo de su fecha y en los posteriores", () => {
    // @aitri-tc TC-ICF-001h
    expect(["2026-11", "2026-12", "2027-01", "2027-06"].map((p) => valido("income", "2026-11-10T12:00", p))).toEqual([true, true, true, true]);
  });

  it("TC-ICF-002f: un ingreso en un periodo anterior al de su fecha es inválido", () => {
    // @aitri-tc TC-ICF-002f
    expect(valido("income", "2026-11-10T12:00", "2026-10")).toBe(false);
    expect(valido("income", "2026-11-10T12:00", "2026-09")).toBe(false);
    expect(valido("income", "2026-11-10T12:00", "2026-11")).toBe(true);
  });

  it("TC-ICF-003f: gasto y operación de bolsillo solo valen en el periodo de su fecha", () => {
    // @aitri-tc TC-ICF-003f
    expect(valido("expense", "2026-11-10T12:00", "2026-12")).toBe(false);
    expect(valido("transfer", "2026-11-10T12:00", "2026-12")).toBe(false);
    expect(valido("expense", "2026-11-10T12:00", "2026-11")).toBe(true);
    expect(valido("transfer", "2026-11-10T12:00", "2026-11")).toBe(true);
  });

  it("TC-ICF-004e: en modo mes la regla usa el mes de la fecha", () => {
    // @aitri-tc TC-ICF-004e
    expect(valido("income", "2026-11-28T12:00", "2027-02", MONTH_CALENDAR)).toBe(true);
    expect(valido("income", "2026-11-28T12:00", "2026-10", MONTH_CALENDAR)).toBe(false);
    expect(valido("income", "2026-11-28T12:00", "2026-11", MONTH_CALENDAR)).toBe(true);
  });

  it("TC-ICF-005e: un ajuste no se considera diferido", () => {
    // @aitri-tc TC-ICF-005e
    expect(valido("income", "2026-11-10T12:00", "2026-12", CAL, "adjustment")).toBe(false);
    expect(valido("income", "2026-11-10T12:00", "2026-11", CAL, "adjustment")).toBe(true);
  });

  it("TC-ICF-008e: un periodo posterior que el calendario no contiene es inválido", () => {
    // @aitri-tc TC-ICF-008e
    expect(valido("income", "2026-11-10T12:00", "2026-12t", MONTH_CALENDAR)).toBe(false);
    expect(valido("income", "2026-11-10T12:00", "2026-12t", CAL)).toBe(false);
    expect(valido("income", "2026-11-10T12:00", "2026-12", MONTH_CALENDAR)).toBe(true);
  });

  it("TC-ICF-009e: 3000 movimientos de escala real sin falsos rechazos; solo los gastos movidos caen", () => {
    // @aitri-tc TC-ICF-009e
    const dias = periodRange("2026-01", "2027-12").flatMap((m) => ["05", "15", "25"].map((d) => `${m}-${d}T12:00`));
    const movs: Array<{ type: NodeType; date: string; period: PeriodKey }> = [];
    for (let i = 0; i < 1000; i++) {
      const date = dias[i % dias.length]!;
      const p = CAL.periodForDate(date);
      movs.push({ type: "expense", date, period: p });
      movs.push({ type: "income", date, period: p });
      let diferido = p;
      for (let k = 0; k < 1 + (i % 12); k++) diferido = CAL.next(diferido);
      movs.push({ type: "income", date, period: diferido });
    }
    expect(movs).toHaveLength(3000);
    expect(movs.filter((m) => isValidMovementPeriod(CAL, m))).toHaveLength(3000);
    const gastos = movs.filter((m) => m.type === "expense").slice(0, 50).map((m) => ({ ...m, period: CAL.next(m.period) }));
    const mezcla = [...gastos, ...movs.filter((m) => m.type === "income")];
    expect(mezcla.filter((m) => !isValidMovementPeriod(CAL, m))).toEqual(gastos);
  });
});

describe("FR-3502 · las opciones del selector «Cuenta en»", () => {
  it("TC-ICF-018f: su fecha + 12 siguientes para un ingreso, solo la suya para un gasto, recortado a lo activo", () => {
    // @aitri-tc TC-ICF-018f
    const ing = countsInOptions(CAL, "income", "2026-11-10T12:00", ACTIVOS);
    expect(ing).toEqual(periodRange("2026-11", "2027-11"));
    expect(ing).toHaveLength(13);
    expect(countsInOptions(CAL, "expense", "2026-11-10T12:00", ACTIVOS)).toEqual(["2026-11"]);
    expect(countsInOptions(CAL, "income", "2026-11-10T12:00", CAL.keys("2026-01", "2027-03"))).toEqual(periodRange("2026-11", "2027-03"));
  });
});

describe("FR-3504 · editar conserva el ciclo elegido", () => {
  const P = ACTIVOS;

  it("TC-ICF-030h: cambiar la fecha dentro del ciclo elegido lo conserva", () => {
    // @aitri-tc TC-ICF-030h
    const m = mov({ amount: 5_000_000, date: "2026-11-19T12:00", period: "2026-12" });
    const s = estadoDe(editMovement(conUno(m), "m1", { date: "2026-11-20T12:00" }, CAL, P));
    expect(s.movements[0]).toMatchObject({ period: "2026-12", date: "2026-11-20T12:00" });
    expect(s.actuals.primas?.["2026-12"]).toBe(5_000_000);
    expect(s.actuals.primas?.["2026-11"] ?? 0).toBe(0);
  });

  it("TC-ICF-031h: cambiar el monto conserva el ciclo diferido", () => {
    // @aitri-tc TC-ICF-031h
    const m = mov({ date: "2026-11-10T12:00", period: "2027-06" });
    const s = estadoDe(editMovement(conUno(m), "m1", { amount: 1_200_000 }, CAL, P));
    expect(s.movements[0]!.period).toBe("2027-06");
    expect(s.actuals.primas?.["2027-06"]).toBe(1_200_000);
    expect(s.actuals.primas?.["2026-11"] ?? 0).toBe(0);
  });

  it("TC-ICF-032e: un ingreso por su fecha sigue a la fecha nueva", () => {
    // @aitri-tc TC-ICF-032e
    const m = mov({ amount: 300_000, date: "2026-11-10T12:00", period: "2026-11" });
    const s = estadoDe(editMovement(conUno(m), "m1", { date: "2026-12-05T12:00" }, CAL, P));
    expect(s.movements[0]!.period).toBe("2026-12");
    expect(s.actuals.primas?.["2026-11"]).toBe(0);
    expect(s.actuals.primas?.["2026-12"]).toBe(300_000);
  });

  it("TC-ICF-033e: si la fecha nueva cae después del ciclo elegido, pasa al de la fecha nueva", () => {
    // @aitri-tc TC-ICF-033e
    const m = mov({ date: "2026-11-10T12:00", period: "2026-12" });
    const s = estadoDe(editMovement(conUno(m), "m1", { date: "2027-01-15T12:00" }, CAL, P));
    expect(s.movements[0]!.period).toBe("2027-01");
  });

  it("TC-ICF-035f: un period explícito anterior a la fecha se rechaza sin mutar", () => {
    // @aitri-tc TC-ICF-035f
    const m = mov({ date: "2026-11-10T12:00", period: "2026-11" });
    const antes = conUno(m);
    const copia = structuredClone(antes);
    expect(editMovement(antes, "m1", { period: "2026-10" }, CAL, P)).toEqual({ rejected: "period_not_allowed" });
    expect(antes).toEqual(copia);
  });

  it("TC-ICF-036e: period manda sobre countInOpeningCycle", () => {
    // @aitri-tc TC-ICF-036e
    const m = mov({ date: "2026-11-19T12:00", period: "2026-11" });
    const s = estadoDe(editMovement(conUno(m), "m1", { countInOpeningCycle: true, period: "2027-01" }, CAL, P));
    expect(s.movements[0]!.period).toBe("2027-01");
  });

  it("TC-ICF-037e: borde: el último día del ciclo elegido lo conserva; el primero del siguiente no", () => {
    // @aitri-tc TC-ICF-037e
    const m = mov({ date: "2026-11-10T12:00", period: "2026-12" });
    expect(estadoDe(editMovement(conUno(m), "m1", { date: "2026-12-20T12:00" }, CAL, P)).movements[0]!.period).toBe("2026-12");
    expect(estadoDe(editMovement(conUno(m), "m1", { date: "2026-12-21T12:00" }, CAL, P)).movements[0]!.period).toBe("2027-01");
  });
});

describe("FR-3507 · cambiar el calendario respeta los ingresos diferidos", () => {
  const ok = (r: ReturnType<typeof relocate>): LedgerState => {
    if ("blocked" in r) throw new Error(`bloqueada: ${r.blocked} ${JSON.stringify(r.detail)}`);
    return r.state;
  };
  const diferido = () => conUno(mov({ date: "2026-11-10T12:00", period: "2027-06" }));

  it("TC-ICF-060h: volver a modo mes conserva un ingreso diferido", () => {
    // @aitri-tc TC-ICF-060h
    const s = ok(relocate(diferido(), CAL, MONTH_CALENDAR, HOY));
    expect(s.movements[0]!.period).toBe("2027-06");
    expect(s.actuals.primas?.["2027-06"]).toBe(1_000_000);
  });

  it("TC-ICF-061e: cambiar el corte del 21 al 15 conserva el diferido", () => {
    // @aitri-tc TC-ICF-061e
    const to = buildCalendar(cfgCambio(15, "2026-12-15"), BOUNDS);
    const s = ok(relocate(diferido(), CAL, to, HOY));
    expect(s.movements[0]!.period).toBe("2027-06");
    expect(s.actuals.primas?.["2027-06"]).toBe(1_000_000);
  });

  it("TC-ICF-062e: si el periodo equivalente no es posterior a la fecha, va por su fecha sin bloquear", () => {
    // @aitri-tc TC-ICF-062e
    const m = mov({ date: "2026-11-25T12:00", period: "2026-12" });
    const s = conUno(m, { cycles: { mode: "month", versions: [] } });
    const r = relocate(s, MONTH_CALENDAR, CAL, HOY);
    expect("blocked" in r).toBe(false);
    expect(ok(r).movements[0]!.period).toBe("2026-12");
    expect(CAL.periodForDate("2026-11-25")).toBe("2026-12");
  });

  it("TC-ICF-063f: un diferido no salta el bloqueo de cierre", () => {
    // @aitri-tc TC-ICF-063f
    const s = { ...diferido(), closure: { closedThrough: "2026-11", reopened: null } } as LedgerState;
    const copia = structuredClone(s);
    const r = relocate(s, CAL, MONTH_CALENDAR, HOY);
    expect(r).toMatchObject({ blocked: "closed_period", detail: { period: "2026-11" } });
    expect(s).toEqual(copia);
  });

  it("TC-ICF-064e: un ingreso del ciclo que abre sigue la regla de la ventana", () => {
    // @aitri-tc TC-ICF-064e
    const to = buildCalendar(cfgCambio(20, "2026-10-20"), BOUNDS);
    expect(proposeOpeningCycle(to, "income", "2026-11-19")).toBe("2026-12");
    const s = ok(relocate(conUno(mov({ date: "2026-11-19T12:00", period: "2026-12" })), CAL, to, HOY));
    expect(s.movements[0]!.period).toBe("2026-12");
  });
});

describe("FR-3509 · la ventana del pago adelantado en días hábiles", () => {
  const prop = (d: string) => proposeOpeningCycle(CAL, "income", d);
  const serie = (desde: string, n: number) => Array.from({ length: n }, (_, i) => {
    const d = new Date(`${desde}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + i);
    return d.toISOString().slice(0, 10);
  });

  it("TC-ICF-080h: los 18 festivos de Colombia de 2026", () => {
    // @aitri-tc TC-ICF-080h
    expect([...colombianHolidays(2026)].sort()).toEqual([
      "01-01", "01-12", "03-23", "04-02", "04-03", "05-01", "05-18", "06-08", "06-15", "06-29",
      "07-20", "08-07", "08-17", "10-12", "11-02", "11-16", "12-08", "12-25",
    ].map((d) => `2026-${d}`));
  });

  it("TC-ICF-081h: corte el viernes 21-ago-2026: ventana del 18 al 20", () => {
    // @aitri-tc TC-ICF-081h
    expect(serie("2026-08-17", 4).map(prop)).toEqual([null, "2026-09", "2026-09", "2026-09"]);
  });

  it("TC-ICF-082e: corte el sábado 21-nov-2026: ventana del 18 al 20", () => {
    // @aitri-tc TC-ICF-082e
    expect(serie("2026-11-17", 4).map(prop)).toEqual([null, "2026-12", "2026-12", "2026-12"]);
  });

  it("TC-ICF-083e: corte el domingo 21-mar-2027: ventana del 17 al 20, sábado incluido", () => {
    // @aitri-tc TC-ICF-083e
    expect(serie("2027-03-16", 5).map(prop)).toEqual([null, "2027-04", "2027-04", "2027-04", "2027-04"]);
  });

  it("TC-ICF-084e: corte el lunes festivo 21-ago-2028: ventana del 16 al 20", () => {
    // @aitri-tc TC-ICF-084e
    expect(colombianHolidays(2028).has("2028-08-21")).toBe(true);
    expect(serie("2028-08-15", 6).map(prop)).toEqual([null, "2028-09", "2028-09", "2028-09", "2028-09", "2028-09"]);
  });

  it("TC-ICF-085e: un festivo dentro de los 3 hábiles alarga la ventana (20-jul-2026, lunes festivo)", () => {
    // @aitri-tc TC-ICF-085e
    expect(colombianHolidays(2026).has("2026-07-20")).toBe(true);
    expect(serie("2026-07-14", 7).map(prop)).toEqual([null, "2026-08", "2026-08", "2026-08", "2026-08", "2026-08", "2026-08"]);
  });

  it("TC-ICF-086e: Jueves y Viernes Santo en años distintos", () => {
    // @aitri-tc TC-ICF-086e
    const h27 = colombianHolidays(2027);
    const h28 = colombianHolidays(2028);
    expect([h27.has("2027-03-25"), h27.has("2027-03-26"), h28.has("2028-04-13"), h28.has("2028-04-14")]).toEqual([true, true, true, true]);
    expect(h27.size).toBe(18);
    expect(h27.has("2027-03-24")).toBe(false);
  });

  it("TC-ICF-087f: los festivos no mueven la frontera: periodForDate igual en 1096 días", () => {
    // @aitri-tc TC-ICF-087f
    const dias = serie("2026-01-01", 1096);
    expect(dias.at(-1)).toBe("2028-12-31");
    const esperado = (d: string) => {
      const [y, m, dd] = d.split("-").map(Number) as [number, number, number];
      if (dd < 21) return d.slice(0, 7);
      return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`;
    };
    const malos = dias.filter((d) => CAL.periodForDate(d) !== esperado(d));
    expect(malos).toEqual([]);
  });

  it("TC-ICF-088f: gasto, bolsillo y modo mes nunca reciben propuesta", () => {
    // @aitri-tc TC-ICF-088f
    expect(prop("2026-11-19")).toBe("2026-12");
    expect(proposeOpeningCycle(CAL, "expense", "2026-11-19")).toBeNull();
    expect(proposeOpeningCycle(CAL, "transfer", "2026-11-19")).toBeNull();
    expect(proposeOpeningCycle(MONTH_CALENDAR, "income", "2026-11-19")).toBeNull();
  });

  it("TC-ICF-089e: un año fuera de rango no lanza y solo cuentan los fines de semana", () => {
    // @aitri-tc TC-ICF-089e
    expect(colombianHolidays(2300).size).toBe(0);
    expect(isBusinessDay("2300-01-02")).toBe(true);
    expect(isBusinessDay("2300-01-06")).toBe(false);
    expect(isBusinessDay("no-es-fecha")).toBe(false);
  });
});

describe("Regresiones de dominio (NFR-3501, NFR-3502, NFR-3503, NFR-3507)", () => {
  it("TC-ICF-102e: modo mes sin elección: el periodo de la fecha", () => {
    // @aitri-tc TC-ICF-102e
    const base = { ownerId: "local", nodes: NODES, budgets: {}, actuals: {}, movements: [] } as unknown as LedgerState;
    const keys = periodRange("2026-01", "2026-12");
    const s1 = addMovement(base, { type: "expense", catId: "mercado", amount: 80_000, period: "2026-11", date: "2026-11-28T12:00" }, keys);
    const s2 = addMovement(s1, { type: "income", catId: "primas", amount: 90_000, period: "2026-11", date: "2026-11-28T12:00" }, keys);
    expect(s2.movements.map((m) => m.period)).toEqual(["2026-11", "2026-11"]);
    expect([s2.actuals.mercado?.["2026-11"], s2.actuals.primas?.["2026-11"]]).toEqual([80_000, 90_000]);
    expect(s2.movements.every((m) => isValidMovementPeriod(MONTH_CALENDAR, m))).toBe(true);
  });

  it("TC-ICF-106f: BG-099: editar el monto con el ciclo anterior cerrado sigue permitido", () => {
    // @aitri-tc TC-ICF-106f
    const m = mov({ amount: 5_000_000, date: "2026-11-19T12:00", period: "2026-12" });
    const s = conUno(m, { closure: { closedThrough: "2026-11", reopened: null } } as Partial<LedgerState>);
    const v = movementEditVerdict(s, m, draft(m, { amount: "5100000" }), CAL, ACTIVOS);
    expect(v.canSave).toBe(true);
    expect(v.targetClosed).toBe(false);
    expect(v.targetPeriod).toBe("2026-12");
    expect(v.patch).not.toHaveProperty("period");
    expect(v.patch.amount).toBe(5_100_000);
  });

  it("TC-ICF-108e: una transferencia en el periodo siguiente es inválida aunque caiga en la ventana", () => {
    // @aitri-tc TC-ICF-108e
    expect(proposeOpeningCycle(CAL, "income", "2026-11-19")).toBe("2026-12");
    expect(valido("transfer", "2026-11-19T12:00", "2026-12")).toBe(false);
  });

  it("TC-ICF-120e: BG-079 intacto: un ajuste de apertura de INGRESO fuera de su ciclo se repara", () => {
    // @aitri-tc TC-ICF-120e
    const cfg = cfgCambio(30, "2026-10-30");
    const cal = buildCalendar(cfg, { from: "2026-01", to: "2027-12" });
    const T = "2026-10t";
    expect(cal.rangeOf(T)).toEqual({ start: "2026-10-21", end: "2026-10-29" });
    const ajuste = mov({ id: `${OPENING_ADJUSTMENT_PREFIX}ing`, kind: "adjustment", period: T, date: "2026-10-01T12:00", note: "Ajuste de apertura" });
    const s = conUno(ajuste, { cycles: cfg });
    expect(isValidMovementPeriod(cal, ajuste)).toBe(false);
    const { state, repaired } = repairOpeningAdjustmentDates(s, cal);
    expect(repaired).toEqual([ajuste.id]);
    expect(state.movements[0]!.date).toBe("2026-10-21T12:00");
  });
});
