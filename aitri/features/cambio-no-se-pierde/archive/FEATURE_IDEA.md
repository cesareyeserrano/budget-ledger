## Feature
Cuando el servidor rechaza un cambio porque la página iba atrasada, la app se pone al día y vuelve a aplicar ese cambio sola, en vez de descartarlo.

## Problem / Why
Si el usuario recarga la página antes de que termine de guardarse su último cambio, el siguiente cambio que haga se pierde.

Mecanismo observado el 22-dic-2026 (prueba TC-GMV-124f, 2-3 fallos de cada 12 con dos workers, y el log del servidor de esas corridas):

- La página recargada lee el libro (`GET /api/v1/ledger`) un instante antes de que el guardado anterior entre, y se queda con una revisión vieja.
- El canal en vivo (`/api/v1/sync/stream`) solo avisa de las escrituras posteriores a la conexión, así que la página no se entera de que va atrasada.
- Su siguiente escritura sale con esa revisión vieja y recibe 409. El cliente converge al servidor y descarta el cambio (`src/state/store.ts`, rama `repo.conflicted`), bajo el supuesto escrito de que «un 409 solo puede venir de OTRA sesión». La propia página anterior del usuario también lo es.
- Lo mismo le pasa al cierre del mes: `POST /api/v1/closure` con revisión vieja recibe 409 y el mes no se cierra.

El mismo descarte ocurre hoy en el conflicto real entre dos dispositivos del mismo usuario (ADR-06 de backend: «last-write-wins informado»): el que llega segundo pierde su cambio aunque no chocara con el del primero.

## Target Users
El único usuario de la cuenta, en teléfono o escritorio, con una o varias pestañas o dispositivos abiertos.

## New Behavior
- El sistema debe, ante un guardado rechazado por revisión vieja, traer el estado vigente del servidor y volver a aplicar sobre él el cambio rechazado, sin intervención del usuario.
- El sistema debe guardar el resultado de esa reaplicación y dejar en pantalla el estado del servidor más el cambio del usuario.
- El sistema debe conservar lo que la otra sesión escribió: la reaplicación nunca pisa una escritura ajena.
- El sistema debe, ante un cierre o una reapertura de mes rechazados por revisión vieja, ponerse al día y reintentar la operación.
- El sistema debe, cuando el cambio ya no se puede reaplicar (por ejemplo, la categoría editada fue borrada en la otra sesión), descartarlo y avisar, como hoy.
- [ASSUMPTION] El sistema debe decirle al cliente la revisión vigente al conectarse al canal en vivo, para que una página atrasada se ponga al día antes de que el usuario toque nada.

## Success Criteria
- Dado que muevo Mercado a Ocio y recargo la página antes de que ese guardado termine, cuando borro la categoría Prueba, entonces Prueba queda borrada en el servidor y Mercado sigue en Ocio.
- Dado el mismo arranque, cuando cierro el mes, entonces el mes queda cerrado.
- Dado que dos dispositivos editan categorías distintas a la vez, cuando el segundo guarda, entonces el servidor conserva los dos cambios.
- [ASSUMPTION] La prueba TC-GMV-124f, sin modificar, pasa 40 de 40 veces con dos workers y sin reintentos.

## Touch Points
MODIFICA:
- `src/state/store.ts` — el drenador de guardados y su rama de conflicto; las acciones que hoy persisten un estado ya calculado.
- `src/data/serverRepository.ts` — `save` y `closure` ante 409.
- `src/app/api/v1/sync/stream/route.ts`, `src/server/sync`, `src/data/syncClient.ts` — evento inicial con la revisión vigente.
- Pantallas que cierran o reabren el mes (`ClosureScreen`, control de cierre de escritorio).
- Regla aprobada: ADR-06 y la línea de fallo de FR-508 en `aitri/features/backend/spec/02_SYSTEM_DESIGN.md` («409 → re-hidratar + aviso»), y el aviso de conflicto de FR-1103 (servidor-fuente-unica).

No añade rutas ni cambia el contrato de las existentes, salvo el evento inicial del canal en vivo.

## Must Not Break (Regression Boundary)
- Una escritura con revisión vieja sigue recibiendo 409 del servidor: nada se pisa en silencio (ADR-06).
- Un cambio hecho en otro dispositivo sigue apareciendo sin recargar en 5 s o menos (FR-511).
- Los rechazos definitivos (mes cerrado, celda descuadrada, fecha fuera de periodo, regla de dominio) siguen descartando el cambio y avisando; no se reintentan.
- Un fallo de red al guardar sigue avisando sin bloquear y sin perder lo que hay en pantalla (FR-1103).
- Ninguna operación usa una ruta de escritura nueva (TC-GMV-124f).
- El orden de los guardados se conserva: uno a la vez, nunca dos en vuelo.

## Out of Scope
- Fusionar dos ediciones del mismo dato: si las dos sesiones cambiaron lo mismo, gana la última en llegar.
- El cambio de modo de periodo y de mes de inicio en Configuración: siguen pidiendo recargar y reintentar ante un conflicto.
- Guardar con la app sin conexión.
- Cambiar el modelo de escritura por snapshot completo.
