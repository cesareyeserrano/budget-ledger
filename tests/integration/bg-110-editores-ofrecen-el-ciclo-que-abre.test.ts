// @vitest-environment jsdom
/**
 * BG-110 / BG-099 — los dos editores de movimientos hacen la pregunta del pago adelantado (FR-2406).
 *
 * Un ingreso fechado en los tres días antes del día de pago se puede contar en el ciclo que abre. El
 * registro lo preguntaba; los editores no, así que un salario anotado por su fecha (por ejemplo por
 * T-Agent) no se podía mover desde la app. Y uno ya contado en el ciclo que abre no dejaba corregir su
 * monto una vez cerrado el ciclo anterior (BG-099). Cifras inventadas; día de pago 21.
 */
import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, act } from "@testing-library/react";
import type { CycleConfig, LedgerNode, LedgerState, Movement, PeriodKey } from "@/domain/types";

const CFG: CycleConfig = {
  mode: "cycle",
  versions: [{
    seq: 1, mode: "cycle", anchorDay: 21, eomPolicy: "last_day", effectiveFrom: "2026-09-10", firstPay: null,
    restoreStartMonth: "2026-08", createdAt: "2026-09-10T00:00:00.000Z",
  }],
};
const NODES: LedgerNode[] = [
  { id: "g", ownerId: "local", type: "income", level: "group", parentId: null, name: "Trabajo", icon: null, order: 0 },
  { id: "sal", ownerId: "local", type: "income", level: "category", parentId: "g", name: "Salario", icon: null, order: 1 },
];
const salario = (period: PeriodKey): Movement => ({
  id: "m1", ownerId: "local", type: "income", catId: "sal", subId: null, target: "sal",
  amount: 1_000_000, period, createdAt: 1, date: "2026-11-19T12:00",
});

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 204 })));
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.resetModules(); });

async function store(period: PeriodKey, closedThrough: PeriodKey | null) {
  vi.resetModules();
  const { useLedgerStore } = await import("@/state/store");
  const data = {
    ownerId: "local", nodes: NODES, budgets: {}, actuals: { sal: { [period]: 1_000_000 } },
    movements: [salario(period)], cycles: CFG, closure: { closedThrough, reopened: null },
  } as LedgerState;
  useLedgerStore.setState({ data, hydrated: true });
  return useLedgerStore;
}
async function escritorio(period: PeriodKey, closedThrough: PeriodKey | null) {
  const useLedgerStore = await store(period, closedThrough);
  const { MovementEditor } = await import("@/components/MovementEditor");
  const onDone = vi.fn();
  render(React.createElement(MovementEditor, { movement: salario(period), month: period, onDone }));
  return { useLedgerStore, onDone };
}
const guardar = async () => {
  await act(async () => { fireEvent.keyDown(screen.getByLabelText("Monto"), { key: "Enter" }); });
};

describe("BG-110 · el editor de escritorio ofrece contar el ingreso en el ciclo que abre", () => {
  it("un salario guardado por su fecha muestra la pregunta con «mantener» marcado; aceptarla lo mueve", async () => {
    const { useLedgerStore, onDone } = await escritorio("2026-11", null);
    expect(screen.getByTestId("edit-opening-proposal")).toBeTruthy();
    expect(screen.getByTestId("edit-proposal-keep").getAttribute("aria-checked")).toBe("true");
    expect(screen.getByTestId("edit-proposal-accept").getAttribute("aria-checked")).toBe("false");

    await act(async () => { fireEvent.click(screen.getByTestId("edit-proposal-accept")); });
    expect(screen.getByTestId("edit-period-notice").textContent).toContain("Diciembre");
    await guardar();

    expect(onDone).toHaveBeenCalledTimes(1);
    const mv = useLedgerStore.getState().data.movements[0]!;
    expect(mv.period).toBe("2026-12");
    expect(mv.date).toBe("2026-11-19T12:00");
    expect(useLedgerStore.getState().data.actuals.sal?.["2026-12"]).toBe(1_000_000);
  });

  it("BG-099: uno ya contado en el ciclo que abre arranca en «contar» y se corrige con noviembre cerrado", async () => {
    const { useLedgerStore, onDone } = await escritorio("2026-12", "2026-11");
    expect(screen.getByTestId("edit-proposal-accept").getAttribute("aria-checked")).toBe("true");
    expect(screen.queryByTestId("edit-closed-warning")).toBeNull();

    const monto = screen.getByLabelText("Monto");
    await act(async () => { fireEvent.change(monto, { target: { value: "1200000" } }); });
    await guardar();

    expect(onDone).toHaveBeenCalledTimes(1);
    const mv = useLedgerStore.getState().data.movements[0]!;
    expect(mv.period).toBe("2026-12");
    expect(mv.amount).toBe(1_200_000);
  });
});

describe("BG-110 · la pantalla de edición del teléfono hace la misma pregunta", () => {
  it("aceptar la propuesta habilita guardar sin otro cambio y mueve el ingreso", async () => {
    const useLedgerStore = await store("2026-11", null);
    const { MovementEditScreen } = await import("@/components/mobile/MovementEditScreen");
    render(React.createElement(MovementEditScreen, { movement: salario("2026-11"), leaf: NODES[1]! }));

    const save = screen.getByTestId("mb-edit-save") as HTMLButtonElement;
    expect(save.disabled).toBe(true); // sin cambios todavía
    await act(async () => { fireEvent.click(screen.getByTestId("mb-edit-proposal-accept")); });
    expect(save.disabled).toBe(false);
    await act(async () => { fireEvent.click(save); });

    expect(useLedgerStore.getState().data.movements[0]!.period).toBe("2026-12");
  });
});
