// BG-099 y BG-110 — editar un ingreso de la ventana del pago adelantado (feature ciclos, FR-2406).
//
// BG-099: un ingreso YA contado en el ciclo que abre tiene su fecha en el ciclo anterior. El ensayo de la
// edición rederivaba el periodo de la fecha, así que lo daba por «mudanza» aunque nadie tocara la fecha;
// con el ciclo anterior cerrado ni el monto se podía corregir.
// BG-110: FR-2406 pide que editar un ingreso de la ventana vuelva a ofrecer la propuesta. `editMovement`
// solo la aplicaba si cambiaba la fecha, y los editores no la mostraban.
//
// Cifras inventadas. Ciclo con día de pago 21: «2026-12» va del 21-nov al 20-dic.
import { describe, it, expect } from "vitest";
import { buildCalendar, countsInOpeningCycle, MONTH_CALENDAR } from "@/domain/cycles";
import { editMovement } from "@/domain/adjust";
import { movementEditVerdict, type MovementDraft } from "@/domain/movementEditVerdict";
import type { CycleConfig, LedgerNode, LedgerState, Movement, PeriodKey } from "@/domain/types";

const CFG: CycleConfig = {
  mode: "cycle",
  versions: [{
    seq: 1, mode: "cycle", anchorDay: 21, eomPolicy: "last_day", effectiveFrom: "2026-09-10", firstPay: null,
    restoreStartMonth: "2026-08", createdAt: "2026-09-10T00:00:00.000Z",
  }],
};
const CAL = buildCalendar(CFG, { from: "2026-06", to: "2027-12" });
const PERIODS: PeriodKey[] = ["2026-10", "2026-11", "2026-12", "2027-01"];

const NODES: LedgerNode[] = [
  { id: "g", ownerId: "local", type: "income", level: "group", parentId: null, name: "Trabajo", icon: null, order: 0 },
  { id: "sal", ownerId: "local", type: "income", level: "category", parentId: "g", name: "Salario", icon: null, order: 1 },
];
/** Un salario fechado el viernes 19-nov (dos días antes del 21), guardado en `period`. */
const salario = (period: PeriodKey): Movement => ({
  id: "m1", ownerId: "local", type: "income", catId: "sal", subId: null, target: "sal",
  amount: 1_000_000, period, createdAt: 1, date: "2026-11-19T12:00",
});
const estado = (period: PeriodKey, closedThrough: PeriodKey | null): LedgerState => ({
  ownerId: "local", nodes: NODES, budgets: {}, actuals: { sal: { [period]: 1_000_000 } },
  movements: [salario(period)], cycles: CFG, closure: { closedThrough, reopened: null },
} as LedgerState);
const draft = (m: Movement, over: Partial<MovementDraft> = {}): MovementDraft => ({
  amount: String(m.amount), note: m.note ?? "", date: m.date!, target: m.target, ...over,
});

describe("BG-099 · un ingreso contado en el ciclo que abre se edita aunque el anterior esté cerrado", () => {
  it("corregir el monto sin tocar la fecha se puede guardar y el ingreso se queda en su ciclo", () => {
    const s = estado("2026-12", "2026-11");
    const v = movementEditVerdict(s, s.movements[0]!, draft(s.movements[0]!, { amount: "1200000" }), CAL, PERIODS);
    expect(v.kind).toBe("edit");
    expect(v.canSave).toBe(true);
    expect(v.targetClosed).toBe(false);
    expect(v.movesTo).toBeNull();
    expect(v.targetPeriod).toBe("2026-12");
    expect(v.openingProposal).toBe("2026-12");
    expect(v.countsInOpening).toBe(true);
    const r = editMovement(s, "m1", v.patch, CAL, PERIODS);
    expect("state" in r && r.state.movements[0]!.period).toBe("2026-12");
    expect("state" in r && r.state.actuals.sal?.["2026-12"]).toBe(1_200_000);
  });

  it("pedir «mantener en noviembre» con noviembre cerrado se rechaza por el cierre, no en silencio", () => {
    const s = estado("2026-12", "2026-11");
    const v = movementEditVerdict(s, s.movements[0]!, draft(s.movements[0]!, { countInOpening: false }), CAL, PERIODS);
    expect(v.kind).toBe("invalid");
    expect(v.targetClosed).toBe(true);
    expect(v.targetPeriod).toBe("2026-11");
    expect(v.canSave).toBe(false);
  });

  it("abrir y guardar sin tocar nada no lo devuelve al ciclo de su fecha (ciclo anterior abierto)", () => {
    const s = estado("2026-12", null);
    const v = movementEditVerdict(s, s.movements[0]!, draft(s.movements[0]!), CAL, PERIODS);
    expect(v.movesTo).toBeNull();
    const r = editMovement(s, "m1", v.patch, CAL, PERIODS);
    expect("state" in r && r.state.movements[0]!.period).toBe("2026-12");
  });
});

