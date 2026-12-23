# Technical Design Document (TRD / SDD) — cambio-no-se-pierde

## Executive Summary

La feature no añade tecnología: usa el stack vigente (Next.js 15 App Router, TypeScript 5, Zustand, Zod, Drizzle sobre PostgreSQL, SSE). Cambia cuatro cosas, en este orden de peso:

1. **Compuerta de escrituras en el servidor (FR-3606).** Una lectura del libro espera, con tope de 5 s, a las escrituras en curso de la misma cuenta. Es lo que arregla el escenario recargar-y-editar: la página recargada arranca al día. Comprobado con un prototipo desechable el 22-dic-2026: `TC-GMV-124f` sin modificar, 40 de 40 con dos workers y 0 respuestas 409 (línea base: 3 de 12 y 2 de 12 en rojo).
2. **Diario de intenciones en el cliente (FR-3601, FR-3602, FR-3603).** Cada cambio del usuario se guarda, además de como snapshot, como una intención re-ejecutable. Ante un 409 el cliente lee el estado vigente, re-ejecuta sobre él las intenciones sin confirmar y guarda el resultado. Sustituye, para los cambios reaplicables, la regla «409 → re-hidratar + aviso» de ADR-06 (backend).
3. **Reintento del cierre (FR-3604) y revisión inicial en el canal en vivo (FR-3605).**
4. **El guardado sobrevive a la descarga de la página (FR-3607).** El `PUT /api/v1/ledger` sale con `keepalive`, que hace que el navegador lo termine aunque la página se recargue o se cierre; como el navegador limita ese envío a 64 KB, un cuerpo que no cabe se comprime con gzip antes de salir y el servidor lo acepta comprimido. Añadido el 22-dic-2026 tras la construcción de la compuerta: la prueba estricta `TC-CNP-066h` perdía un cambio en 2 de 60 corridas sin ningún 409, porque una navegación 2-3 ms después del clic cortaba el envío; un prototipo desechable con `keepalive` dio 120 de 120.

El servidor sigue respondiendo 409 a toda escritura con revisión vieja (NFR-3601) y no hay rutas nuevas (NFR-3605). El modelo de escritura por snapshot completo no cambia (no-go).

Restricciones: stack, hosting (Docker en Ultron, una instancia), seguridad y sistemas a integrar están dados por el producto y por `01_REQUIREMENTS.json`; no hay restricción de presupuesto ni de fecha declarada y el diseño no supone ninguna.

## System Architecture

```
┌────────────────────────────── Navegador ──────────────────────────────┐
│  Acciones del store (renameNode, moveNode, setLeafAmount, …)           │
│        │ commit(estadoNuevo, intención)                                │
│  ┌─────▼──────────────────────────────────────────────────────────┐   │
│  │ useLedgerStore  (src/state/store.ts)                            │   │
│  │  · cola de guardado serializada (vigente, BL-010)               │   │
│  │  · DIARIO de intenciones sin confirmar            [NUEVO]       │   │
│  │  · drenador: 200 → confirma · 409 → reaplicar     [CAMBIA]      │   │
│  │  · closeMonth / reopenMonth: 409 → reintento      [CAMBIA]      │   │
│  └─────┬───────────────────────────┬──────────────────────────────┘   │
│        │ reaplicar(remoto, diario)  │ save / fetchSnapshot / closure    │
│  ┌─────▼────────────────────┐ ┌────▼──────────────────────────────┐    │
│  │ src/state/intents.ts     │ │ ServerRepository (sin cambio de    │    │
│  │ [NUEVO, puro]            │ │ contrato)                          │    │
│  │ pliega intenciones sobre │ └────┬──────────────────────────────┘    │
│  │ un estado base           │      │                                    │
│  └─────┬────────────────────┘ ┌────┴───────────┐                       │
│  ┌─────▼────────────────────┐ │ SyncClient     │ `revision` · `hello`   │
│  │ src/domain/* (sin cambio │ │ [+ onHello]    │◄──────────────┐       │
│  │ de reglas) + cinta de    │ └────────────────┘               │       │
│  │ ids en ids.ts [NUEVO]    │                                  │       │
│  └──────────────────────────┘                                  │       │
└───────────────────────────────┬────────────────────────────────┼───────┘
                 fetch (cookie) │                                │ SSE
┌───────────────────────────────▼────────────────────────────────┼───────┐
│ Servidor Next.js                                                │       │
│  withApi  (src/server/http.ts)                       [CAMBIA]   │       │
│   · ruta `gate: write` → entra al llegar, sale al responder             │
│   · ruta `gate: read` → espera ≤5 s a las escrituras en curso           │
│  ┌──────────────────────────────┐   ┌──────────────────────────┴────┐  │
│  │ writeGate (src/server/       │   │ /api/v1/sync/stream  [CAMBIA]  │  │
│  │ writeGate.ts) [NUEVO]        │   │ tras suscribir envía `hello`   │  │
│  │ en memoria, por sesión y por │   │ con la revisión vigente        │  │
│  │ cuenta                       │   └────────────────────────────────┘  │
│  └──────────────────────────────┘                                        │
│  /api/v1/ledger GET [espera] · PUT [409 igual que hoy]                   │
│  /api/v1/closure POST/DELETE [409 igual que hoy]                         │
└───────────────────────────────┬─────────────────────────────────────────┘
                                │ Drizzle (sin cambio)
                        ┌───────▼────────┐
                        │ PostgreSQL     │  esquema sin cambio
                        └────────────────┘
```

Componentes y responsabilidad:

