// @aitri-trace domain:ids — generación de ids y secuencia monotónica compartidas por mutations y reserve.
//
// Módulo:       src/domain/ids.ts
// Propósito:    Un único punto de generación de ids (uid) y de `createdAt` monotónico (nextSeq)
//               para toda mutación que emite movimientos. Extraído de mutations.ts para que
//               reserve.ts (feature transferencias) lo comparta sin crear un ciclo de imports
//               (mutations → reserve para delegar; reserve jamás importa mutations).
// Dependencias: ninguna (globalThis.crypto con degradación).

/**
 * Genera un id único para movimientos/nodos. `crypto.randomUUID()` SOLO existe en secure contexts
 * (HTTPS o localhost); servida por HTTP en una IP de LAN no lo está, y ahí lanzaría (BG-004). Por eso
 * degrada: getRandomValues sí está disponible sobre HTTP, y como último recurso un id no-cripto
 * (suficiente para un app single-user local — la unicidad, no la impredecibilidad, es lo que importa).
 *
 * @returns Un id único (UUID v4 cuando el entorno lo permite).
 * @throws Nunca.
 */
export function uid(): string {
  if (_cinta) {
    if (_cinta.i < _cinta.ids.length) return _cinta.ids[_cinta.i++]!;
    const nuevo = generar();
    _cinta.ids.push(nuevo);
    _cinta.i += 1;
    return nuevo;
  }
  return generar();
}

/**
 * Cinta de ids (feature cambio-no-se-pierde, FR-3601). Una operación que se vuelve a ejecutar sobre
 * otro estado —la reaplicación tras un 409— debe dar a lo que crea los MISMOS ids que la primera vez:
 * la pantalla ya los conoce (una fila abierta, un foco, un «Deshacer»). La primera ejecución los
 * genera y los apunta en `cinta`; las siguientes los leen de ella en el mismo orden. `nextSeq()` no
 * pasa por aquí: el orden de creación siempre es nuevo.
 *
 * @param cinta Ids de ejecuciones anteriores; se le añaden los que falten. Se muta.
 * @param fn Operación del dominio a ejecutar con la cinta puesta.
 * @returns Lo que devuelva `fn`.
 * @throws Lo que lance `fn`; la cinta anterior se restaura siempre.
 */
export function withUidTape<T>(cinta: string[], fn: () => T): T {
  const anterior = _cinta;
  _cinta = { ids: cinta, i: 0 };
  try {
    return fn();
  } finally {
    _cinta = anterior;
  }
}

let _cinta: { ids: string[]; i: number } | null = null;