describe("BG-110 · editar vuelve a ofrecer contar el ingreso en el ciclo que abre (FR-2406)", () => {
  it("un ingreso guardado por su fecha recibe la propuesta, con «mantener» por defecto", () => {
    const s = estado("2026-11", null);
    const v = movementEditVerdict(s, s.movements[0]!, draft(s.movements[0]!), CAL, PERIODS);
    expect(v.openingProposal).toBe("2026-12");
    expect(v.datePeriod).toBe("2026-11");
    expect(v.countsInOpening).toBe(false);
    expect(v.movesTo).toBeNull();
  });

  it("aceptar la propuesta sin cambiar la fecha lo pasa al ciclo que abre, con sus celdas", () => {
    const s = estado("2026-11", null);
    const v = movementEditVerdict(s, s.movements[0]!, draft(s.movements[0]!, { countInOpening: true }), CAL, PERIODS);
    expect(v.canSave).toBe(true);
    expect(v.movesTo).toBe("2026-12");
    const r = editMovement(s, "m1", v.patch, CAL, PERIODS);
    if (!("state" in r)) throw new Error(`rechazado: ${JSON.stringify(r)}`);
    expect(r.state.movements[0]!.period).toBe("2026-12");
    expect(r.state.movements[0]!.date).toBe("2026-11-19T12:00"); // la fecha del banco se conserva
    expect(r.state.actuals.sal?.["2026-11"] ?? 0).toBe(0);
    expect(r.state.actuals.sal?.["2026-12"]).toBe(1_000_000);
  });

  it("editMovement: la elección explícita manda aunque la fecha no cambie, en los dos sentidos", () => {
    const porFecha = estado("2026-11", null);
    const ida = editMovement(porFecha, "m1", { countInOpeningCycle: true }, CAL, PERIODS);
    expect("state" in ida && ida.state.movements[0]!.period).toBe("2026-12");
    const enApertura = estado("2026-12", null);
    const vuelta = editMovement(enApertura, "m1", { countInOpeningCycle: false }, CAL, PERIODS);
    expect("state" in vuelta && vuelta.state.movements[0]!.period).toBe("2026-11");
    // Sin la clave y con la misma fecha, nada se mueve (lo de siempre).
    const quieto = editMovement(enApertura, "m1", { amount: 900_000 }, CAL, PERIODS);
    expect("state" in quieto && quieto.state.movements[0]!.period).toBe("2026-12");
  });

  it("fuera de la ventana, un gasto, o en modo mes: no hay propuesta y la fecha manda", () => {
    const s = estado("2026-11", null);
    const lejos = movementEditVerdict(s, s.movements[0]!, draft(s.movements[0]!, { date: "2026-11-10T12:00", countInOpening: true }), CAL, PERIODS);
    expect(lejos.openingProposal).toBeNull();
    expect(lejos.countsInOpening).toBe(false);
    expect(lejos.targetPeriod).toBe("2026-11");
    const gasto: Movement = { ...s.movements[0]!, type: "expense" };
    expect(countsInOpeningCycle(CAL, { ...gasto, period: "2026-12" })).toBe(false);
    expect(countsInOpeningCycle(MONTH_CALENDAR, salario("2026-12"))).toBe(false);
    expect(countsInOpeningCycle(CAL, salario("2026-12"))).toBe(true);
    expect(countsInOpeningCycle(CAL, salario("2026-11"))).toBe(false);
    expect(countsInOpeningCycle(CAL, { ...salario("2026-12"), date: undefined })).toBe(false);
  });
});