- **writeGate** (nuevo, `src/server/writeGate.ts`) — registro en memoria de las escrituras en curso. Única responsabilidad: saber si una cuenta o una sesión tiene una escritura sin terminar y dejar esperar por ella. Sigue el patrón de `syncHub` (singleton en memoria del proceso). Realiza FR-3606.
- **withApi** (cambia) — conecta la compuerta por declaración de cada ruta: `gate: "write"` entra y sale; `gate: "read"` espera antes de ejecutar su manejador. Declaran `write` las rutas que incrementan la revisión del libro: `PUT /api/v1/ledger`, `POST` y `DELETE /api/v1/closure`, `POST /api/v1/movements`, `PATCH` y `DELETE /api/v1/movements/[id]`, `PUT /api/v1/ledger/start`, `PUT /api/v1/ledger/cycles`. Declara `read` solo `GET /api/v1/ledger`. No entran `preferences/horizon`, `ledger/cycles/preview` ni `recovery/request`: llevan `mutation: true` pero no escriben el libro.
- **intents.ts** (nuevo, `src/state/intents.ts`, puro) — define `Intent` y `reaplicar`. No conoce la red ni el store. Realiza FR-3601, FR-3602, FR-3603.
- **ids.ts** (cambia, `src/domain/ids.ts`) — añade la cinta de ids, para que un elemento creado conserve su id al re-ejecutarse.
- **useLedgerStore** (cambia) — mantiene el diario, decide cuándo reaplicar y limita los reintentos. `closeMonth` y `reopenMonth` reintentan (FR-3604).
- **sync/stream** (cambia) — tras suscribir, emite un evento `hello` con la revisión vigente (FR-3605). **SyncClient** y **LoginGate** (cambian) — escuchan `hello` y lo pasan a una acción nueva del store, `revisionVista(n)`, que compara con la revisión local. El evento `revision` y su manejador vigente (`() => void resync()`, que no compara nada) quedan intactos.
- **ServerRepository** (cambia, `src/data/serverRepository.ts`) — `save` envía con `keepalive` y comprime el cuerpo cuando no cabe en el tope del navegador (FR-3607). El resto de sus métodos no cambia.
- **leerJson** (cambia, `src/server/http.ts`) — para las rutas que lo declaran (`gzip: true`, solo `PUT /api/v1/ledger`), descomprime un cuerpo `Content-Encoding: gzip` con tope de salida (FR-3607, NFR-3608).
- **ledgerRepo**, dominio y esquema — sin cambio de contrato.

## Data Model

**Contrato que se preserva (no cambia):** el esquema de PostgreSQL, la forma de `LedgerState` (`src/domain/types.ts`), `ledgerPutSchema` y `ledgerResponseSchema` (`src/server/schemas.ts`), el contador `revision` y su incremento por escritura. Ninguna migración.

**Delta, solo en memoria:**

Cliente (`src/state/intents.ts`):

```ts
type Inaplicable = "ausente" | "regla" | "cerrado";
type Paso = { state: LedgerState } | { inaplicable: Inaplicable };
interface Intent {
  /** Para el log de depuración y las pruebas; nunca se muestra. */
  etiqueta: string;
  /** Re-ejecuta el cambio sobre `base`. Pura salvo por la cinta de ids. */
  aplicar(base: LedgerState): Paso;
  /** Ids generados en la primera ejecución; se reutilizan al reaplicar. */
  cinta: string[];
  /** Periodos cuyas cifras escribe. Si alguno está cerrado en `base`, sale "cerrado" sin ejecutar. */
  toca: PeriodKey[];
  /** true mientras un guardado que la llevaba falló por red: no se sabe si entró. */
  incierta: boolean;
}
```

El store guarda `diario: Intent[]` (intenciones cuyo efecto el servidor aún no confirmó), `enVuelo: number` (cuántas del principio del diario van en el snapshot que viaja) y `enviadoIncierto: LedgerState | null` (el último snapshot cuyo guardado falló por red). No se persiste: muere con la página.

**Invariante diario–cola:** el diario se vacía en los mismos puntos en que hoy se suelta `pendingSave` sin enviarlo, mediante un único ayudante `soltarPendiente()`: `forget()` (salir o caducar), `cargar("converge")` llamado desde Configuración (`applyPeriodMode`, `setStart`, `previewPeriodMode`, que siguen descartando como hoy, no-go) y las ramas de rechazo definitivo del drenador. Solo la rama de 409 y la recarga debida reaplican en vez de soltar.

Lo que `aplicar` captura como valor en su primera ejecución y no vuelve a leer: los argumentos del usuario, la fecha y el día (`new Date()`, `todayISO()`, la fecha propuesta de la celda) y el horizonte. Lo que recalcula a partir de `base`: los periodos activos, el calendario y toda regla del dominio. La protección de doble toque (`lastSig`, `lastAt`) se queda fuera, en la acción, antes de `commit`.

Servidor (`src/server/writeGate.ts`): dos mapas de escrituras en curso, uno por valor de la cookie de sesión y otro por `userId`; cada entrada guarda su promesa y su hora de llegada. Una entrada se borra cuando su escritura termina; un conjunto vacío se elimina del mapa. Una entrada con más de 5 s de antigüedad deja de contar para las lecturas (una subida que se quedó colgada no retiene a nadie más allá de sus primeros 5 s).

## API Design

**Contrato HTTP preservado:** rutas, métodos, cuerpos, códigos y errores de `/api/v1/ledger`, `/api/v1/closure` y el resto de `/api/v1` quedan como están. `PUT /api/v1/ledger`, `POST` y `DELETE /api/v1/closure` con `baseRevision` distinta de la vigente siguen devolviendo `409 { error: { code: "revision_conflict" }, revision }` sin escribir nada.

**Cambios de comportamiento, sin cambio de forma:**

| Punto | Antes | Ahora |
|---|---|---|
| `GET /api/v1/ledger` (sesión) | Responde de inmediato | Si hay escrituras en curso de la misma sesión o cuenta, espera a que terminen, con tope de 5 s; después responde igual que antes (`200 { revision, state }` o `204`) |
| `PUT /api/v1/ledger` (sesión) | Cuerpo JSON sin comprimir | Acepta además el mismo JSON con `Content-Encoding: gzip`. Sin esa cabecera, igual que antes. gzip ilegible u otra codificación → `400 { error: { code: "invalid_encoding" } }`; el contenido descomprimido supera `CUERPO_MAX.snapshot` (16 MB) → `413 payload_too_large`. Las respuestas no cambian |
| `GET /api/v1/sync/stream` (sesión) | Primer dato: comentario `: connected` | Tras `: connected` y DESPUÉS de suscribir la conexión al hub, si la cuenta tiene libro, un evento `event: hello` con `data: {"revision": N}`, la vigente. Sin libro (usuario nuevo) no se envía. El evento `revision` no cambia |

