// @vitest-environment jsdom
/**
 * BG-104 (auditoría 2026-12-03, BUG-42) — un «-» suelto en el monto de un ajuste lo borraba sin confirmar.
 *
 * En un ajuste el signo inicial se quitaba antes de validar: `amountInputError("")` pasaba,
 * `parsePesos("-")` daba 0 y el monto, −0, contaba como «borrar» (FR-2505: cero elimina). En escritorio,
 * un Enter a medio teclear «-500» borraba el ajuste; en el teléfono el botón pasaba a «Borrar movimiento».
 * Un signo sin dígitos es una entrada INCOMPLETA: no se guarda y no borra. Un «0» escrito sí borra.
 */
import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, act, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MONTH_CALENDAR } from "@/domain/cycles";
import { movementEditVerdict } from "@/domain/movementEditVerdict";
import type { LedgerNode, LedgerState, Movement, PeriodKey } from "@/domain/types";
import { PMV, pmvBase } from "../fixtures/pmv-base";

const p2 = (n: number) => String(n).padStart(2, "0");
const hoy = new Date();
const MES = `${hoy.getFullYear()}-${p2(hoy.getMonth() + 1)}` as PeriodKey;
const DIA = `${MES}-${p2(Math.min(hoy.getDate(), 28))}T10:00`;

const NODES: LedgerNode[] = [
  { id: "g", ownerId: "local", type: "expense", level: "group", parentId: null, name: "Esenciales", icon: null, order: 0 },
  { id: "c", ownerId: "local", type: "expense", level: "category", parentId: "g", name: "Comida", icon: null, order: 1 },
];
const AJUSTE: Movement = {
  id: "aj", ownerId: "local", type: "expense", catId: "c", subId: null, target: "c",
  amount: 700, period: MES, createdAt: 2, date: DIA, kind: "adjustment",
};
const GASTO: Movement = {
  id: "m1", ownerId: "local", type: "expense", catId: "c", subId: null, target: "c",
  amount: 30_000, period: MES, createdAt: 1, date: DIA,
};
const estado = (): LedgerState =>
  ({ ownerId: "local", nodes: NODES, budgets: {}, actuals: { c: { [MES]: 30_700 } }, movements: [GASTO, AJUSTE] }) as LedgerState;
const veredicto = (amount: string, m: Movement = AJUSTE) =>
  movementEditVerdict(estado(), m, { amount, note: "", date: m.date!, target: m.target }, MONTH_CALENDAR, [MES]);

describe("BG-104 · el ensayo de la edición no toma un signo suelto por un cero", () => {
  it("BG-104-a: «-» en un ajuste es una entrada incompleta: no se guarda y no borra", () => {
    const v = veredicto("-");
    expect(v.kind).toBe("invalid");
    expect(v.canSave).toBe(false);
    expect(v.erase).toBe(false);
    expect(v.amountError).toBeNull(); // aún no hay nada mal escrito: falta la cifra
  });

  it("BG-104-b: «-500» completo se guarda como −500, y «0» escrito sigue borrando (FR-2505)", () => {
    expect(veredicto("-500")).toMatchObject({ kind: "edit", canSave: true, amount: -500, erase: false });
    expect(veredicto("0")).toMatchObject({ kind: "delete", canSave: true, erase: true });
    expect(veredicto("-0")).toMatchObject({ kind: "delete", erase: true });
  });

  it("BG-104-c: el vacío y el signo solo en un movimiento manual tampoco borran", () => {
    expect(veredicto("")).toMatchObject({ kind: "invalid", canSave: false, erase: false });
    expect(veredicto(" - ")).toMatchObject({ kind: "invalid", canSave: false, erase: false });
    expect(veredicto("-", GASTO)).toMatchObject({ kind: "invalid", canSave: false, erase: false });
  });
});

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 204 })));
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  Element.prototype.scrollIntoView = vi.fn();
  const proto = Element.prototype as unknown as Record<string, unknown>;
  proto.hasPointerCapture = () => false;
  proto.releasePointerCapture = () => {};
  proto.setPointerCapture = () => {};
  window.scrollTo = vi.fn() as unknown as typeof window.scrollTo;
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.resetModules(); });

