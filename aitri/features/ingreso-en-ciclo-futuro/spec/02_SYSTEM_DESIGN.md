# Technical Design Document (TRD / SDD) — ingreso-en-ciclo-futuro

## Executive Summary

Incremento sobre el stack vigente, sin tecnologías nuevas: Next.js 15 (App Router) + React 19 + TypeScript 5 en el cliente y en las rutas; dominio puro en `src/domain`; Postgres 16 vía Drizzle en el servidor; Zod 4 en los bordes. Sin dependencias nuevas (restricción de Phase 1).

Tres decisiones lo resuelven:
1. **El periodo de cada movimiento ya se guarda por fila.** «Diferido» no es un dato nuevo: es `period` posterior al periodo de su `date`. Por eso no hay migración ni cambio de esquema (NFR-3507). Lo que cambia es la REGLA que valida ese periodo (`isValidMovementPeriod`, FR-3501), que sigue siendo una sola función del dominio para la app, el guardado completo, la edición y el agente.
2. **La puerta del agente gana un campo opcional `period`** en el registro y la corrección (FR-3505, FR-3506). Sin él, todo sigue como hoy (NFR-3501). Un periodo no permitido devuelve un código nuevo y estable, `period_not_allowed`. Cada movimiento que devuelve el agente lleva además `datePeriod` y `openingCycle` (FR-3508).
3. **La ventana de la propuesta se cuenta en días hábiles con festivos de Colombia** (FR-3509). Un módulo puro nuevo (`src/domain/holidays.ts`) calcula los festivos (fijos, Ley Emiliani y los que dependen de la Pascua). `proposeOpeningCycle` lo usa. La frontera del ciclo NO cambia.

La UI reusa los componentes vigentes: un `CountsInSelect` montado sobre el `Select` de `./ui/select` (el de Categoría) en `Register`, `MovementEditor` y `MovementEditScreen`, sincronizado con `OpeningCycleChoice` (01_UX_SPEC.md).

## System Architecture

```
                 ┌──────────────────────────── navegador ───────────────────────────────┐
 Dueño ─────────▶│ Register / MovementEditor / MovementEditScreen                        │
                 │   └─ CountsInSelect (nuevo) ⇄ OpeningCycleChoice (vigente)            │
                 │        │ opciones: countsInOptions()      veredicto: movementEditVerdict│
                 │        ▼                                                              │
                 │   store (optimista) ── addMovement / editMovement (dominio, en seco)   │
                 └────────┬─────────────────────────────────────────────────────────────┘
                          │ POST /api/v1/movements {period}   PATCH /api/v1/movements/:id {period?}
                          ▼
 T-Agent ──▶ /api/agent/v1/movements (POST {period?}) · /movements/{key} (PATCH {period?}) · GET
                          │
                 ┌────────▼────────────── servidor (Node) ─────────────────────────────┐
                 │ schemas (Zod estricto) → ledgerRepo / agentRepo                      │
                 │   insertMovementWith / writeMovementWith (fila del libro bloqueada)   │
                 │        │ mismas funciones del dominio ▼                               │
                 └────────┼─────────────────────────────────────────────────────────────┘
                 ┌────────▼────────────── dominio puro (src/domain) ───────────────────┐
                 │ cycles.isValidMovementPeriod  (FR-3501, regla única)                 │
                 │ cycles.proposeOpeningCycle    (FR-3509, ventana hábil) ◀─ holidays.ts │
                 │ cycles.countsInOptions / isDeferred (nuevos, FR-3502/3503/3508)      │
                 │ adjust.editMovement           (FR-3504, FR-3506)                     │
                 │ movementEditVerdict           (FR-3503, FR-3504)                     │
                 │ cycles.relocate               (FR-3507)                              │
                 └──────────────────────────────────────────────────────────────────────┘
                          ▼
                     Postgres: movement.period (sin cambios de esquema)
```