**API interna nueva:**

```ts
// src/server/writeGate.ts
interface Paso { vincular(userId: string): void; salir(): void }
writeGate.entrar(claveSesion: string): Paso
writeGate.esperar(claveSesion: string, userId: string, maxMs: number): Promise<void>

// src/server/http.ts — ApiOptions gana un campo
gate?: "write" | "read"   // write: consta como escritura en curso · read: espera a las que haya

// src/server/http.ts — ApiOptions gana otro campo
gzip?: boolean            // la ruta acepta el cuerpo con Content-Encoding: gzip
// leerJson(req, max, gzip = false): { raw } | null | "codificacion"

// src/data/serverRepository.ts
const KEEPALIVE_MAX = 60_000   // bytes de cuerpo; el navegador admite 64 KiB por página en envíos keepalive
cuerpoDeGuardado(json: string): Promise<{ body: string | Uint8Array; gzip: boolean; keepalive: boolean }>

// src/server/data/ledgerRepo.ts
loadRevision(ownerId: string): Promise<number | null>   // null = sin libro

// src/domain/ids.ts
withUidTape<T>(cinta: string[], fn: () => T): T
// Dentro de fn, uid() devuelve cinta[i] si existe; si no, genera uno y lo añade.
// nextSeq() no pasa por la cinta: siempre es nuevo.

// src/state/intents.ts
reaplicar(remoto: LedgerState, diario: Intent[]):
  { state: LedgerState; aplicadas: Intent[]; descartadas: { intent: Intent; motivo: Inaplicable }[] }
mismoContenido(a: LedgerState, b: LedgerState): boolean
// Compara nodes, budgets, actuals, movements y cellNotes en forma canónica (claves ordenadas).

// src/data/syncClient.ts — cuarto argumento opcional del constructor
onHello?: (revision: number) => void

// src/state/store.ts — acción nueva
revisionVista(revision: number): void
```

En el store, `persist(state)` se reemplaza por `commit(state, intent)`; los tres puntos que hoy reenvían lo que hay en pantalla sin un cambio nuevo (`persist(get().data)`) usan `reenviar()`, que no añade intención. Las firmas públicas de las acciones del store no cambian.

## Implementation Approach

FR-3606: Una lectura del libro espera al guardado en curso de la misma cuenta
Method: compuerta en memoria. `withApi`, para una ruta con `gate: "write"`, llama `writeGate.entrar(cookie)` en su primera línea —antes de autenticar y de leer el cuerpo, para que la escritura conste desde que llega—, llama `vincular(userId)` al autenticar y `salir()` en su `finally`. Para una ruta con `gate: "read"`, tras autenticar llama `await writeGate.esperar(cookie, userId, 5000)` y después ejecuta el manejador. Las entradas con más de 5 s desde su llegada no cuentan. `esperar` hace `Promise.race` entre «todas las escrituras registradas bajo esa cookie o ese userId terminaron» y un temporizador; si al terminar aparecieron otras nuevas, vuelve a esperar dentro del mismo tope.
I/O: `GET /api/v1/ledger` + escrituras en curso → la misma respuesta de siempre, leída después de que terminen. Sin escrituras en curso: 0 esperas, una consulta a un `Map`.
Failure: la escritura en curso termina en 409, 422, 5xx o se corta → `salir()` corre igual y la lectura responde el estado vigente. La escritura no termina en 5 s → la lectura responde lo que haya. Una subida que se queda colgada (el teléfono pierde señal a mitad del cuerpo; `leerJson` no tiene tope de tiempo) solo retiene lecturas durante los 5 s siguientes a su llegada, no hasta el timeout del proxy. Una petición sin sesión válida con una cookie inventada solo puede hacer esperar a lecturas que lleven esa misma cookie. Las rutas del agente (`/api/agent/v1`) no entran en la compuerta (no-go).

