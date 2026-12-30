// @vitest-environment jsdom
/**
 * BG-101 (auditoría 2026-12-03, BUG-39) — BG-076 a medias: «1500,50» tecleado TECLA A TECLA guardaba 150.050.
 *
 * `AmountDisplay` rechazaba solo la pulsación que traía la coma y el campo volvía a «$1.500». La tecla
 * siguiente llegaba como «$1.5005», sin coma: el aviso se iba y los dígitos se fundían. Las pruebas de
 * BG-076 escribían el valor entero de una vez (un pegado), nunca tecla a tecla.
 *
 * Lo correcto: mientras lo escrito lleve la coma, el campo conserva el texto crudo con el aviso, el
 * monto se queda en la última cifra válida y no se puede guardar. Al borrar la coma vuelve a ser un monto.
 */
import React, { useState } from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, cleanup, screen, fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { LedgerState } from "@/domain/types";
import { MONTO_ENTERO_MSG, parsePesos } from "@/lib/money";
import { AmountDisplay } from "@/components/register/AmountDisplay";

/** El campo con el estado que le da su formulario: el registro (sin signo) o la edición de un ajuste. */
function Campo({ strict = false, signed = false, onInvalid }: { strict?: boolean; signed?: boolean; onInvalid?: (v: boolean) => void }) {
  const [raw, setRaw] = useState("");
  const amount = (raw.startsWith("-") ? -1 : 1) * parsePesos(raw);
  return React.createElement("div", null,
    React.createElement(AmountDisplay, {
      amount, type: "expense", onDigits: setRaw, strict, signed, negative: signed && raw.startsWith("-"), onInvalidChange: onInvalid,
    }),
    React.createElement("output", { "data-testid": "raw" }, raw),
  );
}

const campo = () => screen.getByTestId("amount-input") as HTMLInputElement;
const raw = () => screen.getByTestId("raw").textContent;
const aviso = () => screen.queryByTestId("amount-error")?.textContent ?? null;

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.resetModules(); });

describe("BG-101 · una coma tecleada tecla a tecla no se funde en los dígitos", () => {
  it("BG-101-a: «1500,50» en el registro deja el monto en 1.500, con el aviso y el texto a la vista", async () => {
    const user = userEvent.setup();
    const onInvalid = vi.fn();
    render(React.createElement(Campo, { onInvalid }));
    await user.click(campo());
    await user.keyboard("1500,50");
    expect(raw()).toBe("1500");
    expect(aviso()).toBe(MONTO_ENTERO_MSG);
    expect(campo().value).toBe("$1.500,50");
    expect(onInvalid).toHaveBeenLastCalledWith(true);
  });

  it("BG-101-b: lo mismo al editar un ajuste (modo estricto y con signo)", async () => {
    const user = userEvent.setup();
    const onInvalid = vi.fn();
    render(React.createElement(Campo, { strict: true, signed: true, onInvalid }));
    await user.click(campo());
    await user.keyboard("-1500,50");
    expect(raw()).toBe("-1500");
    expect(aviso()).toBe(MONTO_ENTERO_MSG);
    expect(onInvalid).toHaveBeenLastCalledWith(true);
  });

  it("BG-101-c: borrar la coma y lo que sigue devuelve un monto válido y retira el aviso", async () => {
    const user = userEvent.setup();
    const onInvalid = vi.fn();
    render(React.createElement(Campo, { onInvalid }));
    await user.click(campo());
    await user.keyboard("1500,50{Backspace}{Backspace}");
    expect(aviso()).toBe(MONTO_ENTERO_MSG); // aún queda la coma
    expect(raw()).toBe("1500");
    await user.keyboard("{Backspace}7");
    expect(aviso()).toBeNull();
    expect(raw()).toBe("15007");
    expect(campo().value).toBe("$15.007");
    expect(onInvalid).toHaveBeenLastCalledWith(false);
  });

  it("BG-101-d: los miles con punto y los dígitos tecleados uno a uno siguen siendo un monto", async () => {
    const user = userEvent.setup();
    render(React.createElement(Campo));
    await user.click(campo());
    await user.keyboard("1500000");
    expect(raw()).toBe("1500000");
    expect(campo().value).toBe("$1.500.000");
    expect(aviso()).toBeNull();
  });

  it("BG-101-e: salir del campo no esconde la coma ni deja guardar la cifra anterior", async () => {
    const user = userEvent.setup();
    const onInvalid = vi.fn();
    render(React.createElement(Campo, { strict: true, onInvalid }));
    await user.click(campo());
    await user.keyboard("1500,5");
    await user.tab();
    expect(aviso()).toBe(MONTO_ENTERO_MSG);
    expect(campo().value).toBe("$1.500,5");
    expect(onInvalid).toHaveBeenLastCalledWith(true);
  });
});

// ── Por el registro completo: lo que se guarda ────────────────────────────────────────────────────

const api = { revision: 0, stored: null as LedgerState | null };
beforeEach(() => {
  api.revision = 0; api.stored = null;
  vi.stubGlobal("fetch", vi.fn(async (url: unknown, req?: RequestInit) => {
    const u = String(url);
    const method = req?.method ?? "GET";
    if (u.includes("/preferences/horizon")) return new Response("{}", { status: 404 });
    if (method === "PUT") {
      const b = JSON.parse(String(req!.body)) as { baseRevision: number; state: LedgerState };
      api.revision += 1;
      api.stored = b.state;
      return new Response(JSON.stringify({ revision: api.revision }), { status: 200 });
    }
    if (api.stored === null) return new Response(null, { status: 204 });
    return new Response(JSON.stringify({ revision: api.revision, state: api.stored }), { status: 200 });
  }));
  vi.stubGlobal("matchMedia", (q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, dispatchEvent: () => false }));
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
});

describe("BG-101 · en Registrar no se guarda 150.050", () => {
  it("BG-101-f: con «1500,50» tecleado, Guardar queda deshabilitado y no se registra nada", async () => {
    vi.resetModules();
    const store = (await import("@/state/store")).useLedgerStore;
    await store.getState().hydrate();
    const { Register } = await import("@/components/register/Register");
    render(React.createElement(Register));
    const user = userEvent.setup();
    await user.click(screen.getByTestId("amount-input"));
    await user.keyboard("1500,50");
    fireEvent.click(screen.getByTestId("category-c-vivienda"));
    const guardar = screen.getByTestId("save-button") as HTMLButtonElement;
    expect(guardar.disabled).toBe(true);
    fireEvent.click(guardar);
    expect(store.getState().data.movements).toHaveLength(0);
  });
});
