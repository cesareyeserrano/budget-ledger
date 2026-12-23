// @aitri-trace FR-ID: FR-3606, US-ID: US-3606, AC-ID: AC-3606a, TC-ID: TC-CNP-060h, TC-CNP-062f, TC-CNP-064e
/**
 * Module: server/writeGate
 * Purpose: Compuerta de escrituras en memoria (feature cambio-no-se-pierde, FR-3606). Registra las
 *   escrituras del libro que están en curso para que una lectura de la MISMA sesión o cuenta pueda
 *   esperar a que terminen y responda el estado posterior. Sin esto, una página que se recarga
 *   mientras su último cambio se guarda lee el libro un instante antes, arranca con una revisión
 *   vieja y su siguiente escritura recibe 409.
 *
 *   Doble clave (ADR-03): la escritura consta bajo su cookie de sesión desde que LLEGA —antes de
 *   autenticar y de leer el cuerpo— y bajo su `userId` desde que se autentica. La cookie se usa
 *   solo como clave opaca en memoria: no se registra ni se escribe en ningún log.
 *
 *   Singleton del proceso, como `syncHub`: vale para una instancia (TRF-01).
 * Dependencies: ninguna (estructura en memoria)
 */
import "server-only";

/** Tope de la espera de una lectura y antigüedad a partir de la cual una escritura deja de contar. */
export const ESPERA_MAX_MS = 5_000;

interface Entrada {
  /** Se cumple cuando la escritura termina, bien o mal. Nunca rechaza. */
  fin: Promise<void>;
  /** `performance.now()` del momento en que llegó: reloj monótono, un ajuste de hora no alarga la espera. */
  llego: number;
}

/** El paso de una escritura por la compuerta. */
export interface Paso {
  /** La escritura ya se autenticó: desde ahora también consta bajo su cuenta. */
  vincular(userId: string): void;
  /** La escritura terminó (respondió, falló o se cortó). Idempotente. */
  salir(): void;
}

class WriteGate {
  private readonly porSesion = new Map<string, Set<Entrada>>();
  private readonly porCuenta = new Map<string, Set<Entrada>>();

  private static meter(mapa: Map<string, Set<Entrada>>, clave: string, e: Entrada): void {
    let set = mapa.get(clave);
    if (!set) {
      set = new Set();
      mapa.set(clave, set);
    }
    set.add(e);
  }

  private static sacar(mapa: Map<string, Set<Entrada>>, clave: string, e: Entrada): void {
    const set = mapa.get(clave);
    if (!set) return;
    set.delete(e);
    if (set.size === 0) mapa.delete(clave);
  }

  /**
   * Registra una escritura que acaba de llegar.
   * @param claveSesion valor de la cabecera `cookie` de la petición; vacío = no se registra por sesión
   * @returns el paso con el que la escritura se vincula a su cuenta y sale
   */
  entrar(claveSesion: string): Paso {
    let soltar: () => void = () => {};
    const entrada: Entrada = { fin: new Promise<void>((r) => { soltar = r; }), llego: performance.now() };
    if (claveSesion) WriteGate.meter(this.porSesion, claveSesion, entrada);
    let cuenta: string | null = null;
    let fuera = false;
    return {
      vincular: (userId: string) => {
        if (fuera || cuenta !== null || !userId) return;
        cuenta = userId;
        WriteGate.meter(this.porCuenta, userId, entrada);
      },
      salir: () => {
        if (fuera) return;
        fuera = true;
        if (claveSesion) WriteGate.sacar(this.porSesion, claveSesion, entrada);
        if (cuenta !== null) WriteGate.sacar(this.porCuenta, cuenta, entrada);
        soltar();
      },
    };
  }

  /** Las escrituras en curso de esa sesión o cuenta que todavía cuentan (menos de 5 s desde que llegaron). */
  private vivas(claveSesion: string, userId: string, ahora: number): Entrada[] {
    const todas = new Set<Entrada>();
    for (const e of (claveSesion ? this.porSesion.get(claveSesion) : undefined) ?? []) todas.add(e);
    for (const e of (userId ? this.porCuenta.get(userId) : undefined) ?? []) todas.add(e);
    return [...todas].filter((e) => ahora - e.llego < ESPERA_MAX_MS);
  }

  /**
   * Espera a que terminen las escrituras en curso de la sesión o de la cuenta, con tope.
   *
   * Sin escrituras en curso vuelve sin ceder el turno más que el `await` de quien llama. Si al
   * terminar las que había aparecieron otras, sigue esperando dentro del mismo tope.
   *
   * @param claveSesion valor de la cabecera `cookie` de la lectura
   * @param userId cuenta ya autenticada de la lectura
   * @param maxMs tope total de la espera
   * @returns cuando no queda ninguna escritura que cuente, o al cumplirse el tope; nunca rechaza
   */
  async esperar(claveSesion: string, userId: string, maxMs: number = ESPERA_MAX_MS): Promise<void> {
    const limite = performance.now() + maxMs;
    for (;;) {
      const ahora = performance.now();
      const vivas = this.vivas(claveSesion, userId, ahora);
      if (vivas.length === 0 || ahora >= limite) return;
      // Se despierta cuando todas terminan, cuando la más vieja caduca o cuando se cumple el tope.
      const caduca = Math.min(...vivas.map((e) => e.llego + ESPERA_MAX_MS));
      const plazo = Math.max(0, Math.min(limite, caduca) - ahora);
      let reloj: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.all(vivas.map((e) => e.fin)),
        new Promise<void>((r) => { reloj = setTimeout(r, plazo); }),
      ]);
      if (reloj) clearTimeout(reloj);
    }
  }

  /** Cuántas escrituras constan bajo una sesión y bajo una cuenta (para pruebas y observabilidad). */
  count(claveSesion: string, userId: string): { sesion: number; cuenta: number } {
    return {
      sesion: this.porSesion.get(claveSesion)?.size ?? 0,
      cuenta: this.porCuenta.get(userId)?.size ?? 0,
    };
  }
}

export type { WriteGate };

/** Crea una compuerta aislada (solo para pruebas unitarias). */
export function crearWriteGate(): WriteGate {
  return new WriteGate();
}

/** Singleton del proceso (una instancia; ver TRF-01 sobre multi-instancia). */
const globalForGate = globalThis as unknown as { __ledgerWriteGate?: WriteGate };
export const writeGate = globalForGate.__ledgerWriteGate ?? new WriteGate();
globalForGate.__ledgerWriteGate = writeGate;