FR-3601: Un cambio rechazado por revisión vieja se vuelve a aplicar solo
Method: diario de intenciones con re-ejecución. Cada acción del store envuelve su guarda y su llamada al dominio en `aplicar(base)`, la ejecuta sobre `get().data` dentro de `withUidTape(cinta, …)` y, si produce estado, llama `commit(estado, intent)`: fija `data`, apunta el snapshot en la cola y añade la intención al diario. El drenador, al enviar un snapshot, anota `enVuelo = diario.length`; con un 200 quita esas del diario y limpia `inciertos`. Con un 409 corre `reaplicarTrasConflicto()`, que reutiliza la lectura vigente (`cargar`, con un modo nuevo `"reaplicar"` que conserva su manejo de sesión olvidada, 204 y cuerpo ilegible) y, con el remoto en la mano: (1) resuelve las inciertas (ver abajo); (2) `seedSeqFrom(remoto)`; (3) `reaplicar(remoto, diario)`; (4) `repo.adopt(revisión)`, `set({ data })`, diario = aplicadas, `reserveUndo = null` y se retira el aviso con «Deshacer» si estaba; (5) la cola queda EXACTAMENTE en el resultado si difiere del remoto, o vacía si es igual —se sobrescribe cualquier snapshot que una edición hecha durante la lectura hubiera dejado, porque esa edición ya está en el diario y por tanto en el resultado (BG-052)—. Todo dentro del drenador: sigue habiendo un solo guardado en vuelo (NFR-3606). Un contador por vuelta del drenador limita a 3 los 409 seguidos.
Inciertas: cuando un guardado falla por red (rama vigente `sinGuardar`), las intenciones que llevaba se marcan `incierta` y su snapshot se apunta en `inciertos` junto con cuántas intenciones cubría: pudo haber entrado. Excepción: si la base de ese guardado ya había sido rechazada con un 409 (`baseRechazada`), no pudo entrar y no se marca nada. En el siguiente 409, con el remoto en la mano y antes de reaplicar: (a) si `mismoContenido(remoto, snapshot)` para alguno de los apuntados, ese guardado entró y nadie escribió después → sus intenciones se dan por hechas y salen del diario sin re-ejecutarse, sin aviso; las posteriores no pudieron entrar (llevaban la misma base) y se reaplican. (b) Si ninguno coincide, otra sesión escribió además, y se decide intención por intención: la que CREÓ algo (su cinta de ids no está vacía) se reconoce por esos ids —si alguno está en el remoto, entró y no se repite; si ninguno está, no entró y se reaplica—; la que no crea nada fija un valor (renombrar, ícono, mover, presupuesto, editar o borrar por id) y repetirla da el mismo resultado, así que se reaplica. En el caso (b) se muestra una vez el aviso de conflicto vigente, porque no hay certeza completa de qué quedó. Una intención que añade algo nunca se re-ejecuta sobre un remoto que ya lo contiene: es lo que evita duplicar un movimiento o un retiro planeado. Corrección del 22-dic-2026, en la construcción: la primera redacción descartaba toda intención dudosa en el caso (b); contradecía TC-CNP-011e (un renombre cuyo guardado falló por red debe sobrevivir a un `hydrate()`) y tiraba cambios que con seguridad no habían entrado. Costo aceptado de la regla nueva: si un valor fijado sí entró y la otra sesión lo cambió después, repetirlo lo vuelve a poner —«mismo dato, gana el último»— y el aviso lo dice.
I/O: 409 + diario de n intenciones → 1 GET + 1 PUT; en pantalla, el estado remoto con los cambios encima. Sin aviso si no hubo descartes.
Failure: al cuarto 409 seguido → `soltarPendiente()` y `convergerTrasConflicto()` vigente (aviso de conflicto). Si la LECTURA de la reaplicación falla por red o 5xx, es un fallo de red como cualquier otro: no se adopta nada, el diario y la pantalla se conservan, `sinGuardar = true` y aviso de red vigente —no el de conflicto (AC-3601d)—; el siguiente guardado recibe otro 409 y vuelve a intentarlo. El estado de BG-088 (aviso fijo de conflicto con recarga debida) queda solo para cuando no hay diario que conservar. Fallo de red en el PUT de la reaplicación → la misma rama de red, y esas intenciones pasan a inciertas. Remoto 204 → la rama `"vacio"` vigente (se siembra). Sesión caducada o cambiada durante la lectura → no se toca nada (`sesionEpoca`). `hydrate()` sobre una app ya hidratada con diario no vacío no adopta el remoto encima: reaplica por la misma rutina.

FR-3602: La reaplicación conserva lo que escribió la otra sesión
Method: consecuencia de plegar sobre el remoto: el punto de partida de `reaplicar` es el estado que devolvió el servidor, y cada intención vuelve a ejecutar la función del dominio con sus argumentos originales, que solo modifica lo que esa operación toca. Registrar un movimiento suma sobre el ejecutado que ya hubiera (50.000 + 30.000 = 80.000); fijar un presupuesto escribe el valor pedido (700.000), no una diferencia. Ningún campo del estado local previo se copia al resultado. Caso decidido aquí: teclear el ejecutado de una celda (`adjustCell`) fija el total; si la otra sesión registró 50.000 en esa celda y esta, atrasada, teclea 30.000, la celda queda en 30.000 con un ajuste de −20.000 y el movimiento de la otra sesión sigue en la lista. Es «mismo dato, gana el último» (FR-3602), no una escritura ajena borrada.
I/O: `reaplicar(remoto, diario)` → estado = remoto ∘ intención₁ ∘ … ∘ intenciónₙ.
Failure: si una intención sale inaplicable se salta y las siguientes se ejecutan sobre el estado sin ella. Si el servidor rechaza el resultado con 422, rige la rama de rechazo definitivo vigente (FR-3603).

FR-3603: Un cambio que ya no se puede aplicar se descarta y se avisa
Method: una intención sale `{ inaplicable }` en tres casos: `"cerrado"` si alguno de los periodos de su `toca` está cerrado en `base` —lo comprueba `reaplicar` antes de ejecutarla, de forma uniforme, porque 10 de las 19 acciones no tienen hoy guarda de cierre propia y el dominio no conoce el cierre—, o si la guarda de estructura vigente (`structureChangeTouchesClosed`, BG-095) rechaza; `"ausente"` si el elemento que toca (nodo, movimiento, celda) no existe en `base`; `"regla"` si la función del dominio devuelve `rejected`. Que el resultado sea igual a `base` porque la otra sesión ya dejó ese mismo valor NO es inaplicable: cuenta como aplicada. Tras reaplicar, si hay descartadas se muestra un aviso, una sola vez: el de conflicto vigente (`CONFLICTO`) si alguna es `"ausente"` o `"regla"`; si todas son `"cerrado"`, el de mes cerrado vigente.
I/O: diario con k inaplicables → k descartadas, n−k guardadas, 1 aviso.
Failure: un 422 definitivo sobre el PUT de la reaplicación (mes cerrado, celda descuadrada, fecha fuera de periodo, regla de dominio) sigue por las ramas vigentes del drenador: vacía cola y diario, converge y muestra el aviso propio; 0 reintentos (NFR-3603). Una intención nunca crea un elemento que `base` no tiene salvo que la operación original fuera una creación.

