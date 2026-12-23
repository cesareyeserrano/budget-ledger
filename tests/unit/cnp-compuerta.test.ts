/**
 * Feature cambio-no-se-pierde — la compuerta de escrituras, sola (FR-3606).
 * TCs: TC-CNP-062f · TC-CNP-064e.
 *
 * Los topes se prueban con temporizadores falsos: ninguna afirmación mide tiempo de reloj real.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { crearWriteGate, ESPERA_MAX_MS } from "@/server/writeGate";

/** true si la promesa ya resolvió, sin esperar por ella. */
async function resuelta(p: Promise<void>): Promise<boolean> {
  let hecho = false;
  void p.then(() => { hecho = true; });
  // Varias vueltas de microtareas: la espera encadena race → bucle → retorno antes de resolver.
  for (let i = 0; i < 20; i++) await Promise.resolve();
  return hecho;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-08-25T12:00:00Z"));
});
afterEach(() => {
  vi.useRealTimers();
});

describe("cambio-no-se-pierde · compuerta de escrituras", () => {
  /** @aitri-trace FR-ID: FR-3606, US-ID: US-3606, AC-ID: AC-3606c, TC-ID: TC-CNP-062f */
  it("TC-CNP-062f: la espera tiene tope de 5 s", async () => {
    // @aitri-tc TC-CNP-062f
    const gate = crearWriteGate();
    // Dos escrituras que nunca terminan: una al principio y otra que llega a los 3 s, para que a los
    // 5 s todavía quede una que cuenta y lo que corte la espera sea el TOPE, no la caducidad.
    gate.entrar("cookie-a").vincular("u1");
    const espera = gate.esperar("cookie-a", "u1", ESPERA_MAX_MS);
    expect(ESPERA_MAX_MS).toBe(5000);
    await vi.advanceTimersByTimeAsync(3000);
    gate.entrar("cookie-a").vincular("u1");
    await vi.advanceTimersByTimeAsync(1999);
    expect(await resuelta(espera)).toBe(false); // 4.999 ms: sigue pendiente
    await vi.advanceTimersByTimeAsync(1);
    expect(await resuelta(espera)).toBe(true); // 5.000 ms: responde lo que haya
  });

  /** @aitri-trace FR-ID: FR-3606, US-ID: US-3606, AC-ID: AC-3606c, TC-ID: TC-CNP-064e */
  it("TC-CNP-064e: una subida colgada deja de contar a los 5 s y una cortada se libera", async () => {
    // @aitri-tc TC-CNP-064e
    const gate = crearWriteGate();
    gate.entrar("cookie-a").vincular("u1"); // E1: llega en t=0 y no termina nunca
    await vi.advanceTimersByTimeAsync(6000);
    // En t=6.000 ms E1 sigue registrada pero ya no cuenta: la lectura no espera nada.
    expect(gate.count("cookie-a", "u1")).toEqual({ sesion: 1, cuenta: 1 });
    expect(await resuelta(gate.esperar("cookie-a", "u1", ESPERA_MAX_MS))).toBe(true);

    // E2: una escritura que se corta. Su `finally` llama a salir() y no queda rastro de ella.
    const e2 = gate.entrar("cookie-b");
    e2.vincular("u2");
    expect(gate.count("cookie-b", "u2")).toEqual({ sesion: 1, cuenta: 1 });
    const lectura = gate.esperar("cookie-b", "u2", ESPERA_MAX_MS);
    expect(await resuelta(lectura)).toBe(false);
    e2.salir();
    e2.salir(); // idempotente
    expect(gate.count("cookie-b", "u2")).toEqual({ sesion: 0, cuenta: 0 });
    expect(await resuelta(lectura)).toBe(true);
  });
});