describe("BG-104 · el editor de escritorio", () => {
  async function montar() {
    vi.resetModules();
    const { useLedgerStore } = await import("@/state/store");
    useLedgerStore.setState({ data: estado(), hydrated: true });
    const { MovementEditor } = await import("@/components/MovementEditor");
    const onDone = vi.fn();
    render(React.createElement(MovementEditor, { movement: AJUSTE, month: MES, onDone }));
    return { useLedgerStore, onDone };
  }

  it("BG-104-d: Enter con solo «-» tecleado no borra el ajuste ni cierra el editor", async () => {
    const { useLedgerStore, onDone } = await montar();
    const user = userEvent.setup();
    const monto = screen.getByLabelText("Monto") as HTMLInputElement;
    await user.clear(monto);
    await user.keyboard("-");
    expect(monto.value).toBe("-");
    expect(screen.queryByText("Eliminar")).toBeNull();
    await act(async () => { fireEvent.keyDown(monto, { key: "Enter" }); });
    expect(onDone).not.toHaveBeenCalled();
    expect(useLedgerStore.getState().data.movements.some((m) => m.id === "aj")).toBe(true);
  });

  it("BG-104-e: terminar de teclear «-500» y pulsar Enter guarda el ajuste en −500", async () => {
    const { useLedgerStore, onDone } = await montar();
    const user = userEvent.setup();
    const monto = screen.getByLabelText("Monto") as HTMLInputElement;
    await user.clear(monto);
    await user.keyboard("-500");
    await act(async () => { fireEvent.keyDown(monto, { key: "Enter" }); });
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(useLedgerStore.getState().data.movements.find((m) => m.id === "aj")?.amount).toBe(-500);
  });
});

describe("BG-104 · la pantalla de edición del teléfono", () => {
  /** M es el mes anterior al en curso y PREV el anterior a ése, como en las pruebas TC-PMV. */
  const mesAtras = (n: number): PeriodKey => {
    const d = new Date(hoy.getFullYear(), hoy.getMonth() - n, 1);
    return `${d.getFullYear()}-${p2(d.getMonth() + 1)}` as PeriodKey;
  };
  const M = mesAtras(1);
  const PREV = mesAtras(2);

  async function montar() {
    window.history.replaceState(null, "", "/?v=p");
    const data = { ownerId: "local", ...pmvBase(M, PREV), closure: { closedThrough: PREV, reopened: null } } as LedgerState;
    data.movements.push({ id: "mv-aj", ownerId: "local", type: "expense", catId: PMV.servicios, subId: null, target: PMV.servicios, amount: 40, period: M, createdAt: 51, date: `${M}-09T12:00`, kind: "adjustment" });
    vi.resetModules();
    const { useLedgerStore } = await import("@/state/store");
    useLedgerStore.setState({ data, hydrated: true, period: { mode: "month", month: M } });
    const { MobileBudget } = await import("@/components/mobile/MobileBudget");
    const { useScreen } = await import("@/components/mobile/screenStack");
    function Vista() {
      const s = useScreen();
      return React.createElement(MobileBudget, { active: true, detail: s.view === "presupuesto" ? s.detail : null });
    }
    render(React.createElement(Vista));
    const tocar = async (el: Element) => { await act(async () => { fireEvent.click(el); }); };
    const fila = (nombre: string) => screen.getAllByTestId("mb-row").find((r) => within(r).getByTestId("mb-row-name").textContent === nombre)!;
    await tocar(fila("Vivienda"));
    await tocar(fila("Servicios"));
    await screen.findByTestId("mb-leaf");
    const row = screen.getAllByTestId("mb-mov-row").find((r) => r.getAttribute("data-movement-id") === "mv-aj")!;
    await tocar(within(row).getByTestId("mb-mov-edit"));
    await screen.findByTestId("mb-edit-form");
    return { useLedgerStore };
  }

  it("BG-104-f: con solo «-» el botón no se vuelve «Borrar movimiento» y tocarlo no borra", async () => {
    const { useLedgerStore } = await montar();
    const user = userEvent.setup();
    const monto = screen.getByTestId("mb-edit-amount") as HTMLInputElement;
    await user.clear(monto);
    await user.keyboard("-");
    const boton = screen.getByTestId("mb-edit-save") as HTMLButtonElement;
    expect(boton.textContent).toBe("Guardar cambios");
    expect(boton.disabled).toBe(true);
    fireEvent.click(boton);
    expect(useLedgerStore.getState().data.movements.some((m) => m.id === "mv-aj")).toBe(true);

    // Un «0» escrito sí es el borrado de siempre (FR-2505).
    await user.clear(monto);
    await user.keyboard("0");
    expect(boton.textContent).toBe("Borrar movimiento");
  });
});