FR-3604: Cerrar o reabrir el mes desde una página atrasada se reintenta solo
Method: reintento condicionado al objetivo. `closeMonth` anota, antes de pedir, `objetivo = nextClosable(data, nowFor(data), periodsFor(data, horizon, nowFor(data)))` —la misma expresión con la que `useClosureStatus` rotula el botón; `closureFor` NO sirve, solo da la frontera— y `frontera = closureFor(data).closedThrough`. `reopenMonth` anota `objetivo = nextReopenable(data.closure)`. Ante `revision_conflict`, dentro del mismo `exclusive`: carga el estado vigente (con diario no vacío, por la rutina de reaplicación), recalcula las dos cosas sobre el estado nuevo y repite la llamada solo si el objetivo es el mismo periodo Y la frontera no se movió; hasta 3 reintentos. Tras un 200, en el primer intento o en un reintento, comprueba que `res.closure.closedThrough` sea el objetivo (en la reapertura, que el objetivo haya quedado abierto).
I/O: clic confirmado + 409 → 1 GET + 1 POST o DELETE; el aviso de éxito vigente («Julio 2026 cerrado.»).
Failure: el objetivo o la frontera cambiaron (otra sesión cerró ese mes, declaró otro inicio o cambió a ciclos) → no reintenta; si la frontera vigente ya incluye el mes pedido, aviso «{Mes} ya estaba cerrado.» (en la reapertura, «{Mes} ya estaba abierto.»); en otro caso, el aviso de conflicto vigente. El servidor decide qué mes cierra con solo `baseRevision` y con su propio reloj (`serverToday`), por eso la doble comprobación es obligatoria: sin ella el reintento cerraría un mes que nadie confirmó (y agravaría BG-100). Si aun así el 200 trae un mes distinto del objetivo, el aviso nombra el mes que el servidor cerró —como hoy— y no se reintenta nada más. Tercer 409 → aviso de conflicto. La carga falla → aviso de red.

FR-3605 (SHOULD): Una página que cargó atrasada se pone al día sola
Method: evento propio. La ruta SSE, DESPUÉS de suscribir la conexión al hub (para no perder una escritura que entre en medio), consulta `loadRevision(userId)` y, si hay libro, emite `event: hello` con esa revisión. `SyncClient` lo entrega por `onHello`; `LoginGate` lo conecta a `revisionVista(n)` del store. `revisionVista` guarda el mayor valor visto; si la app ya hidrató y `n > repo.currentRevision`, llama `resync()` (la vía vigente, `si-no-cambio`); si `n` es igual o menor, no hace nada. Si la app aún no ha hidratado (el `hello` puede llegar antes que la respuesta de `hydrate()`, que arrancan juntos), no hace nada en el momento y `hydrate()`, al terminar, compara la revisión que cargó con el mayor valor visto y hace un `resync()` si quedó por debajo.
I/O: conexión SSE → `: connected` + `event: hello`. Página al día → 0 lecturas adicionales del libro (AC-3605b); página atrasada → 1.
Failure: `loadRevision` falla → no se envía el evento y el stream sigue; rigen FR-3606 y FR-3601. En una reconexión el `open` ya dispara la puesta al día vigente (`onResyncNeeded`); el `hello` que llega después encuentra la revisión al día y no añade otra lectura.

FR-3607: Un guardado que ya salió sobrevive a la recarga o al cierre de la página
Method: `ServerRepository.save` arma el JSON como hoy y lo pasa por `cuerpoDeGuardado`: (1) si sus bytes en UTF-8 son `KEEPALIVE_MAX` (60.000) o menos, sale tal cual, como cadena, con `keepalive: true` —el caso de los libros chicos y de todas las pruebas vigentes, que leen el cuerpo como texto—; (2) si pesa más y el navegador tiene `CompressionStream`, se comprime con gzip y sale como `Uint8Array` con `content-encoding: gzip`; lleva `keepalive: true` solo si el resultado pesa `KEEPALIVE_MAX` o menos; (3) si pesa más y no hay `CompressionStream`, o la compresión falla, sale sin comprimir y sin `keepalive`, como hoy. `keepalive` nunca se pide para un cuerpo mayor que el tope: el navegador rechazaría el envío con un error de red. Solo cambia `save`; el cierre, el inicio y los ciclos envían cuerpos de menos de 1 KB y no se tocan. En el servidor, `PUT /api/v1/ledger` declara `gzip: true`; `leerJson`, si la petición trae `content-encoding: gzip` y la ruta lo declara, lee los bytes comprimidos con el mismo tope de siempre (`max`) y los descomprime con `zlib.gunzip(buf, { maxOutputLength: max })`, que deja de descomprimir al cruzar el tope; después sigue el camino vigente (`JSON.parse` → Zod → manejador). La compuerta de FR-3606 ya cuenta la escritura desde que llega, así que la lectura de la página nueva espera también a un guardado que el navegador termina de enviar en segundo plano.
I/O: clic + descarga inmediata de la página → el servidor recibe el PUT completo y responde 200 aunque nadie lea la respuesta. Cuerpo de 200 KB → envío gzip de 64 KB o menos → el libro guardado es idéntico al enviado.
Failure: gzip ilegible, o `content-encoding` distinto de `gzip` e `identity` en esta ruta → 400 `invalid_encoding`, sin tocar el libro. Descomprimido mayor que el tope → 413, sin tocar el libro. `content-encoding: gzip` en una ruta que no lo declara → se lee como hoy y cae en el 422 vigente. Si el mismo guardado llega dos veces —pasa en cada descarga de página con un guardado en vuelo: la página que se va lo reenvía por su vía de reconexión vigente (BG-001 de la feature)—, el segundo trae la revisión base ya superada y recibe el 409 vigente: se aplica una vez. Ese 409 lo recibe, si acaso, una página que ya se está descargando; con FR-3601 construido, sus intenciones están marcadas inciertas (su envío «falló» por red) y la regla de inciertas las da por confirmadas sin re-ejecutarlas. Límites que el diseño no cubre y declara: un guardado que aún no salió —el que espera en la cola detrás de otro en vuelo, o el que todavía se está comprimiendo, unos milisegundos— se pierde si la página se descarga en ese instante, igual que hoy; y la respuesta de un guardado que sobrevivió a su página no la lee nadie, así que la página nueva depende de FR-3606 para arrancar con él.

## Security Design

NFR-3608 es un requisito activo desde que el servidor acepta cuerpos comprimidos (FR-3607). Frontera de confianza: el navegador del usuario → `withApi`; todo cuerpo, comprimido o no, es entrada no confiable hasta pasar Zod.