Componentes y responsabilidad:
- **`src/domain/holidays.ts` (nuevo):** festivos de Colombia por año (memoizados) y `isBusinessDay(iso)`. Puro, sin E/S.
- **`src/domain/cycles.ts`:** la regla del periodo válido, la ventana hábil, las opciones del selector, la reubicación.
- **`src/domain/adjust.ts` (`editMovement`):** decide el periodo al editar.
- **`src/domain/movementEditVerdict.ts`:** el ensayo del editor (escritorio y teléfono), con el periodo elegido.
- **`src/components/register/CountsInSelect.tsx` (nuevo):** el selector «Cuenta en».
- **`src/server/schemas.ts`, `src/server/agent/schemas.ts`:** aceptan `period` donde corresponde.
- **`src/server/data/agentRepo.ts`, `src/server/agent/responses.ts`, `src/server/agent/codes.ts`:** la puerta del agente.
- **`docs/agent-api.md`:** el contrato para T-Agent (NFR-3511).

Arquitectura padre: se conforma. Dominio puro llamado por el servidor y el cliente (ADR-02 de ciclos), rechazos traducidos en un solo sitio por puerta (`errorDe`, `writeRejection`), esquemas estrictos (NFR-3411). No se introduce ningún patrón nuevo.

## Data Model

**Contrato de preservación (no cambia):**
- Tabla `movement`: `period text` (CHECK de clave), `date`, `type`, `kind`, `amount`, `target`, `cat_id`, `sub_id`, `note`, `origin_*`. Sin columnas nuevas, sin migración.
- `amount_cell`: la celda de Ejecutado sigue sumando los movimientos de SU periodo (`movementDeltas`). Un ingreso diferido suma en el periodo donde cuenta, no en el de su fecha.
- Estado del cliente (`LedgerState`): mismo tipo `Movement`.

**Delta (solo semántico):**
- Un movimiento es **diferido** si `kind !== "adjustment"`, `type === "income"`, tiene `date` y `period` es posterior (`comparePeriods > 0`) a `periodForDate(date)`.
- Los ajustes (`kind: "adjustment"`) quedan FUERA de la regla de diferido. Siguen atados al periodo de su fecha, porque la reparación BG-079 (`repairOpeningAdjustmentDates`) depende de que un ajuste fuera de su periodo cuente como inválido.
- Datos existentes: todo periodo que hoy es válido sigue siéndolo (la regla nueva es un superconjunto), así que ninguna cifra cambia al cargar (NFR-3507).

## API Design

### Contrato preservado
- `POST /api/agent/v1/movements` sin `period`: idéntico (NFR-3501). Mismos códigos: `invalid_payload`, `invalid_target`, `invalid_date`, `closed_period_violation`, `domain_rule_violation`, `reference_conflict`.
- `PATCH /api/agent/v1/movements/{key}` sin `period`: idéntico salvo la regla de FR-3504 al cambiar la fecha de un ingreso diferido.
- Esquemas estrictos: un campo desconocido → 422 `invalid_payload` (NFR-3505).
- Todos los campos existentes de la representación del movimiento del agente: mismo nombre y valor.

### Cambios — puerta del agente
**POST /api/agent/v1/movements** (gasto o ingreso). Auth: token de agente (sin cambios).
```json
{ "type": "income", "target": "<hoja>", "amount": 5000000, "date": "2026-11-19",
  "period": "2026-12", "note": "Salario", "ref": "L900" }
```
- `period` opcional, `PERIOD_KEY` (`YYYY-MM` o `YYYY-MMt`). Sin él: periodo de la fecha.
- 201 / 200 (idempotente) → `{ movement, revision }`.
- 422 `period_not_allowed` `{ detail: { datePeriod, period } }` si no es el periodo de la fecha y (el tipo no es ingreso, o es anterior, o el calendario de la cuenta no lo contiene).
- 422 `invalid_payload` si `period` está mal formado o fuera del rango de años.
- 422 `closed_period_violation` si el periodo elegido está cerrado.
- 409 `reference_conflict` si la referencia existe con otro contenido; el periodo efectivo (el pedido o el derivado) entra en la comparación de «mismo registro».
- La variante `transfer` NO acepta `period` (esquema estricto → `invalid_payload`).

**PATCH /api/agent/v1/movements/{key}**
```json
{ "period": "2026-12" }
```
- `period` opcional, se suma a `amount | date | note | target`; basta con él solo para que el cuerpo no esté vacío.
- 200 → `{ movement, revision }`. 422 `period_not_allowed`, `closed_period_violation`, y los vigentes.

