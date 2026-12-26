# Embalses de Extremadura 1.2.0

**Resiliencia total en la actualización semanal con respaldo oficial directo del MITECO (`BD-Embalses.zip`), cron de rescate en GitHub Actions, auto-actualización PWA sin F5, nuevos dominios en la red de proyectos y boletín del 22 de diciembre de 2026.**

Versión de producción de **Embalses de Extremadura**, disponible en `https://embalses.antoniohorrillo.com/`.

---

## Cambios en esta versión

### 1. Doble Fuente con Respaldo Oficial Directo del MITECO ([`scripts/fetch-data.mjs`](../scripts/fetch-data.mjs) y [`src/types.ts`](../src/types.ts))
- **Respaldo automático `BD-Embalses.zip` (`BD-Embalses.mdb`):** Ante caídas (`HTTP 500`) o retrasos en `MapasDeEmbalses.es`, el script descarga directamente el archivo histórico oficial del Boletín Hidrológico Semanal del MITECO, descomprime el `.mdb` en memoria con `node:zlib` y lee la serie mediante `mdb-reader` (sin dependencias nativas).
- **Cruce exacto y protección contra regresiones:** Emparejamiento verificado de los 42 embalses monitorizados de Badajoz y Cáceres (incluidos los alias `García de Sola` y `Los Molinos`) y bloqueo si una fuente devuelve una fecha anterior al snapshot vigente.
- **Nuevos flags CLI y manifiesto de versión:** Soporte `--fail-on-error`, `--skip-if-current`, `--dry-run` y `--source=miteco|api`, y generación de [`public/datos/version.json`](../public/datos/version.json).

### 2. Workflow Blindado con Cron de Rescate Semanal ([`.github/workflows/deploy.yml`](../.github/workflows/deploy.yml))
- **Cron principal + cron de rescate:** Mantiene la actualización principal de los martes (`35 20 * * 2`) y añade un cron de rescate los **miércoles a las 09:15 UTC** (`15 9 * * 3`).
- **Validación de producción (`check_bulletin`):** Consulta `/datos/version.json` en `https://embalses.antoniohorrillo.com/datos/version.json`; si el boletín semanal ya está publicado, omite compilación y despliegue en ~2 segundos.
- **Protección de despliegue (`--fail-on-error`):** En `schedule` y `workflow_dispatch`, un fallo en todas las fuentes aborta el workflow para nunca sobrescribir GitHub Pages con un snapshot obsoleto.

### 3. Service Worker *Network-First* y Auto-actualización PWA sin F5 ([`public/sw.js`](../public/sw.js) y [`src/layouts/BaseLayout.astro`](../src/layouts/BaseLayout.astro))
- **Nueva caché `embalses-ex-v1.2.0`:** Solo red para `/datos/version.json`, estrategia *network-first* (`cache: 'no-cache'`) para navegaciones HTML y `/datos/*`, y *stale-while-revalidate* exclusivamente para activos estáticos (`/_astro/*`, `/assets/*`, iconos).
- **Auto-refresco sin F5:** Comprobación de `/datos/version.json` al cargar o volver a la pestaña y registro del Service Worker con `updateViaCache: 'none'`.

### 4. Actualización de Dominios en la Red de Proyectos ([`src/components/NetworkBar.astro`](../src/components/NetworkBar.astro) y [`src/components/Footer.astro`](../src/components/Footer.astro))
- Actualización de los enlaces de *Luz Extremadura* (`https://luzextremadura.es/`) y *Gasolineras Extremadura* (`https://gasolinerasextremadura.es/`) en el cintillo superior y en la columna «Red de Proyectos» del pie de página.

### 5. Datos Actualizados y Verificación de Calidad
- **Boletín oficial `2026-12-22`:** 42 embalses actualizados (`8 997 / 14 256 hm³`, `63,11 %` de llenado regional) junto con `public/datos/embalses.json`, `public/datos/version.json` y `public/sitemap.xml`.
- **Astro Check (`npm run check`):** 0 errores, 0 advertencias, 0 sugerencias en 30 archivos.
- **Compilación estática (`npm run build`):** 45 páginas HTML generadas limpiamente en `dist/`.
- **Suite Playwright (`npm run test:ui`):** 39 de 39 comprobaciones superadas (SEO sin JS, filtros, gráfico de 60 semanas hasta el 22 dic 2026, cookies, GA4 y ausencia de desbordamiento horizontal a 320, 390, 768 y 1440 px).

---

## Paquete ZIP de producción

- **Archivo:** `embalses-extremadura-v1.2.0.zip`
- **SHA256:** `3c009c4a808a1fa4a248876c8c3ffa93b30d45ab193f216943afd33631cbfa8a`