- **NFR-3608 — bomba de descompresión.** Mitigación: dos topes sobre el mismo `max` de la ruta (`CUERPO_MAX.snapshot`): los bytes comprimidos se cuentan al leer, como hoy, y la salida de `gunzip` se corta con `maxOutputLength`; al cruzarlo la descompresión se detiene y la respuesta es 413. El servidor nunca tiene en memoria más de `max` bytes comprimidos más `max` descomprimidos por petición, lo mismo que ya admite para un cuerpo sin comprimir de ese tamaño, por dos.
- **NFR-3608 — mismos controles.** `withApi` comprueba origen y sesión ANTES de leer el cuerpo: un cuerpo comprimido sin sesión recibe 401 y con origen ajeno 403 sin descomprimirse. Lo descomprimido pasa por el mismo `safeParse` y las mismas reglas del dominio: no hay camino que evite la validación.
- **NFR-3608 — superficie.** La descompresión es opt-in por ruta (`gzip: true`) y solo la declara `PUT /api/v1/ledger`. Solo gzip; ninguna otra codificación ni codificaciones encadenadas.

Lo que el diseño cuida además:


- **Aislamiento por cuenta.** `esperar` solo mira las claves de la propia petición (su cookie y su `userId` ya autenticado). Una escritura de otra cuenta no hace esperar (AC-3606d). El evento inicial del SSE sale después de `getSessionUser` y solo lleva un número de revisión.
- **Abuso de la compuerta.** Una escritura lenta a propósito retiene las lecturas de su propia sesión o cuenta como máximo 5 s. Una cookie inventada no afecta a nadie más. Las entradas se liberan en `finally`, también si el cliente corta la conexión: no se acumulan.
- **Cliente.** Las intenciones re-ejecutan funciones del dominio con argumentos que el usuario ya introdujo y que el servidor vuelve a validar entero en el PUT (Zod y reglas de dominio).

## Performance & Scalability

- Lectura sin escrituras en curso: dos búsquedas en `Map`, sin `await`. Con escritura en curso: espera lo que dure esa escritura (decenas de ms en condiciones normales), tope 5 s.
- Reaplicación: 1 GET + 1 PUT adicionales por conflicto, hasta 3 veces. `reaplicar` es lineal en el número de intenciones sin confirmar, que en uso normal es 1 a 3.
- Diario: se vacía con cada 200. Con la red caída crece una entrada por cambio del usuario; no se acota porque el snapshot sigue siendo la fuente de lo que se envía y el diario solo se recorre ante un 409.
- SSE: una consulta `SELECT revision` adicional por conexión.
- Guardado: sin cambio para cuerpos de 60 KB o menos. Por encima, una compresión gzip en el navegador antes de enviar y una descompresión en el servidor; el envío baja de tamaño en la misma proporción. La proporción real sobre un libro se mide en la construcción (estimada en 5 a 10 veces).
- Escala: compuerta y `syncHub` son por proceso. El despliegue es de una instancia (TRF-01 de backend); con varias, la compuerta dejaría de cubrir lecturas servidas por otra instancia y el sistema volvería al comportamiento de FR-3601.

## Deployment Architecture

Modelo: **contenedor**, sin cambios. La misma imagen Docker (`next start`) detrás de Nginx en Ultron, una instancia, PostgreSQL aparte. Sin migraciones, sin variables de entorno nuevas, sin cambios en `docker-compose` ni en los workflows de CI (NFR-3610). Entornos: dev (`:3100`), UAT y producción, como hoy. El despliegue termina con `scripts/verificar-prod.sh`, sin chequeos nuevos.

## Risk Analysis

ADR-01: Cómo se recupera un cambio rechazado por revisión vieja
Context: el cliente guarda snapshots completos (ADR-06 de backend); tras un 409 su snapshot no se puede enviar sin pisar a la otra sesión.
Option A: diario de intenciones re-ejecutables — cada acción guarda cómo repetirse; ante un 409 se re-ejecutan sobre el estado remoto. Semántica correcta por operación (sumar un movimiento suma, fijar un valor fija); las reglas del dominio deciden si aún aplica. Costo: tocar los 19 puntos del store que guardan un cambio.
Option B: fusión a tres bandas de estados (base, local, remoto) — genérica, sin tocar las acciones. No distingue «fijar 700.000» de «sumar 30.000»: el ejecutado de una celda es a la vez un valor y la suma de sus movimientos, y fusionarlo por campo descuadra la celda o duplica importes.
Option C: operaciones en el servidor (una ruta por tipo de cambio) — conflictos finos sin diario. Excluido por el no-go y por NFR-3605.
Decision: Option A — es la única que cumple AC-3602b y AC-3602c a la vez sin rutas nuevas.
Consequences: `persist(state)` desaparece en favor de `commit(state, intent)`, así que el compilador señala cualquier acción sin migrar. Las guardas previas de cada acción pasan a vivir dentro de `aplicar`. La ventana de «Deshacer» de un retiro (`reserveUndo`) se anula tras una reaplicación y su aviso se retira. Re-ejecutar no es idempotente para lo que AÑADE (registrar un movimiento dos veces lo duplica), así que una intención de ese tipo cuyo guardado pudo haber entrado no se re-ejecuta a ciegas: se confirma por comparación de contenido o por los ids que creó (FR-3601, «Inciertas»).

ADR-02: Dónde se evita la lectura atrasada tras recargar
Context: reaplicar no alcanza si la página se recarga de nuevo a mitad de la cadena 409 → lectura → guardado: la cadena muere con la página. Es el caso de `TC-GMV-124f`.
Option A: compuerta en memoria en `withApi` — la lectura espera a las escrituras en curso. Sin tocar la base ni el contrato; probado 40 de 40. Vale para una instancia.
Option B: bloqueo en PostgreSQL (`pg_advisory_xact_lock` en la escritura, compartido en la lectura) — vale con varias instancias. Solo cubre desde que la transacción empieza, no mientras el servidor autentica y lee el cuerpo, que es justo la ventana observada; añade una ida a la base a cada lectura.
Option C: que el cliente termine el guardado al salir (`keepalive` o `sendBeacon`) — no evita que la página nueva lea antes de que el guardado entre, y `keepalive` limita el cuerpo a 64 KB, menos que un snapshot real.
Decision: Option A — cubre la ventana entera y sigue el patrón de `syncHub`.
Consequences: depende de una sola instancia (TRF-01). Si se pasa a varias, la Option B es el relevo.