**Representación del movimiento** (POST, PATCH, GET /movements, GET /movements/ref:…) — campos añadidos:
```json
{ "...": "…campos vigentes…", "period": "2026-12",
  "datePeriod": "2026-11", "openingCycle": "2026-12" }
```
- `datePeriod`: periodo de su `date` con el calendario de la cuenta; `null` si no tiene fecha.
- `openingCycle`: `proposeOpeningCycle(cal, type, date)` (ventana hábil, FR-3509), o `null`.

**GET /api/agent/v1/period?date=YYYY-MM-DD** (FR-3510, re-apertura del 2026-12-09) — campo añadido:
```json
{ "period": "2026-11", "mode": "cycle", "start": "2026-10-21", "end": "2026-11-20", "closed": false,
  "incomeOpeningCycle": "2026-12" }
```
- `incomeOpeningCycle`: `proposeOpeningCycle(cal, "income", date)` — el ciclo que abriría un ingreso con esa fecha
  (ventana hábil de FR-3509), o `null`. Aditivo: los campos vigentes y el 400 `invalid_date` no cambian. Sirve para que
  el agente pregunte en el PRIMER aviso de un ingreso, antes de registrarlo.

**Códigos:** `AGENT_ERROR_CODES` añade `period_not_allowed`; `docs/agent-api.md` lo documenta (la prueba de FR-3419 exige que el documento nombre todos los códigos).

### Cambios — API del navegador
- `PATCH /api/v1/movements/:id` — `movementPatchSchema` añade `period: PERIOD_KEY.optional()`. `countInOpeningCycle` se conserva (una pestaña vieja lo sigue mandando). Si llegan los dos, manda `period`. El rechazo `period_not_allowed` del dominio se traduce al código vigente del navegador, 422 `period_mismatch`, con `detail: { ids: [id] }`.
- `POST /api/v1/movements`: ya lleva `period`; solo cambia la regla que lo valida.
- `PUT` del libro completo: misma validación (`invalidMovementIds`), regla nueva.

### Dominio — firmas
```ts
// holidays.ts
export function colombianHolidays(year: number): ReadonlySet<string>;   // "YYYY-MM-DD"
export function isBusinessDay(isoDay: string): boolean;                 // lun-vie y no festivo
// cycles.ts
export const OPENING_WINDOW_BUSINESS_DAYS = 3;                          // reemplaza OPENING_WINDOW_DAYS
export function openingWindowStart(nextStart: string): string;          // 3.er día hábil hacia atrás
export function proposeOpeningCycle(cal, type, iso): PeriodKey | null;  // misma firma, ventana hábil
export function isValidMovementPeriod(cal, mv): boolean;                // mv incluye kind
export function isDeferred(cal, mv): boolean;
export function countsInOptions(cal, type, iso, active: PeriodKey[], n = 12): PeriodKey[];
// adjust.ts
interface MovementPatch { /* vigentes */ period?: PeriodKey }
type EditRejection = /* vigentes */ | { rejected: "period_not_allowed" }
// movementEditVerdict.ts
interface MovementDraft { /* vigentes */ period?: PeriodKey }           // reemplaza countInOpening
```

## Implementation Approach

FR-3501: Regla única del periodo válido
Method: `isValidMovementPeriod(cal, mv)`: clave válida (`isPeriodKey`); sin fecha → solo modo mes (vigente); `p = periodForDate(date)`; válido si `mv.period === p`, o si `type === "income"`, `kind !== "adjustment"`, `comparePeriods(mv.period, p) > 0` y la clave pertenece al calendario (`cal.keys(monthOf(period), monthOf(period)).includes(period)`). El llamador construye el calendario con el periodo pedido dentro de sus cotas (`calendarOf(state, period)`), como ya hace el registro.
I/O: `(Calendar, {type, period, date?, kind?}) → boolean`.
Failure: fecha que el calendario no ubica → `false` (vigente). La escritura devuelve `period_mismatch` en el navegador y `period_not_allowed` / `invalid_date` en el agente.

