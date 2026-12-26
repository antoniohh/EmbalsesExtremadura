/**
 * Genera el snapshot local de embalses de Extremadura con doble fuente:
 *   1) API pública de MapasDeEmbalses.es (cuando responde y está al día)
 *   2) Respaldo oficial directo del MITECO: BD-Embalses.zip (BD-Embalses.mdb)
 *
 * También genera:
 *   - src/data/embalses.json
 *   - public/datos/embalses.json
 *   - public/datos/version.json (para detección rápida en CI y auto-refresco PWA)
 *   - public/sitemap.xml y public/robots.txt
 *
 * Opciones CLI:
 *   --fail-on-error    Aborta con código 1 si fallan todas las fuentes remotas
 *   --skip-if-current  Omite la descarga si el snapshot local ya tiene el último boletín
 *   --dry-run          Descarga y valida sin escribir ficheros en disco
 *   --source=miteco    Fuerza el uso directo del respaldo oficial MITECO
 *   --source=api       Fuerza el uso exclusivo de MapasDeEmbalses.es
 *
 * Uso: npm run data
 */
import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { inflateRawSync } from 'node:zlib'
import MDBReader from 'mdb-reader'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const API = 'https://mapasdeembalses.es/api/v1'
const MITECO_ZIP_URL =
  'https://www.miteco.gob.es/content/dam/miteco/es/agua/temas/evaluacion-de-los-recursos-hidricos/boletin-hidrologico/Historico-de-embalses/BD-Embalses.zip'

const PROVINCIAS = new Set(['Badajoz', 'Cáceres'])
const CUENCAS = new Set(['Guadiana', 'Tajo'])
const HISTORY_POINTS = 60

const API_TIMEOUT_MS = 15_000
const MITECO_TIMEOUT_MS = 60_000

/** Alias entre el nombre normalizado del catálogo local y EMBALSE_NOMBRE en BD-Embalses.mdb */
const MDB_NAME_ALIASES = {
  'garcia-de-sola-puerto-pena': 'García de Sola',
  'los-molinos': 'Los Molinos',
}

const round = (n, d = 2) => Math.round(n * 10 ** d) / 10 ** d

function normalizeKey(value) {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

function parseSpanishNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (value == null) return null
  const parsed = Number.parseFloat(String(value).trim().replace(',', '.'))
  return Number.isFinite(parsed) ? parsed : null
}

function formatMdbDate(value) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return value.toISOString().slice(0, 10)
  }
  const str = String(value ?? '').trim()
  if (/^\d{4}-\d{2}-\d{2}/.test(str)) return str.slice(0, 10)
  return ''
}

/**
 * Calcula la fecha (YYYY-MM-DD) del último boletín semanal del MITECO esperado
 * según la hora local de Europe/Madrid.
 * El boletín se publica los martes hacia las 13:30-15:00 CET/CEST.
 */
function getExpectedBulletinDate(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Madrid',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hour12: false,
  }).formatToParts(now)
  const year = Number(parts.find((p) => p.type === 'year').value)
  const month = Number(parts.find((p) => p.type === 'month').value)
  const day = Number(parts.find((p) => p.type === 'day').value)
  const hour = Number(parts.find((p) => p.type === 'hour').value)

  const madridDate = new Date(Date.UTC(year, month - 1, day))
  const dow = madridDate.getUTCDay() // 0=Dom, 1=Lun, 2=Mar, ...
  let daysSinceTuesday = (dow - 2 + 7) % 7
  // El martes antes de las 15:00 hora Madrid todavía puede estar vigente el de la semana anterior
  if (daysSinceTuesday === 0 && hour < 15) {
    daysSinceTuesday = 7
  }
  madridDate.setUTCDate(madridDate.getUTCDate() - daysSinceTuesday)
  return madridDate.toISOString().slice(0, 10)
}

