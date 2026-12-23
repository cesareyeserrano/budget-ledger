# Deployment — Feature: cambio-no-se-pierde

Esta feature **no cambia el modelo de despliegue**: es el mismo contenedor Next.js standalone + Postgres de la raíz,
en Ultron. Ver el `DEPLOYMENT.md`, el `Dockerfile` y el `docker-compose.yml` **de la raíz del proyecto**. No se crea
Dockerfile propio.

## Qué cambia en el despliegue

- **Sin migraciones SQL ni conversión de datos.** Nada se guarda distinto en la base.
- **Sin variables de entorno nuevas.** No hay `.env.example` propio: las variables son las de la raíz.
- **Sin rutas nuevas.** Cambian contratos existentes, de forma compatible:
  - `PUT /api/v1/ledger` acepta además un cuerpo con `Content-Encoding: gzip`. Se descomprime con el mismo tope de
    tamaño que un cuerpo normal (pasarlo → 413), un gzip roto es 400 `invalid_encoding`, y pasa por la misma
    sesión, origen y validación (NFR-3608). Un cliente viejo que manda JSON plano sigue funcionando.
  - `GET /api/v1/ledger` espera hasta 5 s a que termine un guardado en curso de la misma sesión antes de leer
    (FR-3606). La espera vive en la memoria del proceso: sirve porque hay **una sola instancia**. Si algún día hay
    varias réplicas, esta garantía no cruza entre ellas.
  - El flujo de sincronización (`/api/v1/sync/stream`) manda al conectarse un evento `hello` con la revisión
    actual. Un cliente que no lo conoce lo ignora.
- **Proxy (Nginx):** debe dejar pasar `Content-Encoding: gzip` en el cuerpo de la petición sin tocarlo. Es el
  comportamiento por defecto de Nginx como proxy; no hay que cambiar su configuración.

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
- En la app: editar una cifra y recargar enseguida; la cifra queda guardada.
- **Antes de producción, en dev y en UAT:** un guardado con un libro grande (cuerpo de más de 60.000 bytes). Es el
  único camino que se comprime y no se ha visto pasar por el proxy real. En la pestaña de red, el `PUT` debe llevar
  `Content-Encoding: gzip` y responder 200.

## Rollback

Volver a la imagen anterior. No hay datos que revertir: la feature no cambia qué se guarda ni cómo. Con la imagen
anterior vuelve el comportamiento viejo: un cambio rechazado por revisión vieja se descarta con aviso.