FR-3502: Registrar eligiendo el ciclo
Method: `Register` guarda `chosen: PeriodKey | null` (`null` = su fecha). `month = chosen ?? derivedPeriod`. `CountsInSelect` recibe `countsInOptions(cal, "income", date, periods)`: el periodo de la fecha + los 12 siguientes de `cal.keys`, filtrados a los periodos activos del cliente para que la validación optimista los acepte. Los cerrados van deshabilitados. `OpeningCycleChoice.value = chosen === proposal`, y su `onChange` hace `setChosen(v ? proposal : null)`. Al cambiar la fecha, `chosen` se conserva si sigue siendo ≥ el nuevo `derivedPeriod`; si no, vuelve a `null`. Al cambiar el tipo o tras guardar, vuelve a `null` (como BG-071).
I/O: elección de UI → `addMovement({ ..., period: month, date })`.
Failure: cerrado tras abrir la lista → el store rechaza con el veredicto de cierre vigente; se ve el aviso y no se guarda. Fuera de rango → selector deshabilitado (vigente `outOfRange`).

FR-3503: Editor muestra y cambia el ciclo
Method: `MovementEditor` y `MovementEditScreen` guardan `elegido: PeriodKey` (arranca en `movement.period`) y lo pasan como `draft.period` a `movementEditVerdict`. El veredicto calcula `targetPeriod`: el elegido si el usuario lo cambió; si no, la regla de FR-3504 con la fecha del borrador. Expone `countsInOptions` y `datePeriod`. `CountsInSelect` con prefijo `edit-` / `mb-edit-`. Si el periodo actual está fuera de las 12 opciones, se añade a la lista. `OpeningCycleChoice` se sincroniza igual que en el registro.
I/O: borrador → `patch` con `period` cuando cambia el periodo resultante o la fecha de un ingreso.
Failure: destino u origen cerrado → `targetClosed` (vigente) → aviso `edit-closed-warning`, sin guardar.

FR-3504: Editar conserva el ciclo elegido
Method: en `editMovement`, el periodo resultante sale así:
1. `patch.period` presente → ese, validado con FR-3501 contra la fecha resultante; si no vale → `period_not_allowed`.
2. Si no, `patch.countInOpeningCycle` presente → regla vigente (BG-110).
3. Si no, la fecha cambia → si el movimiento era diferido respecto de su fecha ANTERIOR y `comparePeriods(mv.period, nuevoPeriodoDeFecha) >= 0`, conserva `mv.period`; si no, `nuevoPeriodoDeFecha`.
4. Si no → `mv.period`.

Después siguen los guardias vigentes (`periods.includes`, `isValidMovementPeriod`, celdas negativas, y en el repositorio los cierres de origen y de destino).
I/O: `(state, id, MovementPatch, cal, periods) → {state} | {rejected}`.
Failure: `period_not_allowed`, `period_mismatch`, `negative_cell`, `closed_period_violation` (repo). El estado de entrada nunca se muta.

FR-3505: Agente registra con periodo
Method: `gastoOIngreso` añade `period: PERIOD_KEY.optional()`. En `agentInsert`: `derivado = periodOfDate(prev, date)`; si `body.period` y `body.period !== derivado`, se valida con `isValidMovementPeriod(calendarOf(prev, body.period), …)`; si no vale → `early: { kind: "period_not_allowed", datePeriod, period }`. El periodo efectivo entra en `mismoRegistro`. Después, `insertMovementWith` aplica los guardias vigentes (cierre del periodo elegido, reglas de reserva), con el calendario ampliado al periodo.
I/O: cuerpo validado → `{ movement, revision }` | rechazo.
Failure: ver API Design; el libro no cambia en ningún rechazo (transacción con la fila bloqueada, vigente).

FR-3506: Agente corrige el periodo
Method: `agentPatchSchema` añade `period`. `agentUpdate` pasa `cambio.period`; `destino = patch.period ?? (patch.date ? periodOfDate(prev, patch.date) : null)` amplía el rango, como hoy hace la fecha. `writeRejection` traduce `period_not_allowed` → 422.
I/O: `{period?, amount?, date?, note?, target?}` → `{ movement, revision }`.
Failure: los vigentes, más `period_not_allowed`. Un bolsillo sigue → `unsupported_type`.

