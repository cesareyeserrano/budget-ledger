// @vitest-environment jsdom
/**
 * BG-106 — «Salir» que falla deja al usuario en la app con el motivo, y salir no tira en silencio lo
 * que no se ha guardado.
 *
 * El botón hacía `signOut().finally(clearForLogout)`: si el cierre de sesión fallaba (la red, o un 5xx
 * que llega como `{ error }`), el store se olvidaba igual con la sesión viva y el shell se quedaba en
 * el spinner hasta recargar; el rechazo, además, quedaba sin manejar. Y `forget()` soltaba la cola de
 * guardado sin esperarla: una edición en vuelo o fallida al salir se perdía sin aviso.
 *
 * Decisión: antes de cerrar la sesión se esperan los guardados en cola (con tope) y lo que no llegó se
 * reintenta una vez. Si aun así queda algo sin guardar, el primer «Salir» no sale: avisa, y un segundo
 * «Salir» en los diez segundos siguientes sale igual —quien está en una máquina ajena sin red tiene que
 * poder irse—.
 */
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ARRIENDO, M, delay, limpiar, presupuesto, servidorFalso, storeHidratado } from "../helpers/cnp-servidor";

afterEach(() => { cleanup(); vi.doUnmock("@/lib/authClient"); limpiar(); });

const NO_SALIO = "No se pudo cerrar la sesión. Revisa la conexión y vuelve a intentarlo.";
const SIN_GUARDAR = "Tu último cambio todavía no se guardó y se perdería al salir. Pulsa Salir otra vez para salir igual.";

async function montar(signOut: () => Promise<unknown>) {
  vi.doMock("@/lib/authClient", () => ({ signOut }));
  const { LogoutButton } = await import("@/components/auth/LogoutButton");
  render(React.createElement(LogoutButton));
  return () => act(async () => { fireEvent.click(screen.getByTestId("logout")); await delay(30); });
}

describe("BG-106 · salir de la app", () => {
  it("BG-106-a: si cerrar la sesión falla por red, la app sigue cargada y dice por qué", async () => {
    servidorFalso();
    const store = await storeHidratado();
    const signOut = vi.fn(async () => { throw new TypeError("Failed to fetch"); });
    const salir = await montar(signOut);

    await salir();

    expect(signOut).toHaveBeenCalledTimes(1);
    expect(store.getState().hydrated).toBe(true); // nada de spinner sin fin
    expect(store.getState().toast).toBe(NO_SALIO);
  });

  it("BG-106-b: un cierre de sesión que responde con error tampoco olvida la app", async () => {
    servidorFalso();
    const store = await storeHidratado();
    const signOut = vi.fn(async (): Promise<unknown> => ({ data: null, error: { status: 500, message: "internal" } }));
    const salir = await montar(signOut);

    await salir();

    expect(store.getState().hydrated).toBe(true);
    expect(store.getState().toast).toBe(NO_SALIO);
    // Se puede volver a intentar: el botón no quedó bloqueado.
    signOut.mockImplementation(async () => ({ data: { success: true }, error: null }));
    await salir();
    expect(signOut).toHaveBeenCalledTimes(2);
    expect(store.getState().hydrated).toBe(false);
  });

  it("BG-106-c: con un guardado en vuelo, la sesión se cierra cuando el guardado llega", async () => {
    const api = servidorFalso();
    const store = await storeHidratado();
    const abrir = api.retenerPut();
    store.getState().setLeafAmount(ARRIENDO, M, "budget", 333_000);
    const orden: string[] = [];
    const signOut = vi.fn(async () => { orden.push(`signOut con ${presupuesto(api.stored, ARRIENDO) ?? "nada"}`); return { data: { success: true }, error: null }; });
    const salir = await montar(signOut);

    const clic = salir();
    await delay(10);
    expect(signOut).not.toHaveBeenCalled(); // espera al guardado
    abrir();
    await clic;
    await act(async () => { await delay(20); });

    expect(orden).toEqual(["signOut con 333000"]);
    expect(store.getState().hydrated).toBe(false);
  });

  it("BG-106-d: un guardado fallido se reintenta antes de salir y, si llega, se sale", async () => {
    const api = servidorFalso();
    const store = await storeHidratado();
    api.proximoPut = { status: 500 };
    store.getState().setLeafAmount(ARRIENDO, M, "budget", 333_000);
    await delay(20);
    expect(store.getState().storageError).toBe("network");
    const signOut = vi.fn(async () => ({ data: { success: true }, error: null }));
    const salir = await montar(signOut);

    await salir();

    expect(presupuesto(api.stored, ARRIENDO)).toBe(333_000);
    expect(signOut).toHaveBeenCalledTimes(1);
    expect(store.getState().hydrated).toBe(false);
  });

  it("BG-106-e: si el reintento también falla, el primer «Salir» avisa y no sale; el segundo sale igual", async () => {
    const api = servidorFalso();
    const store = await storeHidratado();
    api.proximoPut = { status: 500 };
    store.getState().setLeafAmount(ARRIENDO, M, "budget", 333_000);
    await delay(20);
    api.putsSinRed = 5;
    const signOut = vi.fn(async () => ({ data: { success: true }, error: null }));
    const salir = await montar(signOut);

    await salir();
    expect(signOut).not.toHaveBeenCalled();
    expect(store.getState().hydrated).toBe(true);
    expect(presupuesto(store.getState().data, ARRIENDO)).toBe(333_000);
    expect(store.getState().toast).toBe(SIN_GUARDAR);

    await salir();
    expect(signOut).toHaveBeenCalledTimes(1);
    expect(store.getState().hydrated).toBe(false);
  });

  it("BG-106-f: un guardado colgado no retiene la salida más que el tope, y lo dice como pendiente", async () => {
    const api = servidorFalso();
    const store = await storeHidratado();
    const abrir = api.retenerPut(); // el servidor no responde
    store.getState().setLeafAmount(ARRIENDO, M, "budget", 333_000);
    await delay(5);

    const inicio = performance.now();
    const listo = await store.getState().prepararSalida(50);

    expect(listo).toBe(false);
    expect(performance.now() - inicio).toBeLessThan(1_000);
    abrir();
    await delay(20);
  });
});
