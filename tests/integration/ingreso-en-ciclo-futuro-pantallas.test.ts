// @vitest-environment jsdom
/**
 * Feature ingreso-en-ciclo-futuro · EP-03 — regresiones de pantalla (NFR-3502).
 *
 * Módulo:       tests/integration/ingreso-en-ciclo-futuro-pantallas.test.ts
 * Propósito:    Que el selector «Cuenta en» no rompa lo que ya hacían el editor y el registro con el
 *               pago adelantado (FR-2406, BG-110): abrir y guardar sin tocar nada no mueve el ingreso, y
 *               el registro sigue proponiendo el ciclo que abre dentro de la ventana hábil.
 * Dependencias: el store real, los componentes reales, jsdom.
 *
 * Cifras inventadas; día de pago 21 («2026-12» = 21-nov → 20-dic).
 */
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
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
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); vi.resetModules(); });

async function store(movements: Movement[], actuals: LedgerState["actuals"]) {
  vi.resetModules();
  const { useLedgerStore } = await import("@/state/store");
  const data = { ownerId: "local", nodes: NODES, budgets: {}, actuals, movements, cycles: CFG, closure: { closedThrough: null, reopened: null } } as LedgerState;
  useLedgerStore.setState({ data, hydrated: true });
  return useLedgerStore;
}

describe("NFR-3502 · lo que ya hacía el pago adelantado sigue igual", () => {
  it("TC-ICF-104h: editor: un ingreso del ciclo que abre no se mueve al abrir y guardar", async () => {
    // @aitri-tc TC-ICF-104h
    const useLedgerStore = await store([salario("2026-12")], { sal: { "2026-12": 1_000_000 } });
    const editar = vi.spyOn(useLedgerStore.getState(), "editMovement");
    const { MovementEditor } = await import("@/components/MovementEditor");
    const onDone = vi.fn();
    render(React.createElement(MovementEditor, { movement: salario("2026-12"), month: "2026-12", onDone }));
    expect(screen.getByTestId("edit-counts-in").textContent).toContain("Diciembre 2026");
    expect(screen.getByTestId("edit-proposal-accept").getAttribute("aria-checked")).toBe("true");
    await act(async () => { fireEvent.keyDown(screen.getByLabelText("Monto"), { key: "Enter" }); });
    const st = useLedgerStore.getState().data;
    expect(st.movements[0]!.period).toBe("2026-12");
    expect(st.actuals.sal?.["2026-12"]).toBe(1_000_000);
    expect(st.actuals.sal?.["2026-11"] ?? 0).toBe(0);
    for (const call of editar.mock.calls) expect(call[1]).not.toHaveProperty("period");
  });

  it("TC-ICF-105e: registro: la propuesta aparece dentro de la ventana hábil y no fuera", async () => {
    // @aitri-tc TC-ICF-105e
    await store([], {});
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-19T12:00:00"));
    const { Register } = await import("@/components/register/Register");
    render(React.createElement(Register));
    await act(async () => { fireEvent.click(screen.getByTestId("type-income")); });
    expect(screen.getByTestId("opening-proposal").textContent).toContain("Diciembre");
    expect(screen.getByTestId("proposal-accept").textContent).toContain("Contar en Diciembre");
    expect(screen.getByTestId("register-counts-in").textContent).toContain("Noviembre 2026");
    cleanup();
    vi.setSystemTime(new Date("2026-11-17T12:00:00"));
    render(React.createElement(Register));
    await act(async () => { fireEvent.click(screen.getByTestId("type-income")); });
    expect(screen.queryByTestId("opening-proposal")).toBeNull();
    expect(screen.getByTestId("register-counts-in")).toBeTruthy();
  });
});
