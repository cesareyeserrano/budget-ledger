# BUILD_PLAN — cambio-no-se-pierde

Plan generación 2 (22-dic-2026): tras reabrir requisitos para añadir FR-3607. Los epics EP-01 a EP-04 conservan id y contenido; se añade EP-05 y TC-CNP-066h pasa de EP-01 a EP-05, que es el que lo pone en verde. Orden de ejecución: EP-01, EP-05, EP-02, EP-03, EP-04. Archivo de trabajo, no artefacto del pipeline.

## EP-01 — La página recargada arranca al día   [status: done]
  Delivers:    US-3606
  FRs:         FR-3606 (+ NFR-3601, NFR-3605 lado servidor)
  Makes pass:  TC-CNP-060h, TC-CNP-061e, TC-CNP-062f, TC-CNP-063f, TC-CNP-064e, TC-CNP-065e, TC-CNP-070h, TC-CNP-071f, TC-CNP-072f, TC-CNP-073e, TC-CNP-112f
  Build steps: skeleton (writeGate) → integrations (withApi + rutas) → hardening (tope, caducidad, cortes)
  Why here:    es lo que arregla el escenario recargar-y-editar y no depende de nada más; ya validado con prototipo.

## EP-02 — La página atrasada se pone al día sola   [status: done]
  Delivers:    US-3605
  FRs:         FR-3605 (+ NFR-3602)
  Makes pass:  TC-CNP-050h, TC-CNP-051h, TC-CNP-052e, TC-CNP-053e, TC-CNP-054f, TC-CNP-080h, TC-CNP-081e, TC-CNP-082f
  Build steps: skeleton (evento hello) → integrations (SyncClient, LoginGate, revisionVista) → hardening (carrera con hydrate)
  Why here:    pequeño y aislado; deja el canal en vivo listo antes de tocar la cola de guardado.

## EP-03 — Un cambio rechazado se vuelve a aplicar   [status: done]
  Delivers:    US-3601, US-3602, US-3603
  FRs:         FR-3601, FR-3602, FR-3603 (+ NFR-3603, NFR-3604, NFR-3605, NFR-3606)
  Makes pass:  TC-CNP-001h, TC-CNP-002h, TC-CNP-003e, TC-CNP-004f, TC-CNP-005f, TC-CNP-006e, TC-CNP-007e, TC-CNP-008e, TC-CNP-009f, TC-CNP-010f, TC-CNP-011e, TC-CNP-020h, TC-CNP-021e, TC-CNP-022e, TC-CNP-023f, TC-CNP-024e, TC-CNP-030h, TC-CNP-031e, TC-CNP-032f, TC-CNP-033f, TC-CNP-034f, TC-CNP-035f, TC-CNP-036e, TC-CNP-037f, TC-CNP-090h, TC-CNP-091e, TC-CNP-092f, TC-CNP-100h, TC-CNP-101e, TC-CNP-102f, TC-CNP-110h, TC-CNP-120h, TC-CNP-121e
  Build steps: skeleton (intents.ts, cinta de ids) → integrations (commit en las 19 acciones, rama 409 del drenador) → hardening (inciertas, puertas que sueltan la cola, límite de reintentos)
  Why here:    la parte de más riesgo; va con el servidor ya estable. Obliga a actualizar las pruebas vigentes que afirman «409 → descartar» (bg-052, bg-055, bg-088, bg-095 y similares): se listan y se justifican una a una en el reporte.

## EP-04 — Cerrar y reabrir el mes desde una página atrasada   [status: done]
  Delivers:    US-3604
  FRs:         FR-3604 (+ NFR-3606, NFR-3607)
  Makes pass:  TC-CNP-040h, TC-CNP-041e, TC-CNP-042f, TC-CNP-043f, TC-CNP-044f, TC-CNP-045h, TC-CNP-111e, TC-CNP-122f, TC-CNP-130h, TC-CNP-131e, TC-CNP-132f
  Build steps: skeleton (objetivo + reintento) → integrations (reaplicación dentro de exclusive) → hardening (comprobación tras el 200, evidencia manual de NFR-3607)
  Why here:    reutiliza la rutina de reaplicación de EP-03; cierra con la medición 40 de 40.

## EP-05 — El guardado que ya salió sobrevive a la recarga   [status: done]
  Delivers:    US-3607
  FRs:         FR-3607 (+ NFR-3608; la parte automática de NFR-3607 queda en EP-04)
  Makes pass:  TC-CNP-066h, TC-CNP-140h, TC-CNP-141h, TC-CNP-142e, TC-CNP-143e, TC-CNP-144h, TC-CNP-145e, TC-CNP-146f, TC-CNP-147f, TC-CNP-148f, TC-CNP-149e, TC-CNP-150h, TC-CNP-151e, TC-CNP-152f, TC-CNP-153h
  Build steps: skeleton (keepalive en save) → integrations (gzip en cliente, descompresión con tope en leerJson) → hardening (corrupto, bomba, rutas que no lo declaran)
  Why here:    sin esto EP-01 no cierra su prueba de navegador; es independiente del store.
  Manual pendiente (se registra en EP-04 con el resto de NFR-3607): TC-CNP-133h.