ADR-03: Clave de la compuerta
Context: la escritura debe constar antes de autenticar, pero el `userId` solo se conoce después.
Option A: solo `userId`, registrando tras autenticar — simple; deja sin cubrir el tiempo que tarda la autenticación de la escritura.
Option B: doble clave — la cookie de sesión al llegar y el `userId` al autenticar; la lectura espera por ambas.
Decision: Option B — cierra la ventana de la autenticación y cubre también a otra sesión de la misma cuenta. El prototipo del 22-dic-2026 validó exactamente el registro por cookie al llegar; el registro solo tras autenticar no se probó.
Consequences: dos mapas en vez de uno. La cookie se usa como clave opaca en memoria; no se registra ni se escribe en logs.

ADR-04: Identidad de lo creado al reaplicar
Context: crear un grupo o un movimiento genera un id; la pantalla puede estar ya navegando a ese id cuando llega el 409.
Option A: cinta de ids — la re-ejecución reutiliza los `uid()` de la primera vez; `nextSeq()` se pide de nuevo para respetar el orden del remoto (BG-010).
Option B: ids nuevos en cada re-ejecución y redirigir las pantallas abiertas — toca cada pantalla con un id en la URL.
Decision: Option A — un único punto de cambio (`src/domain/ids.ts`).
Consequences: `uid()` consulta una cinta activa; fuera de `withUidTape` se comporta igual que hoy.
ADR-05: Cómo sobrevive un guardado a la descarga de la página
Context: el navegador cancela las peticiones de una página que se recarga, navega o se cierra. Con la compuerta de FR-3606 ya en pie, `TC-CNP-066h` perdía un cambio en 2 de 60 corridas sin ningún 409: el PUT se cortaba antes de llegar completo. `fetch` con `keepalive` evita el corte, con un tope de 64 KiB de cuerpo; el libro de dev, con 34 movimientos, ya ronda la mitad (estimado por filas), y el dueño decidió comprimir (22-dic-2026).
Option A: `keepalive` y gzip solo cuando el cuerpo no cabe — los libros chicos y las pruebas vigentes, que leen el cuerpo del PUT como texto, no cambian; los grandes ganan margen. Costo: el servidor aprende a descomprimir con tope; la compresión del navegador es asíncrona y añade unos milisegundos antes de que el envío salga.
Option B: comprimir siempre — una sola forma de envío, pero obliga a reescribir toda prueba que inspecciona el cuerpo y añade trabajo a cada guardado chico sin ganar nada.
Option C: `navigator.sendBeacon` al descargar la página — mismo tope de tamaño, solo POST y sin cabeceras propias: exigiría una ruta de escritura nueva (NFR-3605).
Option D: avisar al salir con un guardado en curso (`beforeunload`) — cambia la experiencia y el dueño lo dejó fuera (no-go).
Decision: Option A.
Consequences: por encima de 64 KB comprimidos el guardado vuelve al comportamiento de hoy, sin aviso (no-go declarado). El relevo, si el libro llega ahí, es el modelo de escritura por operación, que hoy es no-go. El servidor acepta las dos formas indefinidamente (una pestaña con el código anterior sigue enviando sin comprimir).

Riesgos principales:

1. **Migrar los 19 puntos de guardado del store** rompe un flujo existente. Mitigación: el cambio de firma lo exige el compilador; las suites vigentes de cada feature corren sin tocarse; NFR-3603, NFR-3604 y NFR-3606 con pruebas propias.
2. **Una intención captura algo del estado viejo** (un índice, una lista de periodos) y al re-ejecutarse escribe mal. Mitigación: `aplicar` recibe `base` y recalcula todo a partir de él; pruebas de reaplicación por tipo de acción sobre un remoto distinto del local.
3. **El reintento del cierre cierra otro mes.** Mitigación: comprobación del objetivo (FR-3604) y AC-3604c como prueba negativa.
4. **La compuerta retiene lecturas.** Mitigación: tope de 5 s, liberación en `finally`, prueba con una escritura que nunca termina.
5. **El orden de llegada no es el de envío** (la lectura de la página nueva llega antes que la escritura de la vieja). La compuerta no lo cubre; queda FR-3601, que funciona salvo que la página se recargue otra vez a mitad. Se acepta.

6. **Un guardado que entró pero cuya respuesta se perdió** se re-ejecutaría encima de sí mismo. Mitigación: regla de inciertas (confirmar por contenido o descartar avisando); pruebas con respuesta perdida para movimiento, retiro planeado, nodo creado y borrado.
7. **Diario y cola desincronizados** por las puertas que hoy sueltan la cola. Mitigación: un único `soltarPendiente()` y el invariante de la sección Data Model; prueba por cada puerta (salir y entrar con otra cuenta, cambio de modo de periodo, rechazo definitivo, navegación con `hydrate()`).
8. **Un cuerpo comprimido agota la memoria del servidor.** Mitigación: tope de salida en la descompresión y tope de entrada vigente (Security Design); prueba con un cuerpo de pocos KB que se expande por encima del máximo.
9. **Un proxy delante de la app altera o rechaza un cuerpo de petición con `Content-Encoding`.** Mitigación: se comprueba en dev y en UAT con un guardado de más de 60 KB antes de ir a producción; solo afecta a libros grandes.

Revisión adversarial independiente del 22-dic-2026: sus hallazgos verificados contra el código están incorporados arriba (inciertas, aviso de red cuando falla la lectura, evento `hello` porque `onRevision` no compara, objetivo del cierre con `nextClosable`, invariante diario–cola, `toca` para el cierre, caducidad de las entradas de la compuerta y alta por ruta).

## Failure Blast Radius