FR-3507: Reubicación respeta los diferidos
Method: en `relocate`, rama de movimientos con fecha: (a) si era ingreso del ciclo que abre en `from` → regla vigente (`proposeOpeningCycle(to)` ?? fecha); (b) si no, y era diferido en `from` → `k = mapDaylessKey(from, to, mv.period)`; si `comparePeriods(k, to.periodForDate(date)) < 0` → `to.periodForDate(date)`; (c) si no → `to.periodForDate(date)` (vigente). Los cierres e invariantes se comprueban como hoy sobre el resultado.
I/O: sin cambio de firma.
Failure: el destino cerrado bloquea con `closed_period` / `relocation_invariant` vigentes.

FR-3508: El agente ve dónde cuenta y la propuesta
Method: `toAgentMovement(m, ctx)` con `ctx = { nodes, cal }`. Añade `datePeriod = m.date ? periodForDate(m.date) : null` (con `try` → `null`) y `openingCycle = m.date ? proposeOpeningCycle(cal, m.type, m.date) : null`. Cada llamador construye UN calendario por respuesta: `calendarOf(state, period)` para la lista, y `calendarOf(state, m.period)` para uno solo.
I/O: `Movement` → `AgentMovement & { datePeriod, openingCycle }`.
Failure: fecha no ubicable → `null` en los dos campos; nunca 500.

FR-3509: Ventana hábil con festivos de Colombia
Method: `colombianHolidays(y)` construye el conjunto:
- Fijos: 01-01, 05-01, 07-20, 08-07, 12-08, 12-25.
- Trasladados al lunes siguiente si no caen en lunes (Ley 51 de 1983): 01-06, 03-19, 06-29, 08-15, 10-12, 11-01, 11-11.
- Pascua (algoritmo de Meeus/Jones/Butcher, gregoriano): Jueves Santo E−3, Viernes Santo E−2, y trasladados al lunes Ascensión E+43, Corpus Christi E+64 y Sagrado Corazón E+71.

Memo por año. `openingWindowStart(nextStart)` retrocede día a día desde `nextStart − 1` contando `isBusinessDay` hasta 3 y devuelve ese día. `proposeOpeningCycle` acepta `iso` si `openingWindowStart(r.start) ≤ día(iso) < r.start`; el resto de la firma no cambia. El texto vigente de la tarjeta («cae N días antes») sigue contando días de calendario.
I/O: `"YYYY-MM-DD"` → booleano / `PeriodKey | null`.
Failure: año fuera de 1900-2199 → sin festivos (solo fines de semana); no lanza.

FR-3510: La consulta de periodo propone el ciclo que abre
Method: `agentPeriodOf` (agentRepo) añade al `AgentPeriod` descrito el campo `incomeOpeningCycle`, calculado con
`proposeOpeningCycle(calendarOf(state, period), "income", date)` dentro de un `try` (null si lanza). `describePeriod` no
cambia: el campo es solo de esta consulta, que es la única que recibe una fecha.
I/O: `?date=YYYY-MM-DD` → `{ period, mode, start, end, closed, incomeOpeningCycle: PeriodKey | null }`.
Failure: fecha inválida → 400 `invalid_date` (vigente); sin libro → 404; nunca 500 por la propuesta.

NFR-3501..3507 (regresión): se cubren reutilizando sin tocar las pruebas vigentes que los fijan (TC-CIC, TC-AGT-08x/09x, NFR-3411, cierre-de-mes, BG-099/110), más casos nuevos donde la regla cambia. NFR-3508: ver Security Design. NFR-3509/3510/3512: no aplican o no requieren cambio (ver secciones). NFR-3511: `docs/agent-api.md`.

## Security Design

- **Fronteras de confianza:** (1) cuerpo del agente (token Bearer, ya autenticado y acotado por cuenta en `withAgent`); (2) cuerpo del navegador (sesión). En los dos, `period` es entrada NO confiable.
- **NFR-3508 → controles:**
  - Esquema estricto: `PERIOD_KEY` (regex `^\d{4}-(0[1-9]|1[0-2])t?$`, máx. 8 caracteres, rango de años del dominio). Mal formado → 422 antes de tocar la base.
  - Pertenencia al calendario de LA cuenta del token o la sesión (`calendarOf(prev, period).keys`). El calendario sale del estado cargado por `ownerId`, nunca del cliente.
  - Regla de dominio (FR-3501) y cierres en la misma transacción con la fila del libro bloqueada (vigente), así que no hay TOCTOU.
  - Sin cálculo costoso por entrada: el rango de años acotado impide construir calendarios de miles de periodos (mismo criterio que `resolvePeriod`).
