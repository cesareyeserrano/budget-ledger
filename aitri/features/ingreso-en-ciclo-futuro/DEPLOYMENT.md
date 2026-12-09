# Deployment — Feature: ingreso-en-ciclo-futuro

Esta feature **no cambia el modelo de despliegue**: es el mismo contenedor Next.js standalone + Postgres de la raíz,
en Ultron detrás de Tailscale. Ver el `DEPLOYMENT.md`, el `Dockerfile` y el `docker-compose.yml` **de la raíz del
proyecto**. No se crea Dockerfile propio.

## Qué cambia en el despliegue

- **Sin migraciones SQL ni conversión de datos.** El periodo de cada movimiento ya se guarda por fila; la feature
  solo cambia la regla que lo valida. Todo periodo válido antes sigue siéndolo, así que ninguna cifra cambia al
  cargar un libro existente (NFR-3507, TC-ICF-119h).
- **Sin variables de entorno nuevas.** No hay `.env.example` propio: las variables son las de la raíz.
- **Sin rutas nuevas.** Cambian dos contratos existentes:
  - la puerta del agente (`/api/agent/v1/movements`) acepta `period` opcional en POST y PATCH, devuelve el código
    `period_not_allowed` y añade `datePeriod` y `openingCycle` a cada movimiento (aditivo; documentado en
    `docs/agent-api.md`);
  - el PATCH del navegador (`/api/v1/movements/:id`) acepta `period` opcional.
- **Festivos de Colombia** calculados en el código (`src/domain/holidays.ts`): sin servicio externo ni tabla que
  mantener.

## Compatibilidad con T-Agent (UAT)

El cliente de T-Agent que ya corre en UAT no manda `period`, así que sigue registrando por la fecha, como hoy. Los dos
campos nuevos de la respuesta son aditivos. Que T-Agent pregunte y mande el ciclo es la parte 3 de BL-097, en el
repositorio de T-Agent.

## Efecto visible al desplegar

- **Registrar un ingreso** (escritorio y teléfono): debajo de la fecha aparece «Cuenta en», con el ciclo de la fecha
  («(su fecha)») y los 12 siguientes; los cerrados salen deshabilitados. Si se elige otro, una línea dice «Fecha … ·
  cuenta en …». Gastos y bolsillos no cambian.
- **Editar un ingreso:** el mismo selector muestra dónde cuenta y deja cambiarlo.
- **La propuesta del ciclo que abre** ahora aparece en los 3 días hábiles antes del corte, más los fines de semana y
  festivos que caigan en medio (con el 21 en lunes festivo, desde el miércoles 16).

## Pasos

```bash
# 1. imagen nueva (en Ultron; ver DEPLOYMENT.md de la raíz)
docker compose up -d --build
# 2. verificación posterior de la raíz
scripts/verificar-prod.sh
```

Si `IMAGE` aparece como `sha256:…` en lugar del nombre, la app sigue corriendo la imagen vieja:
`docker compose up -d --force-recreate app`.

## Comprobación tras desplegar (health checks)

- El healthcheck y `scripts/verificar-prod.sh` de la raíz, sin cambios.
- En la app: abrir «Nuevo movimiento», elegir Ingreso y ver «Cuenta en» con el ciclo actual marcado «(su fecha)».
- En la puerta del agente: `GET /api/agent/v1/movements?period=<ciclo actual>` devuelve los campos `datePeriod` y
  `openingCycle` en cada movimiento.

## Rollback

Volver a la imagen anterior. No hay datos que revertir **salvo** los ingresos que se hayan contado en un ciclo
posterior al de su fecha más allá de la ventana del pago adelantado: con la regla anterior el guardado completo los
rechazaría (`period_mismatch`) y bloquearía todo guardado de esa cuenta. Antes de volver atrás, listarlos y devolverlos
al periodo de su fecha (o al ciclo que abre si caen en la ventana):

```sql
-- candidatos: ingresos con periodo posterior al MES de su fecha. En ciclos (corte 21), una fecha desde el 21
-- ya pertenece al ciclo del mes siguiente: esos no son diferidos. Revisar cada fila contra el calendario.
SELECT id, owner_id, period, date FROM movement
WHERE type = 'income' AND kind IS DISTINCT FROM 'adjustment' AND date IS NOT NULL
  AND period > to_char(date::date, 'YYYY-MM');
```

## Pendiente fuera de esta feature

- Corregir el movimiento de UAT del 20-nov (L078), que se movió a mano al 21: cuando esto esté en UAT, devolverle su
  fecha real y contarlo en el ciclo que abre (cambio de datos, fuera de alcance).
- Parte 3 de BL-097: que T-Agent pregunte y mande `period`.