## Investigado durante la construcción
- El PUT repetido en cada recarga (antes «PUT abortado que la sonda no vio salir»): es el reenvío de `resync(true)` de la página que se descarga (rama `sinGuardar`, BG-081). Comprobado con una sonda temporal que marcó el segundo envío. BG-001 de la feature cerrado como «no es defecto»; el diseño lo documenta.

## Bitácora
- 22-dic-2026 · EP-01: código hecho (src/server/writeGate.ts, gate en withApi y en las 9 rutas). En verde: TC-CNP-062f, 064e (unit, 2/2); 060h, 061e, 063f, 065e, 070h, 071f, 072f, 073e (backend, 8/8; 060h cae si se quita `gate: "read"`); 112f (e2e, 10/10). typecheck y lint limpios. TC-GMV-124f sin modificar: 40/40 con 2 workers, 0 respuestas 409.
- 22-dic-2026 · EP-01 NO está done: TC-CNP-066h pasa 58 de 60. Los 2 fallos no son conflictos (0 respuestas 409): la recarga corta el PUT antes de que llegue y ese cambio se pierde. Pendiente de decisión del dueño (backlog de la feature). Bug BG-001 de la feature: el guardado interrumpido llega dos veces al servidor.
- 22-dic-2026 · El dueño eligió «que el guardado sobreviva a la recarga» y «comprimir el guardado». Requisitos, diseño y pruebas reabiertos y re-aprobados con FR-3607 (NFR-3608 pasa a requisito activo de seguridad).
- 22-dic-2026 · EP-05 done. Código: `cuerpoDeGuardado` y `keepalive` en src/data/serverRepository.ts; `gzip` en `leerJson`/`withApi` (src/server/http.ts) y en PUT /api/v1/ledger. En verde: unit 141h, 142e, 143e, 149e y 153h (5/5); backend 144h–148f, 150h–152f junto con los 8 de la compuerta (16/16); e2e 066h ×60 y 140h ×60 con 2 workers y 0 reintentos: 120 passed, PUT 200 = 420 (exacto), PUT 500 = 0. Suite app completa: 150 archivos, 1416 pruebas en verde; typecheck y lint limpios.
- 22-dic-2026 · EP-01 done (su único rojo era 066h). TC-GMV-124f sin modificar ×40, 2 workers: 40 passed, PUT 200 = 280 (exacto), 0 respuestas 409 del cierre, 80 PUT 409 (el reenvío esperado, uno por recarga con guardado en vuelo).
- 22-dic-2026 · Medido sobre el libro de dev (40 nodos, 34 movimientos): el guardado pesa 27.289 bytes en claro y 5.680 con gzip (4,8 veces). El envío en claro deja de caber hacia 2,2 veces ese tamaño; comprimido, hacia 10 veces.
- 22-dic-2026 · EP-02 done. Código: `loadRevision` (src/server/data/ledgerRepo.ts), evento `hello` en src/app/api/v1/sync/stream/route.ts, `onHello` en src/data/syncClient.ts, `revisionVista` en src/state/store.ts y su conexión en src/components/auth/LoginGate.tsx. En verde: backend 050h, 054f, 081e, 082f (4/4); integración 051h, 052e, 053e (3/3); e2e 080h ×6 con 2 workers (6 passed). Suite app completa: 151 archivos, 1419 pruebas. Suite backend completa: 701 de 702; la que cae es TC-REC-216h (recuperar-acceso), por dos avisos nuevos de `npm audit` (better-auth, parse5 vía jsdom) ajenos a la feature: bug BG-112 de la raíz.
- 22-dic-2026 · EP-03 done. Código: `withUidTape` (src/domain/ids.ts), src/state/intents.ts (nuevo: `reaplicar`, `mismoContenido`, `idsDe`), y en src/state/store.ts el diario, `commit`/`reenviar` en lugar de `persist` (19 acciones migradas), `soltarPendiente`, `reaplicarTrasConflicto` y la rama 409 del drenador. En verde: unit 006e, 008e, 024e, 036e, 037f (5/5); integración 001h, 003e, 004f, 005f, 007e, 009f, 010f, 011e, 021e, 022e, 023f, 030h–035f, 090h–092f, 100h–102f, 120h, 121e (25/25); e2e 002h, 020h, 110h junto con el resto del archivo ×3 con 2 workers (21 passed). Suite app completa: 154 archivos, 1449 pruebas; typecheck y lint limpios. Backend: TC-CNP-144h comprueba además, contra Postgres, que `mismoContenido` reconoce un guardado tras el viaje real por la base.
- 22-dic-2026 · Pruebas vigentes reescritas al contrato nuevo (afirmaban «409 → descartar y avisar» para un cambio que ahora se reaplica): bg-088-conflicto-con-recarga-fallida (11 casos; la recarga debida queda para apertura y cierre, sin tocar), bg-052-resync-en-vuelo (3), servidor-fuente-unica TC-SFU-203h y TC-SFU-203f (la otra sesión escribe otro mes; el mismo dato lo cubre TC-CNP-022e), write-serialization (1). En todas se conserva la aserción de que lo del otro dispositivo no se pisa. El texto de TC-SFU-203h en el plan de pruebas de servidor-fuente-unica dice «converge» y sigue siendo cierto; su resultado esperado ya no incluye el aviso.
- 22-dic-2026 · Corrección de diseño absorbida por el pipeline (fases 2 y 3 re-aprobadas): la regla de «inciertas» pasa de «descartar toda intención dudosa» a «confirmar por contenido o por los ids creados; lo que solo fija un valor se repite; aviso si otra sesión escribió además». Motivo: la primera redacción contradecía TC-CNP-011e. Tres casos ajustaron sus datos de ejemplo (021e y 033f usan Arriendo, celda sin movimientos; 030h y 031e usan Cine, que no tiene cifras).
- 22-dic-2026 · EP-04 done. Código: reintento condicionado en `closeMonth` y `reopenMonth` (objetivo con `nextClosable` / `nextReopenable` más la frontera), `alDiaTrasConflicto`, y `convergerTrasConflicto("si-falla")`. En verde: integración 040h, 041e, 042f, 043f, 044f, 111e, 122f (7/7); e2e 045h con el resto del archivo ×3 (24 passed). Manuales de NFR-3607, con la salida resumida en aitri/features/cambio-no-se-pierde/evidence/: 130h (40 passed, 280 PUT 200, 0 cierres 409), 131e (40 passed con 1 worker), 133h (60 passed, 240 PUT 200), 132f (código anterior, da39c2e: 3 failed, 37 passed, 279 PUT 200, 2 cierres 409: la medición discrimina). Pendiente de registrarlos con `tc verify` tras el verify-run.
- 22-dic-2026 · Estado al cerrar los cinco epics: suite app 155 archivos, 1456 pruebas en verde; suite backend 701 de 702 (cae TC-REC-216h por BG-112 de la raíz, ajeno); typecheck y lint limpios. Sin commit: el dueño no lo ha pedido, y `verify-run` va después del commit.
- 22-dic-2026 · Revisión adversarial independiente (tres revisores: servidor, acciones, cola). Corregido con prueba de regresión en tests/integration/cnp-revision-adversarial.test.ts (8 casos, sin id de TC: endurecen 032f, 034f y 042f): retiro planeado sin nota que se duplicaba tras un guardado dudoso (`aditiva`); `editMovement` que movía un movimiento a un mes cerrado por la otra sesión; fecha de ajuste y de retiro fuera de su ciclo al reaplicar sobre otro calendario; poner en cero una hoja convertida en padre, que se daba por hecha en silencio; «Cerrar julio» con un guardado en vuelo que cerraba agosto (el objetivo se toma ahora en el clic y se comprueba antes del primer POST); lo tecleado durante la lectura del reintento del cierre, que se perdía sin aviso; `baseRechazada` que quedaba puesta tras `hydrate` y permitía duplicar; el aviso de descarte tapado por el del cierre. Endurecido sin caso propio: reloj monótono y clave de cookies ordenada en la compuerta, reintento sin comprimir si el servidor rechaza el cuerpo gzip, y una intención que lanza se descarta en vez de atascar la cola. No tocado y declarado: crear y corregir en la misma tanda puede descartarse entero; la ventana de «Deshacer» de un retiro se pierde tras una reaplicación; `applyPeriodMode` y la apertura siguen descartando lo pendiente, como antes.
- 22-dic-2026 · Tras las correcciones: suite app 156 archivos, 1464 pruebas; backend de la feature 20/20; typecheck y lint limpios. Suite completa de navegador (antes de las correcciones): 807 passed, 1 failed. El rojo es TC-GMV-123f (gestion-movil), determinista: tras un guardado fallido, recargar la página ahora SÍ deja el cambio guardado si el servidor ya responde (el reintento de la página que se va sobrevive con keepalive); la prueba afirma que no queda. Pendiente de decisión del dueño.