function generar(): string {
  const c: Crypto | undefined = globalThis.crypto;
  if (typeof c?.randomUUID === "function") return c.randomUUID();
  if (typeof c?.getRandomValues === "function") {
    const b = c.getRandomValues(new Uint8Array(16));
    b[6] = (b[6] & 0x0f) | 0x40; // versión 4
    b[8] = (b[8] & 0x3f) | 0x80; // variante RFC 4122
    const h = Array.from(b, (x) => x.toString(16).padStart(2, "0"));
    return `${h[0]}${h[1]}${h[2]}${h[3]}-${h[4]}${h[5]}-${h[6]}${h[7]}-${h[8]}${h[9]}-${h[10]}${h[11]}${h[12]}${h[13]}${h[14]}${h[15]}`;
  }
  return `id-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

// createdAt monotónico e inyectable (evita Date.now() no determinista en tests).
let _seq = 0;

/**
 * BG-097: techo de `createdAt`, 2^50 (~1,13e15). El contador es del PROCESO y lo comparten todas las
 * cuentas, así que un valor sin cota guardado por una sola cuenta lo arrastraba: sembrado en 9e18,
 * `nextSeq()` devolvía siempre el mismo número porque sumar 1 se pierde en la precisión del double.
 *
 * Por qué 2^50: los valores reales son contadores pequeños (los da `nextSeq()`, sembrado con el
 * máximo guardado), y aun un `Date.now()` en milisegundos (~1,8e12) cabe con holgura. Y deja
 * 2^53 − 2^50 (~7,9e15) incrementos por encima antes de `Number.MAX_SAFE_INTEGER`: sembrado en el
 * techo, el contador sigue sumando 1 exacto. Con `MAX_SAFE_INTEGER` como techo, un valor en el borde
 * volvía a congelarlo a la primera llamada. Es lo que se acepta GUARDAR; lo que siembra el contador
 * tiene una cota menor, `SEQ_SEED_MAX`.
 */
export const SEQ_MAX = 2 ** 50;

/**
 * BG-113: hasta dónde se cree un valor guardado para SEMBRAR el contador, 2^49. Es menor que
 * `SEQ_MAX` a propósito: con la misma cota para las dos cosas, un valor guardado justo en el tope
 * dejaba el contador en `SEQ_MAX + 1`, que el PUT rechaza — y como el contador es del proceso, lo
 * sufrían todas las cuentas. Entre las dos cotas quedan ~5,6e14 valores: lo que genera el contador
 * siempre se puede guardar.
 */
export const SEQ_SEED_MAX = 2 ** 49;

/** BG-097: un `createdAt` aceptable — entero, no negativo y dentro de `SEQ_MAX`. */
export function isSeqValue(v: number): boolean {
  return Number.isSafeInteger(v) && v >= 0 && v <= SEQ_MAX;
}

/**
 * Siguiente valor de la secuencia monotónica de `createdAt`.
 * @returns Entero estrictamente creciente dentro del proceso.
 * @throws Nunca.
 */
export function nextSeq(): number {
  _seq += 1;
  return _seq;
}

/**
 * Eleva el suelo de la secuencia. La monotonía de `nextSeq()` era solo INTRA-proceso: `_seq`
 * arrancaba en 0 en cada carga de página, así que el primer movimiento de una sesión nueva nacía
 * con `createdAt: 1` y se ordenaba ANTES que los de la sesión anterior — que es lo que exponía
 * `GET /api/v1/movements` al ordenar por `createdAt` descendente (BG-010). Sembrar el suelo con el
 * máximo ya persistido restaura el orden real entre sesiones sin recurrir a `Date.now()`, que
 * volvería no deterministas los tests de dominio.
 *
 * @param floor Valor mínimo que debe superar la próxima llamada a `nextSeq()`.
 * @throws Nunca — un valor no finito, mayor que `SEQ_SEED_MAX` (BG-097, BG-113) o menor que el actual se ignora.
 */
export function seedSeq(floor: number): void {
  if (Number.isFinite(floor) && floor <= SEQ_SEED_MAX && floor > _seq) _seq = Math.floor(floor);
}

/**
 * Siembra el suelo a partir de un estado recién cargado de la fuente de verdad. Recorre
 * movimientos Y observaciones de celda: ambos consumen la MISMA secuencia, así que ignorar las
 * observaciones dejaría el suelo bajo y reabriría el bug por la otra puerta.
 *
 * Tipado estructural a propósito: `ids.ts` no importa nada en runtime (existe para que
 * `reserve.ts` comparta la secuencia sin crear un ciclo con `mutations.ts`).
 *
 * @param state Estado cargado; `movements`/`cellNotes` pueden faltar (deltas aditivos).
 * @throws Nunca.
 */
export function seedSeqFrom(state: {
  movements?: readonly { createdAt: number }[];
  cellNotes?: Record<string, Partial<Record<string, readonly { createdAt: number }[]>>>;
}): void {
  // BG-097: un valor fuera de cota ya guardado (de antes de la regla) se salta aquí, valor a valor;
  // si entrara en el máximo, `seedSeq` lo descartaría y el suelo quedaría por debajo de los válidos.
  let max = 0;
  const subir = (v: number) => { if (isSeqValue(v) && v <= SEQ_SEED_MAX && v > max) max = v; };
  for (const m of state.movements ?? []) subir(m.createdAt);
  for (const byMonth of Object.values(state.cellNotes ?? {})) {
    for (const list of Object.values(byMonth ?? {})) {
      for (const n of list ?? []) subir(n.createdAt);
    }
  }
  seedSeq(max);
}

/** Reinicia la secuencia (solo tests). */
export function __resetSeq(): void {
  _seq = 0;
}