async function fetchWithTimeout(url, options = {}, timeoutMs = API_TIMEOUT_MS) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetch(url, { ...options, signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

async function fetchJson(url, retries = 2, timeoutMs = API_TIMEOUT_MS) {
  for (let attempt = 1; attempt <= retries; attempt += 1) {
    try {
      const response = await fetchWithTimeout(
        url,
        { headers: { Accept: 'application/json', 'User-Agent': 'EmbalsesExtremaduraBot/1.2' } },
        timeoutMs,
      )
      if (!response.ok) throw new Error(`HTTP ${response.status} en ${url}`)
      return await response.json()
    } catch (error) {
      if (attempt === retries) throw error
      await new Promise((r) => setTimeout(r, 500 * attempt))
    }
  }
}

async function fetchBuffer(url, retries = 3, timeoutMs = MITECO_TIMEOUT_MS) {
  for (let attempt = 1; attempt <= retries; attempt += 1) {
    try {
      const response = await fetchWithTimeout(
        url,
        { headers: { 'User-Agent': 'EmbalsesExtremaduraBot/1.2' } },
        timeoutMs,
      )
      if (!response.ok) throw new Error(`HTTP ${response.status} en ${url}`)
      const arrayBuffer = await response.arrayBuffer()
      return {
        buffer: Buffer.from(arrayBuffer),
        lastModified: response.headers.get('last-modified'),
      }
    } catch (error) {
      if (attempt === retries) throw error
      await new Promise((r) => setTimeout(r, 1000 * attempt))
    }
  }
}

async function mapPool(items, limit, task) {
  const results = new Array(items.length)
  let next = 0
  async function worker() {
    while (next < items.length) {
      const index = next
      next += 1
      results[index] = await task(items[index], index)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return results
}

/**
 * Extrae el primer fichero .mdb de un ZIP estándar usando únicamente node:zlib.
 */
function extractMdbFromZip(zipBuffer) {
  let eocdOffset = -1
  const minOffset = Math.max(0, zipBuffer.length - 65557)
  for (let i = zipBuffer.length - 22; i >= minOffset; i -= 1) {
    if (zipBuffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i
      break
    }
  }
  if (eocdOffset === -1) {
    throw new Error('El archivo descargado del MITECO no es un ZIP válido (EOCD no encontrado).')
  }

  const totalEntries = zipBuffer.readUInt16LE(eocdOffset + 10)
  let offset = zipBuffer.readUInt32LE(eocdOffset + 16)

  for (let entryIndex = 0; entryIndex < totalEntries; entryIndex += 1) {
    if (zipBuffer.readUInt32LE(offset) !== 0x02014b50) {
      throw new Error('Cabecera de directorio central ZIP corrupta.')
    }
    const compressionMethod = zipBuffer.readUInt16LE(offset + 10)
    const compressedSize = zipBuffer.readUInt32LE(offset + 20)
    const uncompressedSize = zipBuffer.readUInt32LE(offset + 24)
    const nameLength = zipBuffer.readUInt16LE(offset + 28)
    const extraLength = zipBuffer.readUInt16LE(offset + 30)
    const commentLength = zipBuffer.readUInt16LE(offset + 32)
    const localHeaderOffset = zipBuffer.readUInt32LE(offset + 42)
    const entryName = zipBuffer.subarray(offset + 46, offset + 46 + nameLength).toString('utf8')

    if (entryName.toLowerCase().endsWith('.mdb')) {
      if (zipBuffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
        throw new Error(`Cabecera local ZIP inválida para ${entryName}.`)
      }
      const lhNameLen = zipBuffer.readUInt16LE(localHeaderOffset + 26)
      const lhExtraLen = zipBuffer.readUInt16LE(localHeaderOffset + 28)
      const dataStart = localHeaderOffset + 30 + lhNameLen + lhExtraLen
      const compressedData = zipBuffer.subarray(dataStart, dataStart + compressedSize)

      let mdbBuffer
      if (compressionMethod === 0) {
        mdbBuffer = compressedData
      } else if (compressionMethod === 8) {
        mdbBuffer = inflateRawSync(compressedData)
      } else {
        throw new Error(`Método de compresión ZIP no soportado (${compressionMethod}) en ${entryName}.`)
      }

      if (uncompressedSize > 0 && mdbBuffer.length !== uncompressedSize) {
        throw new Error(
          `Tamaño descomprimido inesperado para ${entryName}: ${mdbBuffer.length} != ${uncompressedSize}.`,
        )
      }
      return { entryName, mdbBuffer }
    }

    offset += 46 + nameLength + extraLength + commentLength
  }

  throw new Error('No se encontró ningún archivo .mdb dentro de BD-Embalses.zip.')
}

/* ===========================
 * FUENTE 1: MapasDeEmbalses.es
 * =========================== */

async function listAllFromApi() {
  const all = []
  for (let page = 1; page < 40; page += 1) {
    const payload = await fetchJson(`${API}/embalses?per_page=100&page=${page}`)
    const batch = payload.data ?? []
    all.push(...batch)
    if (batch.length < 100) break
  }
  return all
}

function relativeToAbsolute(history) {
  if (!Array.isArray(history)) return []
  return history
    .slice(0, HISTORY_POINTS)
    .filter((point) => point?.fecha && point?.volumen_hm3 != null && point?.fill_percentage != null)
    .map((point) => ({
      fecha: point.fecha,
      actual_hm3: round(point.volumen_hm3),
      porcentaje: round(point.fill_percentage),
    }))
    .reverse()
}

async function buildEmbalseFromApi(item) {
  let detail = null
  let history = []
  try {
    const detailPayload = await fetchJson(`${API}/embalses/${item.slug}`)
    detail = detailPayload.data ?? null
  } catch {
    // La ficha y el histórico son opcionales: el listado ya trae el dato actual.
  }
  try {
    const historyPayload = await fetchJson(`${API}/embalses/${item.slug}/historico`)
    history = relativeToAbsolute(historyPayload.data)
  } catch {
    // Sin histórico, la vista de detalle mostrará el punto actual.
  }

  const observation = detail?.referencia_semanal_miteco ?? detail?.observacion ?? null
  const capacidad = observation?.capacidad_hm3 ?? item.capacidad_hm3
  const actual = observation?.volumen_hm3 ?? item.volumen_hm3
  const porcentaje = observation?.fill_percentage ?? item.fill_percentage
  const fecha = observation?.fecha ?? item.fecha_observacion

  if (capacidad == null || actual == null || porcentaje == null || !fecha) return null

  const historico = history.length
    ? history
    : [{ fecha, actual_hm3: round(actual), porcentaje: round(porcentaje) }]

  const recent = detail?.dato_reciente ?? null

  return {
    id: item.id,
    slug: item.slug,
    nombre: item.nombre,
    provincia: item.provincia,
    cuenca: item.cuenca,
    capacidad_hm3: round(capacidad),
    actual_hm3: round(actual),
    porcentaje: round(porcentaje),
    variacion_semana_hm3: round(observation?.variacion_semanal_hm3 ?? 0),
    fecha_actualizacion: fecha,
    historico,
    municipio: detail?.municipio ?? undefined,
    rio: detail?.rio ?? item.rio ?? undefined,
    dato_reciente: recent
      ? {
          fuente: recent.fuente,
          observed_at: recent.observed_at,
          volumen_hm3: recent.volumen_hm3 != null ? round(recent.volumen_hm3) : null,
          nivel_m: recent.nivel_m != null ? round(recent.nivel_m) : null,
          frescura: recent.frescura ?? null,
          atribucion: recent.atribucion ?? null,
          url_fuente: recent.url_fuente ?? null,
        }
      : null,
  }
}

async function fetchFromMapasDeEmbalses() {
  console.log('1) Consultando API de MapasDeEmbalses.es…')
  const catalog = await listAllFromApi()
  const filtered = catalog.filter(
    (item) =>
      PROVINCIAS.has(item.provincia) &&
      CUENCAS.has(item.cuenca) &&
      item.fill_percentage != null &&
      item.capacidad_hm3 != null,
  )
  if (!filtered.length) {
    throw new Error('La API de MapasDeEmbalses.es no devolvió embalses de Extremadura.')
  }
  console.log(`   Embalses de Extremadura con dato: ${filtered.length} de ${catalog.length} del catálogo.`)

  const embalses = (
    await mapPool(filtered, 6, async (item) => {
      try {
        return await buildEmbalseFromApi(item)
      } catch (error) {
        console.warn(`   No se pudo procesar ${item.slug}:`, error.message)
        return null
      }
    })
  )
    .filter(Boolean)
    .sort((a, b) => b.capacidad_hm3 - a.capacidad_hm3)

  if (!embalses.length) {
    throw new Error('No se pudo construir ningún embalse desde MapasDeEmbalses.es.')
  }

  const fechas = embalses.map((item) => item.fecha_actualizacion).sort()
  const fechaActualizacion = fechas[fechas.length - 1]

  return {
    generated_at: new Date().toISOString(),
    fecha_actualizacion: fechaActualizacion,
    fuente: 'MITECO — Boletín Hidrológico Semanal',
    normalizador: 'MapasDeEmbalses.es',
    fuente_datos: 'MapasDeEmbalses.es API',
    catalogo_total: catalog.filter((item) => PROVINCIAS.has(item.provincia)).length,
    embalses,
  }
}

/* ===========================
 * FUENTE 2: MITECO BD-Embalses.zip (oficial)
 * =========================== */

async function fetchFromMitecoMdb(existingSnapshot) {
  if (!existingSnapshot?.embalses?.length) {
    throw new Error('Se requiere el catálogo base en src/data/embalses.json para cruzar el MDB del MITECO.')
  }

  console.log('2) Descargando respaldo oficial del MITECO (BD-Embalses.zip)…')
  const t0 = Date.now()
  const { buffer: zipBuffer, lastModified } = await fetchBuffer(MITECO_ZIP_URL)
  console.log(
    `   Descargados ${(zipBuffer.length / (1024 * 1024)).toFixed(2)} MB en ${Date.now() - t0} ms` +
      (lastModified ? ` (Last-Modified: ${lastModified})` : ''),
  )

  const { entryName, mdbBuffer } = extractMdbFromZip(zipBuffer)
  console.log(`   Extraído ${entryName} (${(mdbBuffer.length / (1024 * 1024)).toFixed(1)} MB)`)

  const reader = new MDBReader(mdbBuffer)
  const tableNames = reader.getTableNames()
  const tableName = tableNames.find((name) => /embalses/i.test(name)) ?? tableNames[0]
  if (!tableName) {
    throw new Error('BD-Embalses.mdb no contiene ninguna tabla legible.')
  }

  const table = reader.getTable(tableName)
  const tRead = Date.now()
  const rows = table.getData({
    columns: ['AMBITO_NOMBRE', 'EMBALSE_NOMBRE', 'FECHA', 'AGUA_TOTAL', 'AGUA_ACTUAL'],
  })
  console.log(`   Tabla "${tableName}": ${rows.length} filas leídas en ${Date.now() - tRead} ms.`)

  // Conservamos solo las últimas ~2 años para limitar memoria al agrupar
  const cutoffDate = new Date()
  cutoffDate.setUTCFullYear(cutoffDate.getUTCFullYear() - 2)
  const cutoffIso = cutoffDate.toISOString().slice(0, 10)

  const seriesByKey = new Map()
  for (const row of rows) {
    const cuenca = String(row.AMBITO_NOMBRE ?? '').trim()
    if (!CUENCAS.has(cuenca)) continue

    const fecha = formatMdbDate(row.FECHA)
    if (!fecha || fecha < cutoffIso) continue

    const capacidad = parseSpanishNumber(row.AGUA_TOTAL)
    const actual = parseSpanishNumber(row.AGUA_ACTUAL)
    if (capacidad == null || capacidad <= 0 || actual == null) continue

    const key = `${cuenca}|${normalizeKey(row.EMBALSE_NOMBRE)}`
    let bucket = seriesByKey.get(key)
    if (!bucket) {
      bucket = []
      seriesByKey.set(key, bucket)
    }
    bucket.push({ fecha, capacidad, actual })
  }

  const embalses = []
  const missing = []

  for (const base of existingSnapshot.embalses) {
    const aliasName = MDB_NAME_ALIASES[base.slug] ?? base.nombre
    const key = `${base.cuenca}|${normalizeKey(aliasName)}`
    const points = seriesByKey.get(key)

    if (!points?.length) {
      missing.push(`${base.nombre} (${base.slug})`)
      continue
    }

    // Deduplicar por fecha (en caso de filas repetidas) y ordenar cronológicamente
    const byDate = new Map()
    for (const point of points) {
      byDate.set(point.fecha, point)
    }
    const sorted = [...byDate.values()].sort((a, b) => a.fecha.localeCompare(b.fecha))
    const recentSlice = sorted.slice(-HISTORY_POINTS)

    const latest = recentSlice[recentSlice.length - 1]
    const previous = recentSlice.length > 1 ? recentSlice[recentSlice.length - 2] : null

    const capacidad = round(latest.capacidad)
    const actual = round(latest.actual)
    const porcentaje = round((latest.actual / latest.capacidad) * 100)
    const variacion = previous ? round(latest.actual - previous.actual) : 0

    const historico = recentSlice.map((point) => ({
      fecha: point.fecha,
      actual_hm3: round(point.actual),
      porcentaje: round((point.actual / point.capacidad) * 100),
    }))

    embalses.push({
      id: base.id,
      slug: base.slug,
      nombre: base.nombre,
      provincia: base.provincia,
      cuenca: base.cuenca,
      capacidad_hm3: capacidad,
      actual_hm3: actual,
      porcentaje,
      variacion_semana_hm3: variacion,
      fecha_actualizacion: latest.fecha,
      historico,
      municipio: base.municipio ?? undefined,
      rio: base.rio ?? undefined,
      dato_reciente: null,
    })
  }

  if (missing.length) {
    console.warn(`   ⚠ Embalses sin coincidencia en BD-Embalses.mdb (${missing.length}): ${missing.join(', ')}`)
  }
  if (embalses.length !== existingSnapshot.embalses.length) {
    throw new Error(
      `Solo se emparejaron ${embalses.length}/${existingSnapshot.embalses.length} embalses en BD-Embalses.mdb.`,
    )
  }

  embalses.sort((a, b) => b.capacidad_hm3 - a.capacidad_hm3)
  const fechas = embalses.map((item) => item.fecha_actualizacion).sort()
  const fechaActualizacion = fechas[fechas.length - 1]

  return {
    generated_at: new Date().toISOString(),
    fecha_actualizacion: fechaActualizacion,
    fuente: 'MITECO — Boletín Hidrológico Semanal',
    normalizador: 'MITECO (BD-Embalses.mdb oficial)',
    fuente_datos: 'MITECO BD-Embalses.zip',
    catalogo_total: existingSnapshot.catalogo_total ?? 50,
    embalses,
  }
}

function escapeXml(value) {
  return value.replace(/[<>&'"]/g, (char) => {
    const map = { '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }
    return map[char]
  })
}

async function readExistingSnapshot(snapshotPath) {
  try {
    const raw = await readFile(snapshotPath, 'utf8')
    return JSON.parse(raw)
  } catch {
    return null
  }
}

async function main() {
  const args = new Set(process.argv.slice(2))
  const failOnError = args.has('--fail-on-error')
  const skipIfCurrent = args.has('--skip-if-current')
  const dryRun = args.has('--dry-run')
  const sourceArg = process.argv.slice(2).find((arg) => arg.startsWith('--source='))
  const forcedSource = sourceArg ? sourceArg.split('=')[1] : null

  const snapshotPath = resolve(root, 'src/data/embalses.json')
  const publicDataPath = resolve(root, 'public/datos/embalses.json')
  const publicVersionPath = resolve(root, 'public/datos/version.json')

  const existingSnapshot = await readExistingSnapshot(snapshotPath)
  const expectedBulletin = getExpectedBulletinDate()

  console.log(
    `Boletín esperado (último martes): ${expectedBulletin} | Snapshot local: ${existingSnapshot?.fecha_actualizacion ?? 'ninguno'}`,
  )

  if (
    skipIfCurrent &&
    existingSnapshot?.fecha_actualizacion &&
    existingSnapshot.fecha_actualizacion >= expectedBulletin
  ) {
    console.log(
      `✓ El snapshot local (${existingSnapshot.fecha_actualizacion}) ya cubre el boletín esperado (${expectedBulletin}). Se omite la descarga.`,
    )
    return
  }

  let apiSnapshot = null
  let mitecoSnapshot = null
  const errors = []

  if (forcedSource !== 'miteco') {
    try {
      apiSnapshot = await fetchFromMapasDeEmbalses()
      console.log(
        `✓ MapasDeEmbalses.es OK: ${apiSnapshot.embalses.length} embalses (boletín ${apiSnapshot.fecha_actualizacion}).`,
      )
    } catch (error) {
      errors.push(`MapasDeEmbalses.es: ${error.message}`)
      console.warn(`⚠ Fallo en MapasDeEmbalses.es: ${error.message}`)
    }
  }

  const needMiteco =
    forcedSource === 'miteco' ||
    (forcedSource !== 'api' &&
      (!apiSnapshot || apiSnapshot.fecha_actualizacion < expectedBulletin))

  if (needMiteco) {
    if (apiSnapshot && apiSnapshot.fecha_actualizacion < expectedBulletin) {
      console.warn(
        `⚠ MapasDeEmbalses.es devolvió una fecha atrasada (${apiSnapshot.fecha_actualizacion} < ${expectedBulletin}); consultando respaldo oficial MITECO…`,
      )
    }
    try {
      mitecoSnapshot = await fetchFromMitecoMdb(existingSnapshot)
      console.log(
        `✓ MITECO oficial OK: ${mitecoSnapshot.embalses.length} embalses (boletín ${mitecoSnapshot.fecha_actualizacion}).`,
      )
    } catch (error) {
      errors.push(`MITECO BD-Embalses.zip: ${error.message}`)
      console.warn(`⚠ Fallo en respaldo oficial MITECO: ${error.message}`)
    }
  }

  let snapshot = null
  if (apiSnapshot && mitecoSnapshot) {
    // Preferimos la fuente con boletín más reciente; a igualdad de fecha, la API aporta dato_reciente (SAIH)
    snapshot =
      mitecoSnapshot.fecha_actualizacion > apiSnapshot.fecha_actualizacion
        ? mitecoSnapshot
        : apiSnapshot
  } else {
    snapshot = apiSnapshot ?? mitecoSnapshot
  }

  if (!snapshot) {
    throw new Error(`Todas las fuentes fallaron (${errors.join(' | ')})`)
  }

  // Protección contra regresión temporal respecto al snapshot local existente
  if (
    existingSnapshot?.fecha_actualizacion &&
    snapshot.fecha_actualizacion < existingSnapshot.fecha_actualizacion
  ) {
    throw new Error(
      `La fuente devolvió un boletín más antiguo (${snapshot.fecha_actualizacion}) que el snapshot local (${existingSnapshot.fecha_actualizacion}).`,
    )
  }

  const totalCap = snapshot.embalses.reduce((sum, e) => sum + e.capacidad_hm3, 0)
  const totalAct = snapshot.embalses.reduce((sum, e) => sum + e.actual_hm3, 0)
  const pctTotal = totalCap > 0 ? round((totalAct / totalCap) * 100) : 0

  if (dryRun) {
    console.log(
      `✓ Modo --dry-run activo (${snapshot.fuente_datos}): boletín ${snapshot.fecha_actualizacion}, ` +
        `${snapshot.embalses.length} embalses, ${round(totalAct)} / ${round(totalCap)} hm³ (${pctTotal}%).`,
    )
    return
  }

  await mkdir(dirname(snapshotPath), { recursive: true })
  await mkdir(dirname(publicDataPath), { recursive: true })

  const serialized = `${JSON.stringify(snapshot, null, 2)}\n`
  await writeFile(snapshotPath, serialized, 'utf8')
  await writeFile(publicDataPath, serialized, 'utf8')

  const versionManifest = {
    fecha_actualizacion: snapshot.fecha_actualizacion,
    generated_at: snapshot.generated_at,
    fuente: snapshot.fuente,
    normalizador: snapshot.normalizador,
    fuente_datos: snapshot.fuente_datos,
    total_embalses: snapshot.embalses.length,
  }
  await writeFile(publicVersionPath, `${JSON.stringify(versionManifest, null, 2)}\n`, 'utf8')

  console.log(
    `✓ Snapshot escrito (${snapshot.fuente_datos}): ${snapshot.fecha_actualizacion} · ` +
      `${snapshot.embalses.length} embalses · ${round(totalAct)}/${round(totalCap)} hm³ (${pctTotal}%)`,
  )

  const siteUrl = (process.env.SITE_URL ?? 'https://embalses.antoniohorrillo.com').replace(/\/$/, '')
  const urls = [
    { loc: `${siteUrl}/`, priority: '1.0' },
    { loc: `${siteUrl}/cookies/`, priority: '0.3' },
    ...snapshot.embalses.map((item) => ({ loc: `${siteUrl}/embalse/${item.slug}/`, priority: '0.8' })),
  ]
  const sitemap = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls
  .map(
    (entry) =>
      `  <url>\n    <loc>${escapeXml(entry.loc)}</loc>\n    <lastmod>${snapshot.fecha_actualizacion}</lastmod>\n    <changefreq>weekly</changefreq>\n    <priority>${entry.priority}</priority>\n  </url>`,
  )
  .join('\n')}
</urlset>
`
  await mkdir(resolve(root, 'public'), { recursive: true })
  await writeFile(resolve(root, 'public/sitemap.xml'), sitemap, 'utf8')
  await writeFile(
    resolve(root, 'public/robots.txt'),
    `User-agent: *\nAllow: /\nDisallow: /api/\n\nSitemap: ${siteUrl}/sitemap.xml\n`,
    'utf8',
  )
  console.log(`✓ Sitemap y version.json actualizados (${urls.length} URLs, SITE_URL=${siteUrl}).`)
}

main().catch(async (error) => {
  const failOnError = process.argv.slice(2).includes('--fail-on-error')
  console.error('✗ No se pudo actualizar la fuente:', error.message)
  if (failOnError) {
    console.error('✗ Modo estricto activo (--fail-on-error): se aborta para no publicar datos desactualizados.')
    process.exitCode = 1
    return
  }
  try {
    await access(resolve(root, 'src/data/embalses.json'))
    console.warn('→ Se conserva el snapshot existente. El build usará los últimos datos disponibles.')
    process.exitCode = 0
  } catch {
    console.error('✗ No hay snapshot de respaldo. Ejecuta de nuevo cuando las fuentes estén disponibles.')
    process.exitCode = 1
  }
})