- Sin secretos, cabeceras ni rutas nuevas. Los mensajes de error no revelan datos de otras cuentas.

## Performance & Scalability

- `colombianHolidays` se memoiza por año (≤ 18 fechas). `isBusinessDay` cuesta O(1) por consulta, y la ventana se recorre en ≤ 10 iteraciones (3 hábiles + puente de 4 días + festivos).
- `toAgentMovement`: un calendario por respuesta, no por movimiento. Una lista de un periodo (decenas de movimientos) hace O(n) llamadas O(1).
- `countsInOptions`: ≤ 13 claves de un calendario ya construido.
- Sin consultas nuevas a la base.

## Deployment Architecture

Modelo: **contenedor** (imagen Docker de la app Next.js, vigente) en Ultron. UAT (`budget-ledger-uat`) y producción (`budget-ledger`) usan el mismo despliegue de siempre; las migraciones viajan en la imagen, y esta feature no trae ninguna. Entornos: dev (:3100) → UAT → prod. CI: el workflow vigente corre `test:run` y `test:e2e`, y las pruebas nuevas entran por su patrón de archivo (NFR-3510). Healthcheck: el vigente (NFR-3512). Sin variables de entorno nuevas.

## Risk Analysis

ADR-01: Cómo representar «cuenta en otro ciclo»
Context: hay que guardar la elección del dueño sin falsear la fecha.
Option A: usar `movement.period`, que ya existe; diferido = periodo posterior al de la fecha. Sin migración; la regla vive en el dominio.
Option B: columna nueva `counts_in` o bandera `deferred`. Es explícita, pero exige migración, duplica información (el periodo YA dice dónde cuenta) y deja dos datos que pueden contradecirse.
Decision: A — cero migración (NFR-3507) y una sola fuente de verdad.
Consequences: «diferido» se deriva. Los ajustes quedan excluidos explícitamente para no confundirse con datos a reparar (BG-079).

ADR-02: Contrato del agente
Context: el agente tiene que poder decir dónde cuenta un ingreso.
Option A: campo opcional `period` en POST y PATCH.
Option B: bandera `countInOpeningCycle` (como el navegador). Solo cubre el ciclo siguiente; no sirve para «junio».
Option C: `periodOffset` (+N ciclos). Obliga al agente a contar ciclos, y FR-3417 lo prohíbe.
Decision: A — cubre la ventana y cualquier ciclo posterior. El agente lee `openingCycle` para la propuesta y manda el periodo tal cual.
Consequences: se revierte la frase de FR-3408 «el agente no envía el periodo», solo para ingresos y validada por el servidor. Hay que actualizar la documentación.

ADR-03: Festivos de Colombia
Context: la ventana se cuenta en días hábiles.
Option A: cálculo en el dominio (fijos + Emiliani + Pascua). Sin E/S y válido para cualquier año.
Option B: tabla estática por año. Simple, pero caduca y hay que mantenerla a mano.
Option C: servicio externo de festivos. Añade red, latencia y un punto de fallo en una regla de dominio que corre también en el cliente.
Decision: A — las reglas de la Ley 51 de 1983 son estables y calculables.
Consequences: un cambio de ley requiere tocar el código. Lo cubren pruebas con fechas reales de 2026-2028.

ADR-04: Editar un ingreso diferido sin indicar periodo
Context: qué pasa con la elección al cambiar la fecha.
Option A: se conserva mientras siga siendo ≥ el periodo de la fecha nueva (elegida por el dueño el 2026-12-09).
Option B: siempre vuelve al periodo de la fecha.
Decision: A.
Consequences: `editMovement` mira si el movimiento era diferido respecto de su fecha ANTERIOR.

ADR-05: Control de UI
Context: elegir entre 13 ciclos.
Option A: el `Select` vigente (el de Categoría) en un `CountsInSelect`.
Option B: ampliar `OpeningCycleChoice` con más botones. No escala a 13 opciones y rompe a 375 px.
Decision: A, con la tarjeta de propuesta sincronizada (01_UX_SPEC.md).
Consequences: dos vistas del mismo valor en la ventana, aceptado en la UX.