Component: writeGate
Blast radius: si no libera una entrada, las lecturas del libro de esa cuenta tardan 5 s cada una hasta que el proceso reinicie; si deja de registrar, se vuelve al comportamiento actual (lectura atrasada posible).
User impact: la app tarda 5 s en abrir, o un cambio hecho justo tras recargar pasa por la reaplicación en vez de entrar directo.
Recovery: tope de 5 s por diseño; reinicio del contenedor limpia el estado en memoria.

Component: diario de intenciones (cliente)
Blast radius: una intención mal re-ejecutada produce un snapshot que el servidor valida entero; si lo acepta, el dato queda mal en esa cuenta.
User impact: un valor inesperado tras un conflicto, o un aviso de conflicto de más.
Recovery: las reglas del servidor rechazan lo incoherente (422, rama definitiva, converge y avisa); el usuario corrige el valor. Sin efecto en otras cuentas.

Component: PostgreSQL
Blast radius: sin cambio respecto a hoy: no se puede leer ni guardar.
User impact: pantalla de error de conexión o aviso de «no se pudo guardar»; el diario conserva lo pendiente mientras la página siga abierta.
Recovery: el siguiente guardado que llegue lleva lo pendiente (NFR-3604).

Component: canal en vivo (SSE)
Blast radius: sin el evento inicial, una página atrasada no se pone al día sola.
User impact: ninguno visible; el siguiente cambio se guarda por FR-3601.
Recovery: `EventSource` reconecta; cada reconexión vuelve a recibir la revisión vigente.

Component: envío del guardado (keepalive y gzip)
Blast radius: si la compresión o la descompresión fallan, los guardados de libros de más de 60 KB se rechazan (400) o salen sin garantía; los libros chicos no pasan por ese camino.
User impact: aviso de «no se pudo guardar» en un libro grande, o un cambio perdido al recargar enseguida, como hoy.
Recovery: sin `CompressionStream` o ante un fallo al comprimir, el cliente envía sin comprimir; el servidor acepta las dos formas.

## Technical Risk Flags

[RISK] La compuerta de escrituras es por proceso
Conflict: FR-3606 requiere que una lectura vea el guardado en curso, pero el registro vive en la memoria de una instancia de Next.js.
Mitigation: el despliegue es de una instancia (misma limitación aceptada para `syncHub`, TRF-01). Con varias instancias FR-3606 se degrada y queda FR-3601. Relevo documentado en ADR-02 (bloqueo en PostgreSQL).
Severity: medium

[RISK] La reaplicación muere si la página se descarga a mitad
Conflict: FR-3601 requiere completar 409 → lectura → guardado, pero el navegador cancela las peticiones de una página que se recarga o se cierra.
Mitigation: FR-3606 elimina el 409 en el caso de recargar la propia página. Queda sin cubrir: conflicto real entre dos dispositivos seguido de cerrar la pestaña en menos de lo que tardan dos peticiones. Se acepta; es el mismo límite que tiene hoy cualquier guardado en vuelo.
Severity: low

[RISK] Migración de todas las acciones que guardan en un store con mucha historia de defectos
Conflict: NFR-3603, NFR-3604 y NFR-3606 exigen que rechazos definitivos, fallos de red y serialización queden intactos, y `src/state/store.ts` acumula arreglos finos sobre esa cola (BL-010, BG-052, BG-055, BG-067, BG-081, BG-088, BG-095).
Mitigation: no se reescribe el drenador: se añade una rama al caso `repo.conflicted` y se cambia la firma de `persist`. Las ramas de 401, 422 y red no se tocan. Pruebas de regresión dedicadas y las suites vigentes sin modificar.
Severity: high

[RISK] `TC-GMV-124f` deja ver peticiones PUT cortadas que la página no registró
Conflict: NFR-3607 mide esa prueba; en las corridas del 22-dic-2026 el servidor registró, además de los cinco PUT esperados, un PUT abortado (`ECONNRESET`, 500) por cada recarga, que la sonda del navegador no vio salir.
Mitigation: no afecta al resultado (la prueba pasa 40 de 40 con la compuerta) y la compuerta libera esas entradas en `finally`. Origen identificado en la construcción (sonda del 22-dic-2026, BG-001 de la feature): al descargarse la página su `fetch` en vuelo falla como fallo de red (`sinGuardar`), el canal en vivo se cierra y su manejador de reconexión (`resync(true)`, rama «hay una edición que el servidor no tiene», BG-081) reenvía el mismo guardado con la misma revisión base. Es comportamiento vigente, no una petición fantasma. Con `keepalive` (FR-3607) el primer envío ya no se corta, así que el reenvío llega segundo, recibe 409 y no se aplica: un `PUT 409` por cada descarga de página con un guardado en vuelo es lo esperado y no indica un cambio perdido. La medida de NFR-3607 es que lleguen todos los guardados esperados (`PUT 200`) y que el cierre no reciba 409.
Severity: low

[RISK] La garantía de FR-3607 se acaba cuando el libro comprimido pasa de 64 KB
Conflict: FR-3607 requiere que el guardado sobreviva a la descarga de la página, pero el navegador solo lo garantiza hasta 64 KiB de cuerpo y cada guardado envía el libro entero, que crece con cada movimiento.
Mitigation: gzip estira el margen (proporción por medir en la construcción). Por encima, el guardado sale como hoy; está declarado en el no-go. No hay aviso cuando un libro cruza el tope: registrar en la construcción el tamaño comprimido del libro de dev para estimar cuánto margen queda.
Severity: medium

[RISK] Un guardado que aún no salió no está cubierto
Conflict: FR-3607 cubre el guardado ya emitido, pero NFR-3606 mantiene un solo guardado en vuelo: un segundo cambio hecho mientras el primero viaja espera en la cola, y un cuerpo grande tarda unos milisegundos en comprimirse antes de salir.
Mitigation: se acepta y se declara; enviar la cola al descargar la página rompería NFR-3606 y produciría un 409. La ventana es la duración de un guardado (decenas de ms en red local).
Severity: low