ADR-06: Código de rechazo
Context: un periodo no permitido tiene que distinguirse de una fecha inválida.
Option A: código nuevo `period_not_allowed` en el agente y razón nueva en el dominio, traducida al `period_mismatch` vigente en el navegador.
Option B: reusar `invalid_date` en el agente. El agente no sabría que el problema es el periodo.
Decision: A — el agente necesita un motivo estable; el cliente del navegador ya maneja `period_mismatch`.
Consequences: `AGENT_ERROR_CODES` y la documentación crecen en uno.

**Riesgos principales:**
1. **Ajustes de apertura confundidos con diferidos** (BG-079). Mitigación: la regla de diferido excluye `kind: "adjustment"`, con una prueba de regresión sobre `repairOpeningAdjustmentDates`.
2. **Divergencia entre cliente y servidor al editar.** Mitigación: el editor manda `period` explícito cuando cambia el periodo resultante. El servidor valida con la misma función del dominio.
3. **Error en el cálculo de festivos.** Mitigación: pruebas con festivos reales de 2026, 2027 y 2028 (Pascua y Emiliani) y los cuatro ejemplos del dueño.
4. **Un periodo lejano fuera del rango activo del cliente.** Mitigación: el selector solo ofrece periodos activos. Lo que mande el agente lo amplía el servidor (`destino`) y el cliente lo carga en su rango por los datos.

## Technical Risk Flags

[RISK] La regla nueva acepta ajustes de apertura que hoy se reparan
Conflict: FR-3501 permite periodos posteriores a la fecha, pero `repairOpeningAdjustmentDates` (BG-079) usa `isValidMovementPeriod` para detectar ajustes de ingreso fuera de su ciclo.
Mitigation: la excepción de diferido solo aplica a `kind !== "adjustment"`; prueba de regresión.
Severity: high

[RISK] Pruebas vigentes que fijan la ventana de 3 días de calendario
Conflict: FR-3509 cambia `proposeOpeningCycle`; pruebas de ciclos (TC-CIC) y BG-110 usan fechas de la ventana.
Mitigation: los ejemplos vigentes (corte el sábado 21-nov-2026) dan la misma ventana (18-20). Se revisa cada prueba que use `OPENING_WINDOW_DAYS` o fechas en el borde, y se ajusta solo donde la regla nueva cambia de verdad el resultado, con el motivo escrito.
Severity: medium

[RISK] Anclas de pruebas vigiladas
Conflict: TC-CDM-202e y TC-RES-202e caen si se tocan ciertas pruebas de multi-año o techo-de-flujo.
Mitigation: esta feature no toca esos archivos de prueba; si hiciera falta, el ancla se avanza en un commit aparte.
Severity: low

[RISK] Forma de la respuesta del agente fijada por pruebas
Conflict: FR-3508 añade campos y algunas pruebas comparan el movimiento entero con `toEqual`.
Mitigation: los campos son aditivos; se actualizan solo las aserciones de forma completa, sin cambiar valores existentes.
Severity: low

## Failure Blast Radius

Component: Postgres (libro)
Blast radius: no se registra, edita ni lee ningún movimiento (app y agente).
User impact: la app muestra el `StorageBanner` vigente; el agente recibe 500 `internal_error`.
Recovery: reintento; la transacción revierte entera y no quedan medias escrituras. Sin cambios respecto a hoy.

Component: Regla del dominio (`isValidMovementPeriod`, `proposeOpeningCycle`, `holidays`)
Blast radius: un error rechazaría registros válidos (todas las vías) o propondría el ciclo que abre en días equivocados.
User impact: «periodo no válido» al guardar, o una pregunta que aparece cuando no debe.
Recovery: corrección de código y despliegue. Ningún dato se corrompe: la regla solo valida, no reescribe.

Component: Puerta del agente
Blast radius: T-Agent no puede registrar con periodo.
User impact: el dueño no recibe la confirmación del bot; puede corregir en la app (FR-3503).
Recovery: el agente reintenta sin `period` (cae por fecha, comportamiento vigente) y el dueño lo mueve desde la app.
