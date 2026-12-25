import path from 'path'
import fs, { FSWatcher } from 'fs'
import * as _ from 'lodash'
import { findCharts } from './charts'
import { apiRoutePrefix } from './constants'
import { composeStatus, ChartPathCount } from './pluginStatus'
import {
  ChartProvider,
  DOCUMENT_SOURCE_TYPES,
  MBTilesHandle,
  OnlineChartProvider,
  TokenProviderConfig
} from './types'
import {
  ChartSeedingManager,
  ChartDownloader,
  JobOptions
} from './chartDownloader'
import {
  clearMbtilesCache,
  openOrCreateMbtiles
} from './chartDownloaderMBTilesHelpers'
import {
  chartProviderFromTokenConfig,
  validateTokenProviderConfig
} from './tokenProvider'
import {
  migrateLegacyCacheLayout,
  migrateLegacyTileCache,
  workingMbtilesPath
} from './cacheLayout'
import {
  MAX_ZOOM,
  MIN_ZOOM,
  serveTileFromCacheOrRemote,
  serveTileFromFilesystem,
  serveTileFromMbtiles,
  validateBBox,
  validateMaxZoom,
  validateSeedableProvider,
  validateTileCoords
} from './tileServer'
import { Request, Response, Application } from 'express'
import {
  Plugin,
  ServerAPI,
  ResourceProviderRegistry
} from '@signalk/server-api'

interface Config {
  chartPaths: string[]
  cachePath: string
  onlineChartProviders: OnlineChartProvider[]
  // Declarative token-based providers: token-endpoint + tile-template
  // configs that resolve at fetch time.
  tokenProviders?: TokenProviderConfig[]
}

interface ChartProviderApp
  extends ServerAPI, ResourceProviderRegistry, Application {
  config: {
    ssl: boolean
    configPath: string
    version: string
    getExternalPort: () => number
  }
}

const chartTilesPath = '/signalk/chart-tiles'
// Debounce window used to collapse FSWatcher bursts during rename / atomic-save
// sequences into one reload. Overridable via env var so tests don't have to
// wait the full 5s on every watcher assertion. Read at call time rather than
// captured at module load so a test can set the env var after importing this
// module.
const reloadDebounceMs = (): number =>
  Number(process.env.SK_CHARTS_RELOAD_DEBOUNCE_MS) || 5000

type SanitizedProvider = Record<string, unknown>

const createPlugin = (app: ChartProviderApp): Plugin => {
  let chartProviders: { [key: string]: ChartProvider } = {}
  // Pre-computed per-version views of chartProviders, rebuilt on every reload.
  // The HTTP handlers serve directly from here so tile-list requests don't pay
  // a deep clone per provider on the hot path.
  let sanitizedV1: { [key: string]: SanitizedProvider } = {}
  let sanitizedV2: { [key: string]: SanitizedProvider } = {}
  let pluginStarted = false
  // pluginStarted vs pluginActive: pluginStarted is "registerRoutes has run"
  // (sticky for the lifetime of the plugin closure — Express routes
  // shouldn't double-register on a stop/start cycle). pluginActive is "is
  // the plugin currently running" — flipped to true at the end of
  // doStartup, false at the start of stop(). Watcher reloads check the
  // latter so a queued reload from before stop() is harmless after stop().
  let pluginActive = false
  let providerRegistered = false
  let props: Config = {
    chartPaths: [],
    cachePath: '',
    onlineChartProviders: []
  }

  let urlBase = ''
  const configBasePath = app.config.configPath
  const defaultChartsPath = path.join(configBasePath, '/charts')
  const serverMajorVersion = app.config.version
    ? parseInt(app.config.version.split('.')[0] ?? '0')
    : 1

  let cachePath = defaultChartsPath

  // Chart-folder watcher state, plugin-scoped so stop()/start() cycles reset cleanly.
  // activeChartPaths / activeOnlineProviders hold the last-known config so a
  // watcher-triggered reload can reuse it without re-running doStartup.
  const watchers: FSWatcher[] = []
  let reloadTimer: NodeJS.Timeout | undefined
  let activeChartPaths: string[] = []
  let activeOnlineProviders: { [key: string]: object } = {}
  // Built from props.tokenProviders during doStartup; merged into
  // chartProviders alongside the online providers. The ChartProvider value
  // here holds an `_tokenProvider` handle so the proxy fetch path can call
  // ensureFreshToken() before reading remoteUrl / headers.
  let activeTokenProviders: { [key: string]: ChartProvider } = {}

  // Background-migration state per provider. POST /cache/:id/migrate kicks
  // off a fire-and-forget walk and stores the running state here; GET on
  // the same path reads it. Plugin-scoped so a stop()/start() cycle clears
  // stale entries (which would otherwise show 'completed' for a provider
  // that's no longer configured).
  type MigrationStatus = {
    state: 'running' | 'completed' | 'failed' | 'cancelled'
    startedAt: number
    completedAt?: number
    legacyDir: string
    deleteSource: boolean
    counts: { migrated: number; skipped: number; failed: number }
    error?: string
    // AbortController bound to a running migration. plugin.stop() aborts
    // these so a multi-hour walk doesn't keep writing to a closed mbtiles
    // handle. Tracked promise lets stop() await graceful exit before
    // closing handles.
    controller?: AbortController
    promise?: Promise<void>
  }
  const migrationStatuses: Map<string, MigrationStatus> = new Map()
  // Cooldown after a migration completes — protects against an admin
  // client polling `migrate` and re-firing on completion. Re-running
  // before the cooldown returns 429.
  const MIGRATION_COOLDOWN_MS = 60_000
  // Last scan result, surfaced in the config schema description so the admin
  // UI shows per-path counts when the user reopens the plugin config.
  let lastChartPathCounts: ChartPathCount[] = []

  // Check Node version for schema
  const nodeVersion = process.versions.node
  const nodeMajorVersion = parseInt(nodeVersion.split('.')[0] ?? '0')

  // Builds the chart-path field description, appending the latest per-path
  // chart counts when available. The admin UI re-fetches the schema every time
  // the plugin config page opens, so this text refreshes on reload. Applied to
  // the array's items (not the array) because the admin UI renders an array
  // field's own description twice.
  const chartPathItemDescription = () => {
    const base = `Path to find charts, relative to "${configBasePath}". Defaults to "${defaultChartsPath}"`
    if (lastChartPathCounts.length === 0) return base
    const parts = lastChartPathCounts.map(
      (p) => `${p.chartPath} (${p.count} ${p.count === 1 ? 'chart' : 'charts'})`
    )
    return `${base}. Last scan: ${parts.join(', ')}.`
  }

  // ******** REQUIRED PLUGIN DEFINITION *******
  // Schema is built inside schema() rather than a module-level const, because
  // chartPaths.description depends on the last scan result, which only exists
  // after the plugin has run at least once.
  const buildConfigSchema = () => ({
    title: 'Signal K Charts',
    type: 'object',
    properties: {
      ...(nodeMajorVersion < 22 && {
        versionWarning: {
          type: 'string',
          title: 'REQUIRES NODE VERSION >=22',
          description:
            'Starting with version 4 this plugin will not work with Node versions older than 22. You can install an older plugin version from the App store.',
          default: ''
        }
      }),
      chartPaths: {
        type: 'array',
        title: 'Chart paths',
        // Description on the items, not the array: the admin UI renders an
        // array field's own description twice. The per-path scan counts that
        // used to live here are already surfaced in the plugin status banner
        // (see composeStatus), so nothing is lost.
        items: {
          type: 'string',
          title: 'Path',
          description: chartPathItemDescription()
        }
      },
      cachePath: {
        type: 'string',
        title: 'Cache path',
        description: `Directory for cached tiles. Defaults to "${defaultChartsPath}"`
      },
      onlineChartProviders: {
        type: 'array',
        title: 'Online chart providers',
        items: {
          type: 'object',
          title: 'Provider',
          required: ['name', 'minzoom', 'maxzoom', 'format', 'url'],
          properties: {
            name: {
              type: 'string',
              title: 'Name'
            },
            description: {
              type: 'string',
              title: 'Description'
            },
            minzoom: {
              type: 'number',
              title: `Minimum zoom level, between [${MIN_ZOOM}, ${MAX_ZOOM}]`,
              maximum: MAX_ZOOM,
              minimum: MIN_ZOOM,
              default: MIN_ZOOM
            },
            maxzoom: {
              type: 'number',
              title: `Maximum zoom level, between [${MIN_ZOOM}, ${MAX_ZOOM}]`,
              maximum: MAX_ZOOM,
              minimum: MIN_ZOOM,
              default: 15
            },
            serverType: {
              type: 'string',
              title: 'Map source / server type',
              default: 'tilelayer',
              enum: [
                'tilelayer',
                'S-57',
                'WMS',
                'WMTS',
                'mapstyleJSON',
                'tileJSON'
              ],
              description:
                'Map data source type served by the supplied url. (Use tilelayer for xyz / tms tile sources.)'
            },
            format: {
              type: 'string',
              title: 'Format',
              default: 'png',
              enum: ['png', 'jpg', 'pbf', 'mvt', 'webp'],
              description:
                'Format of map tiles: raster (png, jpg, webp, etc.) / vector (pbf, mvt).'
            },
            url: {
              type: 'string',
              title: 'URL',
              description:
                'Map URL (for tilelayer include {z}, {x} and {y} parameters, e.g. "http://example.org/{z}/{x}/{y}.png")'
            },
            proxy: {
              type: 'boolean',
              title: 'Proxy through signalk server',
              description:
                'Serve remote tiles through the Signal K server. Tiles are cached unless "Cache proxied tiles" is disabled. Ignored for mapstyleJSON and tileJSON providers, whose URL is a document rather than a tile source.',
              default: false
            },
            headers: {
              type: 'array',
              title: 'Headers',
              items: {
                title: 'Header Name: Value',
                // Help text on the items, not the array: the admin UI renders
                // an array field's own description twice.
                description:
                  'HTTP header sent to the remote server when proxying tiles, ' +
                  'as Name: Value (e.g. "User-Agent: MyApp/1.0").',
                type: 'string'
              }
            },
            style: {
              type: 'string',
              title: 'Vector Map Style',
              description:
                'Path to file containing map style definitions for Vector maps (e.g. "http://example.org/styles/mymapstyle.json")'
            },
            layers: {
              type: 'array',
              title: 'Layers',
              items: {
                title: 'Layer Name',
                // Help text on the items, not the array: the admin UI renders
                // an array field's own description twice.
                description:
                  'Map layer id to display (use with WMS / WMTS types).',
                type: 'string'
              }
            }
          },
          dependencies: {
            proxy: {
              oneOf: [
                { properties: { proxy: { const: false } } },
                {
                  properties: {
                    proxy: { const: true },
                    cacheEnabled: {
                      type: 'boolean',
                      title: 'Cache proxied tiles',
                      description:
                        'Store and reuse proxied tiles on the server for offline use. Disable to fetch every tile request from the remote server without reading or writing the tile cache. Existing cache files are kept. Does not change browser caching.',
                      default: true
                    }
                  }
                }
              ]
            }
          }
        }
      },
      tokenProviders: {
        type: 'array',
        title: 'Token providers',
        items: {
          type: 'object',
          title: 'Token provider',
          // The array's items carry the help text rather than the array field
          // itself: the admin UI's form renderer prints an array-of-objects
          // `description` twice (once for the array, once for the object
          // items), so keeping it only here renders it once.
          description:
            'Declarative configs for chart providers that need a token ' +
            'fetched from a separate URL. The token is cached for ttlSeconds ' +
            'and templated into the tile URL/headers as {token.<field>}. ' +
            'Use {a-b} in URLs for sharded hostnames (random integer in [a,b]).',
          required: ['identifier', 'name', 'tokenEndpoint', 'tile'],
          properties: {
            identifier: {
              type: 'string',
              title: 'Identifier',
              description:
                'Stable ID used in tile URLs (URL-safe; e.g. "navionics").'
            },
            name: { type: 'string', title: 'Name' },
            cacheEnabled: {
              type: 'boolean',
              title: 'Cache proxied tiles',
              description:
                'Store and reuse tiles on the server. Disable to bypass the tile cache while keeping the proxy and token refresh. Existing cache files are kept. Does not change browser caching.',
              default: true
            },
            description: { type: 'string', title: 'Description' },
            type: {
              type: 'string',
              title: 'Map source type',
              default: 'tilelayer',
              enum: ['tilelayer', 'WMTS']
            },
            format: {
              type: 'string',
              title: 'Format',
              default: 'png',
              enum: ['png', 'jpg', 'webp', 'pbf', 'mvt']
            },
            scale: { type: 'number', title: 'Scale', default: 250000 },
            minzoom: {
              type: 'number',
              title: 'Min zoom',
              minimum: MIN_ZOOM,
              maximum: MAX_ZOOM
            },
            maxzoom: {
              type: 'number',
              title: 'Max zoom',
              minimum: MIN_ZOOM,
              maximum: MAX_ZOOM
            },
            bounds: {
              type: 'array',
              title: 'Bounds [minLon, minLat, maxLon, maxLat]',
              items: { type: 'number' },
              minItems: 4,
              maxItems: 4
            },
            tokenEndpoint: {
              type: 'object',
              title: 'Token endpoint',
              required: ['url', 'ttlSeconds'],
              properties: {
                url: { type: 'string', title: 'URL' },
                method: {
                  type: 'string',
                  title: 'Method',
                  default: 'GET',
                  enum: ['GET', 'POST']
                },
                headers: {
                  type: 'object',
                  title: 'Request headers',
                  additionalProperties: { type: 'string' }
                },
                body: { type: 'string', title: 'Request body' },
                ttlSeconds: {
                  type: 'number',
                  title: 'TTL (seconds)',
                  description:
                    'How long a fetched token is reused before re-fetching.',
                  minimum: 1
                }
              }
            },
            tile: {
              type: 'object',
              title: 'Tile request template',
              required: ['url'],
              properties: {
                url: {
                  type: 'string',
                  title: 'URL template',
                  description:
                    'Tile URL with {z}/{x}/{y}, {token.<field>}, and {a-b}.'
                },
                headers: {
                  type: 'object',
                  title: 'Request headers',
                  description:
                    'Header template (values may reference {token.<field>}).',
                  additionalProperties: { type: 'string' }
                }
              }
            }
          }
        }
      }
    }
  })

  const CONFIG_UISCHEMA = {
    onlineChartProviders: {
      items: {
        'ui:order': [
          'name',
          'description',
          'minzoom',
          'maxzoom',
          'serverType',
          'format',
          'url',
          'proxy',
          'cacheEnabled',
          '*'
        ]
      }
    }
  }

  const plugin: Plugin = {
    id: 'charts',
    name: 'Signal K Charts',
    schema: () => buildConfigSchema(),
    uiSchema: () => CONFIG_UISCHEMA,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    start: (settings: any) => {
      return doStartup(settings) // return required for tests
    },
    stop: () => {
      // Surface stop() calls so an unexpected Signal K-initiated restart
      // (config reload, server shutdown, error cascade) is visible in logs
      // instead of silently emptying chartProviders.
      console.log(
        `Signal K Charts: stop() called (${
          Object.keys(chartProviders).length
        } provider(s) will be released)`
      )
      pluginActive = false
      stopWatchers()
      // Cancel any running seeding jobs so a disabled plugin doesn't keep
      // pulling tiles from remote providers in the background.
      ChartSeedingManager.cancelAll()
      // Cancel any in-flight legacy migration. Without this, the walk
      // keeps calling putTile against a handle we're about to close —
      // every call errors-and-counts-as-failed for thousands of remaining
      // tiles, and a quick restart can race the orphan loop against a
      // freshly opened connection on the same file.
      for (const status of migrationStatuses.values()) {
        if (status.state === 'running') status.controller?.abort()
      }
      // Close open SQLite connections so the user can move or delete chart
      // files while the plugin is stopped (Windows blocks deletion on open
      // handles). Restart re-opens fresh via findCharts.
      for (const p of Object.values(chartProviders)) {
        if (p?._mbtilesHandle) closeMbtilesHandle(p._mbtilesHandle)
      }
      chartProviders = {}
      sanitizedV1 = {}
      sanitizedV2 = {}
      // Signal K unregisters a plugin's resource providers when it stops and
      // may hand the `charts` default to another plugin. Re-register on the
      // next start; the resource registry replaces by plugin id.
      providerRegistered = false
      app.setPluginStatus('stopped')
    }
  }

  const doStartup = async (config: Config) => {
    // Check Node version
    const nodeVersion = process.versions.node
    const majorVersion = parseInt(nodeVersion.split('.')[0] ?? '0')
    if (majorVersion < 22) {
      const errorMsg = `Node version ${nodeVersion} is not supported. This plugin requires Node version 22 or higher. Please upgrade Node or install an older plugin version.`
      app.setPluginError(errorMsg)
      app.debug(errorMsg)
      return Promise.reject(new Error(errorMsg))
    }

    app.debug(`** loaded config: ${config}`)
    props = { ...config }
    ChartDownloader.setDebugLogger((message) => app.debug(message))

    urlBase = `${app.config.ssl ? 'https' : 'http'}://localhost:${
      'getExternalPort' in app.config ? app.config.getExternalPort() : 3000
    }`
    app.debug(`**urlBase** ${urlBase}`)

    activeChartPaths = !props.chartPaths?.length
      ? [defaultChartsPath]
      : resolveUniqueChartPaths(props.chartPaths, configBasePath)
    cachePath = props.cachePath || defaultChartsPath
    // Both paths commonly coincide on a fresh install; ensure they exist once
    // here rather than at plugin construction time, which kept us off the
    // sync-fs path at module load.
    await ensureDirectoryExists(defaultChartsPath)
    if (cachePath !== defaultChartsPath) {
      await ensureDirectoryExists(cachePath)
    }
    // Migrate any flat-layout proxy / export files into the .working/
    // and exports/ subdirs the scanner expects. Idempotent and
    // failure-tolerant: a file we can't move is logged and the rest carry on.
    await migrateLegacyCacheLayout(cachePath, app)

    activeOnlineProviders = {}
    for (const data of props.onlineChartProviders ?? []) {
      const provider = convertOnlineProviderConfig(data)
      if (data.proxy && !provider.proxy) {
        console.warn(
          `Signal K Charts: ignoring the proxy option of "${data.name}". ` +
            `A ${provider.type} URL is a document, not a tile source, so ` +
            `clients receive the URL and load it without the configured headers.`
        )
      }
      if (activeOnlineProviders[provider.identifier]) {
        app.debug(
          `Duplicate online provider identifier "${provider.identifier}" ` +
            `(from name "${data.name}"); the later entry wins. ` +
            `Rename one of the providers to avoid the collision.`
        )
      }
      activeOnlineProviders[provider.identifier] = provider
    }

    // Build token providers. A bad config entry shouldn't take the whole
    // plugin out — log and skip the offender so the rest still load.
    activeTokenProviders = {}
    for (let i = 0; i < (props.tokenProviders ?? []).length; i++) {
      const raw = (props.tokenProviders ?? [])[i]
      try {
        const cfg = validateTokenProviderConfig(raw, i)
        const provider = chartProviderFromTokenConfig(cfg, app)
        if (activeTokenProviders[provider.identifier]) {
          app.debug(
            `Duplicate token provider identifier "${provider.identifier}"; ` +
              `the later entry wins. Rename one to avoid the collision.`
          )
        }
        activeTokenProviders[provider.identifier] = provider
      } catch (err) {
        console.warn(`Skipping ${(err as Error).message}`)
      }
    }

    app.debug(
      `Start charts plugin. Chart paths: ${activeChartPaths.join(
        ', '
      )}, online charts: ${Object.keys(activeOnlineProviders).length}, ` +
        `token providers: ${Object.keys(activeTokenProviders).length}`
    )

    // Routes and the v2 provider registration are idempotent — Signal K can
    // call start() again after a config change, but re-registering would
    // either throw or duplicate the handler.
    if (!pluginStarted) registerRoutes()
    pluginStarted = true
    pluginActive = true
    if (serverMajorVersion === 2 && !providerRegistered) {
      app.debug('** Registering v2 API paths **')
      registerAsProvider()
      providerRegistered = true
    }

    app.setPluginStatus('Started')

    startWatchers()
    return loadChartProviders()
  }

  const loadChartProviders = async (): Promise<void> => {
    // Scan configured chart paths in parallel. findCharts already bounds its
    // own per-file concurrency internally, so kicking off multiple roots at
    // once just overlaps their directory reads.
    let results: ({ [key: string]: ChartProvider } | undefined)[]
    // onScanError fires when findCharts hits a non-trivial error (readdir
    // failure, non-ENOENT fs.stat, MBTiles open crash) — i.e. something that
    // could leave chartProviders incomplete. A reload that produces zero
    // charts with errorsDuringScan=true is treated as transient and the
    // last-good set is kept; without errors, zero is trusted as legitimate
    // (user deleted all chart files).
    let errorsDuringScan = false
    try {
      results = await Promise.all(
        activeChartPaths.map((chartPath) =>
          findCharts(chartPath, () => {
            errorsDuringScan = true
          })
        )
      )
    } catch (e) {
      // Keep the last-good chartProviders instead of wiping everything - a
      // transient read error (file locked during copy, EBUSY, etc.) shouldn't
      // blank the service out until the next filesystem event.
      console.error(`Error loading chart providers`, (e as Error).message)
      app.setPluginError(`Error loading chart providers`)
      return
    }

    // Identifier is the source of uniqueness: a deep-merge here would cost
    // O(N²) property copies for identical keys while adding nothing over a
    // plain shallow assignment.
    const newCharts: { [key: string]: ChartProvider } = {}
    const perPath: ChartPathCount[] = []
    for (let i = 0; i < results.length; i++) {
      const r = results[i]
      const chartPath = activeChartPaths[i] ?? ''
      const pathEntries = r ? Object.entries(r) : []
      perPath.push({ chartPath, count: pathEntries.length })
      for (const [id, chart] of pathEntries) {
        if (newCharts[id]) {
          app.debug(
            `Duplicate chart identifier "${id}" from multiple chart paths; ` +
              `the later one wins.`
          )
        }
        newCharts[id] = chart
      }
    }
    lastChartPathCounts = perPath
    app.debug(
      `Chart plugin: Found ${
        Object.keys(newCharts).length
      } charts from ${activeChartPaths.join(', ')}.`
    )

    // Defensive: if a reload turns up zero local charts AND something went
    // wrong during the scan (errorsDuringScan) AND we previously held charts,
    // treat the empty result as transient and keep the last-good set instead
    // of quietly 404-ing every tile request until the next successful reload.
    // Zero charts WITHOUT errors is trusted (user legitimately removed all
    // charts).
    const previousLocalCount = Object.keys(chartProviders).filter(
      (id) => !activeOnlineProviders[id]
    ).length
    if (
      Object.keys(newCharts).length === 0 &&
      previousLocalCount > 0 &&
      errorsDuringScan
    ) {
      console.warn(
        `Signal K Charts: reload produced 0 charts from [${activeChartPaths.join(
          ', '
        )}] after errors during scan; keeping last-good set of ${previousLocalCount} chart(s).`
      )
      app.setPluginStatus(
        composeStatus(perPath, Object.keys(activeOnlineProviders).length)
      )
      return
    }

    // Build the next chartProviders dict locally first so request handlers
    // never see a half-populated state. Atomic publish at the end of the
    // function keeps `_mbtilesHandle` invariants intact: a request reading
    // chartProviders[id] for a proxy provider should always find a handle
    // open, never a transient null between the dict-swap and the handle-open.
    const nextChartProviders: { [key: string]: ChartProvider } = {
      ...newCharts
    }
    for (const [id, provider] of Object.entries(activeOnlineProviders)) {
      if (nextChartProviders[id]) {
        app.debug(
          `Online provider identifier "${id}" collides with a local chart; ` +
            `the online provider wins.`
        )
      }
      nextChartProviders[id] = provider as ChartProvider
    }
    // Token providers (declarative token-rotating configs) merge in last
    // and win over a colliding online or local entry: the admin took the
    // explicit step of configuring one, so a stale auto-discovered chart
    // shouldn't shadow it.
    for (const [id, provider] of Object.entries(activeTokenProviders)) {
      if (nextChartProviders[id]) {
        app.debug(
          `Token provider identifier "${id}" collides with another ` +
            `provider; the token provider wins.`
        )
      }
      nextChartProviders[id] = provider
    }

    // Open / create the working mbtiles cache for every proxy provider.
    // Path lives under `.working/<id>/cache.mbtiles` (excluded from the
    // scanner so it isn't read-opened concurrently with our writes).
    // Failure to open doesn't take the provider out — tile requests will
    // just always go remote.
    for (const provider of Object.values(nextChartProviders)) {
      if (provider.proxy === true && provider.cacheEnabled !== false) {
        try {
          provider._mbtilesHandle = await openOrCreateMbtiles(
            workingMbtilesPath(cachePath, provider.identifier),
            provider
          )
        } catch (err) {
          app.debug(
            `Could not open mbtiles cache for ${provider.identifier}: ${
              (err as Error).message
            }`
          )
        }
      }
    }

    // Now publish: close handles on the previous set we're replacing, then
    // swap in the fully-populated next set in one assignment.
    reconcileMbtilesHandles(chartProviders)
    chartProviders = nextChartProviders

    buildSanitizedCache()
    app.setPluginStatus(
      composeStatus(perPath, Object.keys(activeOnlineProviders).length)
    )
  }

  // Rebuilds the per-version sanitized views. Called once per reload so the
  // HTTP handlers can hand out pre-built dictionaries instead of deep-cloning
  // every provider on every metadata request.
  const buildSanitizedCache = () => {
    sanitizedV1 = {}
    sanitizedV2 = {}
    for (const [id, provider] of Object.entries(chartProviders)) {
      sanitizedV1[id] = sanitizeProvider(provider, 1)
      sanitizedV2[id] = sanitizeProvider(provider, 2)
    }
  }

  // Close every old MBTiles handle after a reload. findCharts opened fresh
  // handles for every file that still exists, so the NEW set reflects current
  // content — including files that were replaced in place (same filename,
  // new content). Reusing the old handle in that case would serve stale tiles
  // from SQLite's cached pages. Close is delayed so an in-flight tile request
  // that captured a reference has time to complete before the handle goes
  // away; 1s is well above realistic tile-serve latency.
  const MBTILES_CLOSE_DELAY_MS = 1000
  const reconcileMbtilesHandles = (oldSet: {
    [key: string]: ChartProvider
  }) => {
    for (const old of Object.values(oldSet)) {
      // Skip providers that were only in the old set if they were proxy providers
      //  we want to keep serving tiles from their existing mbtiles handle until
      // the new one is ready, and a missing handle means the new config failed
      // to open the file, so there's no new handle to wait for.
      if (old.proxy === true) {
        continue
      }
      if (old?._mbtilesHandle) {
        const handle = old._mbtilesHandle
        setTimeout(() => closeMbtilesHandle(handle), MBTILES_CLOSE_DELAY_MS)
      }
    }
  }

  const closeMbtilesHandle = (handle: MBTilesHandle) => {
    if (typeof handle?.close !== 'function') return
    try {
      handle.close((err) => {
        if (err) app.debug(`MBTiles close error: ${err.message}`)
      })
    } catch (err) {
      app.debug(`MBTiles close threw: ${(err as Error).message}`)
    }
  }

  // Chart folders are watched so new/renamed/deleted files become visible
  // without a plugin restart. FSWatcher bursts events during rename and
  // atomic-save sequences; the debounce collapses a burst into one reload.
  // Set while loadChartProviders is running so a watcher event during a
  // reload doesn't kick off a parallel one. Combined with the debounce
  // and the pluginActive check, this means at most one
  // loadChartProviders is in-flight at a time.
  let loadInFlight = false

  const scheduleReload = () => {
    if (reloadTimer) clearTimeout(reloadTimer)
    reloadTimer = setTimeout(() => {
      reloadTimer = undefined
      // Guards against the stop()-during-debounce race: a watcher event
      // queues a reload, then the admin disables the plugin during the
      // debounce window. Without this check the reload fires after stop()
      // has cleared chartProviders, opens fresh mbtiles handles, and the
      // next stop() doesn't know about them.
      if (!pluginActive) return
      if (loadInFlight) {
        // Reschedule rather than drop: the in-flight reload may have
        // captured pre-event state.
        scheduleReload()
        return
      }
      app.debug('Reloading charts after filesystem change')
      loadInFlight = true
      loadChartProviders()
        .catch((e) =>
          console.warn(`[charts-plugin] reload failed: ${(e as Error).message}`)
        )
        .finally(() => {
          loadInFlight = false
        })
    }, reloadDebounceMs())
  }

  const startWatchers = () => {
    stopWatchers()
    for (const p of activeChartPaths) {
      watchers.push(...createWatchers(p))
    }
  }

  // recursive:true is the common path on macOS / Windows / Linux (Node 22+).
  // If the platform or filesystem doesn't support it (some network mounts,
  // older Linux), fall back to a non-recursive watch so at least top-level
  // changes are picked up.
  const createWatchers = (p: string): FSWatcher[] => {
    const handlers: FSWatcher[] = []
    try {
      const watcher = fs.watch(p, { encoding: 'utf8', recursive: true }, () =>
        scheduleReload()
      )
      watcher.on('error', (err) =>
        app.debug(`Watcher error on ${p}: ${err.message}`)
      )
      handlers.push(watcher)
      app.debug(`Watching chart folder recursively: ${p}`)
    } catch (err) {
      app.debug(
        `Recursive watch unavailable for ${p} (${
          (err as Error).message
        }); falling back to top-level watch`
      )
      try {
        const watcher = fs.watch(p, { encoding: 'utf8' }, () =>
          scheduleReload()
        )
        watcher.on('error', (e) =>
          app.debug(`Watcher error on ${p}: ${e.message}`)
        )
        handlers.push(watcher)
      } catch (e) {
        app.debug(`Unable to watch ${p}: ${(e as Error).message}`)
      }
    }
    return handlers
  }

  const stopWatchers = () => {
    if (reloadTimer) {
      clearTimeout(reloadTimer)
      reloadTimer = undefined
    }
    while (watchers.length) {
      watchers.pop()?.close()
    }
  }

  const registerRoutes = () => {
    app.debug('** Registering API paths **')

    app.get(
      `${chartTilesPath}/:identifier/:z/:x/:y`,
      async (
        req: Request<{ identifier: string; z: string; x: string; y: string }>,
        res: Response
      ) => {
        const { identifier, z, x, y } = req.params
        if (!identifier || !z || !x || !y) {
          return res.sendStatus(404)
        }
        const iz = parseInt(z)
        const ix = parseInt(x)
        const iy = parseInt(y)
        const coordError = validateTileCoords(iz, ix, iy)
        if (coordError) {
          return res.status(400).send(coordError)
        }
        const provider = chartProviders[identifier]
        if (!provider) {
          return res.sendStatus(404)
        }
        if (provider.proxy === true) {
          return serveTileFromCacheOrRemote(
            res,
            cachePath,
            provider,
            iz,
            ix,
            iy
          )
        } else {
          switch (provider._fileFormat) {
            case 'directory':
              return serveTileFromFilesystem(res, provider, iz, ix, iy)
            case 'mbtiles':
              return serveTileFromMbtiles(res, provider, iz, ix, iy)
            default:
              app.debug(
                `Unknown chart provider fileformat ${provider._fileFormat}`
              )
              res.status(500).send()
          }
        }
      }
    )

    // Hard cap on the persisted regions.json size. The webapp posts the
    // full FeatureCollection on every save; allowing arbitrary growth
    // would let an admin (or a misbehaving client) fill the data dir.
    const MAX_REGIONS_BYTES = 1024 * 1024 // 1 MB; thousands of detailed polygons
    app.post(
      `${chartTilesPath}/cache/regions`,
      async (req: Request, res: Response) => {
        // Validate the body shape: we expect a GeoJSON FeatureCollection.
        // Without this, anything JSON-shaped lands in regions.json and
        // breaks the GET handler / the webapp on next read.
        const body = req.body as unknown
        if (
          typeof body !== 'object' ||
          body === null ||
          (body as { type?: unknown }).type !== 'FeatureCollection' ||
          !Array.isArray((body as { features?: unknown }).features)
        ) {
          return res
            .status(400)
            .send('expected a GeoJSON FeatureCollection with a features array')
        }
        const serialised = JSON.stringify(body, null, 2)
        if (Buffer.byteLength(serialised, 'utf8') > MAX_REGIONS_BYTES) {
          return res
            .status(413)
            .send(`regions payload exceeds ${MAX_REGIONS_BYTES} bytes`)
        }
        // Async write so a slow SD card on a Pi doesn't stall the event
        // loop, and a try/catch so an EACCES / ENOSPC produces a useful
        // 500 instead of an uncaught throw.
        const p = path.join(app.getDataDirPath(), 'regions.json')
        try {
          await fs.promises.writeFile(p, serialised, 'utf8')
        } catch (err) {
          console.warn(
            `[charts-plugin] failed to write ${p}: ${(err as Error).message}`
          )
          return res
            .status(500)
            .send(`failed to persist regions: ${(err as Error).message}`)
        }
        return res.send({ status: 'ok' })
      }
    )

    app.get(
      `${chartTilesPath}/cache/regions`,
      async (_req: Request, res: Response) => {
        const p = path.join(app.getDataDirPath(), 'regions.json')
        try {
          const raw = await fs.promises.readFile(p, 'utf8')
          const data = JSON.parse(raw)
          return res.json(data)
        } catch (_e) {
          return res.json({ type: 'FeatureCollection', features: [] })
        }
      }
    )

    app.get(`${chartTilesPath}/cache/stats`, (_req, res) => {
      const data = ChartDownloader.getStatistics()
      return res.json(data)
    })

    // Migrate a per-file PNG cache (`<sourceName>/<z>/<x>/<y>.<ext>`) into
    // the provider's working mbtiles. Body fields (all optional):
    //   sourceName    legacy directory name (default: provider.name)
    //   deleteSource  remove tile files after successful insert
    // Returns 202 immediately and runs the walk in the background — large
    // caches (>100k tiles) can take minutes and would time out a sync
    // response. State is recorded in `migrationStatuses` so the admin can
    // poll GET /cache/:id/migrate for progress and the final counts. The
    // migration itself is idempotent so re-running is safe.
    app.post(
      `${chartTilesPath}/cache/:identifier/migrate`,
      async (req: Request<{ identifier: string }>, res: Response) => {
        const { identifier } = req.params
        const provider = chartProviders[identifier]
        if (!provider) return res.status(404).send('Provider not found')
        if (provider.cacheEnabled === false) {
          return res
            .status(400)
            .send('Tile caching is disabled for this provider.')
        }
        if (!provider._mbtilesHandle) {
          return res
            .status(400)
            .send(
              `Provider "${identifier}" has no working mbtiles cache. ` +
                `Configure proxy:true and ensure cachePath is writable.`
            )
        }
        const existing = migrationStatuses.get(identifier)
        if (existing && existing.state === 'running') {
          return res
            .status(409)
            .send(
              `Migration for "${identifier}" is already running. ` +
                `Wait for it to complete or check GET /cache/${identifier}/migrate.`
            )
        }
        // Cooldown after completion: a flapping admin client polling
        // GET .../migrate and re-firing on completion would otherwise
        // walk the directory continuously.
        if (
          existing &&
          existing.state !== 'running' &&
          existing.completedAt &&
          Date.now() - existing.completedAt < MIGRATION_COOLDOWN_MS
        ) {
          return res
            .status(429)
            .header(
              'Retry-After',
              String(
                Math.ceil(
                  (MIGRATION_COOLDOWN_MS -
                    (Date.now() - existing.completedAt)) /
                    1000
                )
              )
            )
            .send(
              `Migration for "${identifier}" recently ${existing.state}; ` +
                `wait ${Math.ceil(MIGRATION_COOLDOWN_MS / 1000)}s before re-running. ` +
                `Previous result: ${JSON.stringify(existing.counts)}`
            )
        }
        const body = (req.body ?? {}) as {
          sourceName?: string
          deleteSource?: boolean
        }
        const sourceName =
          typeof body.sourceName === 'string' && body.sourceName.length > 0
            ? body.sourceName
            : provider.name
        const legacyDir = path.resolve(cachePath, sourceName)
        // path.resolve guards against `../` escape, but a naive prefix
        // startsWith check has a false-negative when a sibling directory
        // happens to share the cachePath prefix (e.g. cachePath
        // `/var/lib/sk/charts` + sourceName `../charts-shared` resolves
        // to `/var/lib/sk/charts-shared` which startsWith `/var/lib/sk/charts`).
        // Require the resolved path to equal cachePath OR start with
        // `cachePath + sep`.
        const cacheBase = path.resolve(cachePath)
        if (
          legacyDir !== cacheBase &&
          !legacyDir.startsWith(cacheBase + path.sep)
        ) {
          return res.status(400).send('sourceName must not escape cachePath')
        }
        const handle = provider._mbtilesHandle
        const deleteSource = body.deleteSource === true
        // The default cachePath IS the chart-scan path, and a directory-format
        // chart is stored as the same <z>/<x>/<y>.<fmt> tree this migration
        // walks (and, with deleteSource, unlinks). Without this guard a request
        // like { sourceName: "<installed-chart-dir>", deleteSource: true }
        // would drain and delete a user's installed chart. Refuse when the
        // source resolves onto an installed chart.
        const installedChart = resolveInstalledChartCollision(legacyDir)
        if (installedChart) {
          return res
            .status(409)
            .send(
              `sourceName "${sourceName}" resolves onto installed chart data ` +
                `(${installedChart}). Refusing to migrate it as a legacy cache.`
            )
        }
        const controller = new AbortController()
        const status: MigrationStatus = {
          state: 'running',
          startedAt: Date.now(),
          legacyDir,
          deleteSource,
          counts: { migrated: 0, skipped: 0, failed: 0 },
          controller
        }
        migrationStatuses.set(identifier, status)
        console.log(
          `[charts-plugin] migration for "${identifier}" started ` +
            `legacyDir=${legacyDir} deleteSource=${deleteSource}`
        )
        // Fire and forget: log on completion / failure and update the
        // shared status entry so GET ../migrate can surface progress.
        // The onProgress callback updates counts every 500 processed
        // entries, giving the admin a way to confirm forward progress
        // without grepping logs.
        const promise = migrateLegacyTileCache(legacyDir, handle, {
          deleteSource,
          signal: controller.signal,
          onProgress: (counts) => {
            status.counts = { ...counts }
            // Surface progress in the SignalK plugin list so an admin
            // who started a multi-hour migration before bed can see it
            // running on the dashboard without grepping logs.
            const total = counts.migrated + counts.skipped + counts.failed
            app.setPluginStatus(
              `Migrating "${identifier}": ${counts.migrated} migrated, ` +
                `${total} processed`
            )
          }
        })
          .then((counts) => {
            status.counts = counts
            status.state = controller.signal.aborted ? 'cancelled' : 'completed'
            status.completedAt = Date.now()
            console.log(
              `[charts-plugin] migration for "${identifier}" ${status.state}: ` +
                `${counts.migrated} migrated, ${counts.skipped} skipped, ` +
                `${counts.failed} failed`
            )
            app.setPluginStatus(
              `Migration for "${identifier}" ${status.state}: ` +
                `${counts.migrated} migrated, ${counts.skipped} skipped, ` +
                `${counts.failed} failed`
            )
          })
          .catch((err: Error) => {
            status.state = 'failed'
            status.completedAt = Date.now()
            status.error = err.message
            console.warn(
              `[charts-plugin] migration for "${identifier}" failed: ${err.message}`
            )
            app.setPluginStatus(
              `Migration for "${identifier}" failed: ${err.message}`
            )
          })
        status.promise = promise
        return res.status(202).json({
          status: 'started',
          provider: identifier,
          legacyDir,
          deleteSource
        })
      }
    )

    // Poll the state of a previously-started legacy migration. Returns 404
    // if no migration has been kicked off for this provider in this plugin
    // session — the state is plugin-scoped, so a stop()/start() cycle
    // clears it.
    app.get(
      `${chartTilesPath}/cache/:identifier/migrate`,
      (req: Request<{ identifier: string }>, res: Response) => {
        const { identifier } = req.params
        const status = migrationStatuses.get(identifier)
        if (!status) {
          return res
            .status(404)
            .send(`No migration recorded for "${identifier}" in this session.`)
        }
        return res.status(200).json({ provider: identifier, ...status })
      }
    )

    // Empty a provider's proxy cache. The cache is read before the network,
    // so a tile cached while the remote answered with an error image (an
    // "access blocked" notice) keeps being served; after this every tile is
    // fetched from the remote again.
    app.delete(
      `${chartTilesPath}/cache/:identifier`,
      async (req: Request<{ identifier: string }>, res: Response) => {
        const { identifier } = req.params
        const provider = chartProviders[identifier]
        if (!provider) return res.status(404).send('Provider not found')
        if (provider.cacheEnabled === false) {
          return res
            .status(400)
            .send('Tile caching is disabled for this provider.')
        }
        const handle = provider._mbtilesHandle
        if (!handle) {
          return res
            .status(400)
            .send(
              `Provider "${identifier}" has no working mbtiles cache. ` +
                `Configure proxy:true and ensure cachePath is writable.`
            )
        }
        if (
          ChartSeedingManager.hasRunningJob(identifier) ||
          migrationStatuses.get(identifier)?.state === 'running'
        ) {
          return res
            .status(409)
            .send(
              `A seeding, delete or migration job is running for ` +
                `"${identifier}". Stop it before clearing the cache.`
            )
        }
        try {
          const deletedTiles = await clearMbtilesCache(handle)
          console.log(
            `[charts-plugin] cache for "${identifier}" cleared: ` +
              `${deletedTiles} tiles deleted`
          )
          return res.status(200).json({ provider: identifier, deletedTiles })
        } catch (err) {
          console.warn(
            `[charts-plugin] clearing the cache for "${identifier}" failed: ` +
              (err as Error).message
          )
          return res
            .status(500)
            .send(`Clearing the cache failed: ${(err as Error).message}`)
        }
      }
    )

    app.post(
      `${chartTilesPath}/cache/:identifier`,
      async (req: Request<{ identifier: string }>, res: Response) => {
        const { identifier } = req.params
        if (!identifier) {
          return res.sendStatus(404)
        }
        const { feature, bbox, minZoom, maxZoom, action, options } =
          req.body as {
            feature?: GeoJSON.Feature<GeoJSON.Geometry>
            bbox?: {
              minLon: number
              minLat: number
              maxLon: number
              maxLat: number
            }
            minZoom?: string
            maxZoom?: string
            action?: string
            options?: JobOptions
          }
        const provider = chartProviders[identifier]
        if (!provider) {
          return res.status(404).send('Provider not found')
        }
        // Reject providers that can't be tile-seeded (non-proxy, or a style /
        // vector type such as mapstyleJSON) with a clear 400 rather than
        // creating a job that fails every tile. The webapp already hides these
        // from the picker; this guards direct API callers.
        const seedableError = validateSeedableProvider(provider)
        if (seedableError) {
          return res.status(400).send(seedableError)
        }
        if (!maxZoom) {
          return res.status(400).send('maxZoom parameter is required')
        }
        if (!feature && !bbox) {
          return res.status(400).send('Request must include feature or bbox')
        }
        const minZoomParsed = parseInt(minZoom ?? '1')
        const maxZoomParsed = parseInt(maxZoom)
        const maxZoomError = validateMaxZoom(maxZoomParsed)
        if (maxZoomError) {
          return res.status(400).send(maxZoomError)
        }
        if (Number.isFinite(minZoomParsed) && validateMaxZoom(minZoomParsed)) {
          return res.status(400).send(`Invalid minZoom ${minZoomParsed}`)
        }
        if (bbox) {
          const bboxError = validateBBox(bbox)
          if (bboxError) {
            return res.status(400).send(bboxError)
          }
        }
        try {
          const job = await ChartSeedingManager.createJob(
            cachePath,
            provider,
            options ?? { refetch: false, mbtiles: false, vacuum: false },
            minZoomParsed,
            maxZoomParsed,
            feature,
            bbox
              ? [bbox.minLon, bbox.minLat, bbox.maxLon, bbox.maxLat]
              : undefined
          )
          if (action === 'start') {
            runJobInBackground(job, job.seedCache())
          } else if (action === 'delete') {
            runJobInBackground(job, job.deleteCache())
          }
          // Job is registered and its tile set is known, but nothing has been
          // downloaded yet — the caller starts it with
          // POST /cache/jobs/:id { action: 'start' }.
          return res.status(202).json(job.info())
        } catch (err) {
          return res
            .status(500)
            .send(`Failed to create seeding job: ${(err as Error).message}`)
        }
      }
    )

    app.get(`${chartTilesPath}/cache/jobs`, (_req: Request, res: Response) => {
      const jobs = Object.values(ChartSeedingManager.ActiveJobs).map((job) => {
        return job.info()
      })
      return res.status(200).json(jobs)
    })

    app.post(
      `${chartTilesPath}/cache/jobs/:id`,
      (req: Request<{ id: string }>, res: Response) => {
        const { id } = req.params
        if (!id) {
          return res.sendStatus(404)
        }
        const { action } = req.body as { action: string }
        const parsedId = parseInt(id)
        if (!Number.isFinite(parsedId)) {
          return res.status(400).send(`Invalid job id: ${id}`)
        }
        const job = ChartSeedingManager.ActiveJobs[parsedId]
        if (!job) {
          return res.status(404).send(`Job ${parsedId} not found`)
        }
        if (!action) {
          return res.status(400).send('action parameter is required')
        }
        if (action === 'start') {
          // Reject restart of jobs that already ran. seedCache itself is a
          // no-op while Running, but a Completed (or Cancelled) job would
          // happily reset its counters and run again. The admin should
          // remove the completed job and create a fresh one to refresh
          // tiles, so the intent is explicit and doesn't get lost in a
          // counter reset.
          if (job.info().status !== 'Idle') {
            return res
              .status(409)
              .send(
                `Job ${parsedId} cannot be started (status: ${job.info().status}). ` +
                  `Remove and recreate the job to seed again.`
              )
          }
          runJobInBackground(job, job.seedCache())
        } else if (action === 'stop') {
          job.cancelJob()
        } else if (action === 'delete') {
          runJobInBackground(job, job.deleteCache())
        } else if (action === 'remove') {
          // Cancel first so an in-flight seed doesn't mutate the entry
          // after we drop it from the registry.
          job.cancelJob()
          delete ChartSeedingManager.ActiveJobs[parsedId]
        } else {
          return res.status(400).send(`Unknown action: ${action}`)
        }
        return res.status(200).send(`Job ${parsedId} ${action}ed`)
      }
    )

    app.debug('** Registering v1 API paths **')

    app.get(
      apiRoutePrefix[1] + '/charts/:identifier',
      (req: Request<{ identifier: string }>, res: Response) => {
        const { identifier } = req.params
        if (!identifier) {
          return res.sendStatus(404)
        }
        const view = sanitizedV1[identifier]
        if (view) {
          return res.json(view)
        } else {
          return res.status(404).send('Not found')
        }
      }
    )

    app.get(apiRoutePrefix[1] + '/charts', (_req: Request, res: Response) => {
      res.json(sanitizedV1)
    })
  }

  // Resources API provider registration
  const registerAsProvider = () => {
    app.debug('** Registering as Resource Provider for `charts` **')
    try {
      app.registerResourceProvider({
        type: 'charts',
        methods: {
          listResources: (params: {
            [key: string]: number | string | object | null
          }) => {
            app.debug(`** listResources() ${params}`)
            return Promise.resolve(sanitizedV2)
          },
          getResource: (id: string) => {
            app.debug(`** getResource() ${id}`)
            const view = sanitizedV2[id]
            if (view) {
              return Promise.resolve(view)
            } else {
              throw new Error('Chart not found!')
            }
          },
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          setResource: (id: string, value: any) => {
            throw new Error(`Not implemented!\n Cannot set ${id} to ${value}`)
          },
          deleteResource: (id: string) => {
            throw new Error(`Not implemented!\n Cannot delete ${id}`)
          }
        }
      })
    } catch (error) {
      app.setPluginError(
        `Failed to register as charts resource provider: ${
          (error as Error).message
        }`
      )
    }
  }

  return plugin
}

export = createPlugin

const resolveUniqueChartPaths = (
  chartPaths: string[],
  configBasePath: string
) => {
  const paths = chartPaths.map((chartPath) =>
    path.resolve(configBasePath, chartPath)
  )
  return [...new Set(paths)]
}

// Returns the candidate path if it is an installed directory-format chart, or
// null if it is safe to migrate as a legacy proxy cache. The discriminator is
// the same marker the scanner uses (tilemapresource.xml / metadata.json): a
// legacy PNG cache is a bare <z>/<x>/<y> tree with no marker, whereas an
// installed TMS/XYZ chart has one. This stops the legacy-cache migration —
// which walks and (with deleteSource) unlinks a <z>/<x>/<y> tree — from
// cannibalising a user's installed chart, a real risk because the default
// cachePath and the default chart path are the same directory and a directory
// chart has the identical on-disk tile layout.
const INSTALLED_CHART_MARKERS = ['tilemapresource.xml', 'metadata.json']

// seedCache() and deleteCache() are fire-and-forget: the HTTP handler returns
// 202 immediately and the work continues in the background. Both methods record
// a failure on the job and reset its state internally, but the returned promise
// still rejects on error — and an un-awaited rejected promise is an unhandled
// rejection, which on Node 22+ terminates the whole Signal K server. This
// attaches the terminal .catch() so a failed seed/delete degrades the job, not
// the process.
const runJobInBackground = (
  job: { info: () => { id: number } },
  work: Promise<void>
): void => {
  work.catch((err: Error) => {
    console.error(
      `[charts-plugin] background job ${job.info().id} failed: ${err.message}`
    )
  })
}

const resolveInstalledChartCollision = (candidate: string): string | null => {
  const resolved = path.resolve(candidate)
  for (const marker of INSTALLED_CHART_MARKERS) {
    if (fs.existsSync(path.join(resolved, marker))) {
      return resolved
    }
  }
  return null
}

const convertOnlineProviderConfig = (provider: OnlineChartProvider) => {
  const id = _.kebabCase(_.deburr(provider.name))

  const parseHeaders = (
    arr: string[] | undefined
  ): { [key: string]: string } => {
    if (arr === undefined) {
      return {}
    }
    return arr.reduce<{ [key: string]: string }>((acc, entry) => {
      if (typeof entry == 'string') {
        const idx = entry.indexOf(':')
        const key = entry.slice(0, idx).trim()
        const value = entry.slice(idx + 1).trim()
        if (key && value) {
          acc[key] = value
        }
      }
      return acc
    }, {})
  }

  const type = provider.serverType ? provider.serverType : 'tilelayer'
  // Proxying replaces the URL with a tile template, which would leave clients
  // without the document that describes the chart.
  const proxy = Boolean(provider.proxy) && !DOCUMENT_SOURCE_TYPES.has(type)

  const data = {
    identifier: id,
    name: provider.name,
    description: provider.description,
    bounds: [-180, -90, 180, 90],
    minzoom: Math.min(Math.max(MIN_ZOOM, provider.minzoom), MAX_ZOOM),
    maxzoom: Math.min(Math.max(MIN_ZOOM, provider.maxzoom), MAX_ZOOM),
    format: provider.format,
    scale: 250000,
    type,
    style: provider.style ? provider.style : null,
    v1: {
      tilemapUrl: proxy ? `~tilePath~/${id}/{z}/{x}/{y}` : provider.url,
      chartLayers: provider.layers ? provider.layers : null
    },
    v2: {
      url: proxy ? `~tilePath~/${id}/{z}/{x}/{y}` : provider.url,
      layers: provider.layers ? provider.layers : null
    },
    proxy,
    cacheEnabled: provider.cacheEnabled !== false,
    remoteUrl: proxy ? provider.url : null,
    headers: parseHeaders(provider.headers)
  }
  return data
}

// Builds the outward-facing view of a provider for either the v1 or v2 API.
// Copies non-private top-level fields, then overlays the version-specific
// block (v1 has tilemapUrl/chartLayers, v2 has url/layers), rewriting the
// tile-path placeholder. Intentionally a single shallow walk to keep
// per-metadata-request cost bounded.
//
// `name` and `description` go through stripHtml first: the webapp's
// Leaflet L.Control.Layers writes them into innerHTML, so a malicious
// .mbtiles shipping a metadata.name like
// `<img src=x onerror="..."> ` would execute in the admin's session.
// Server-side sanitisation lets the (vendored) UI keep its rendering
// path without per-call escaping.
const stripHtml = (s: string): string =>
  s
    // Drop tags entirely. We don't try to preserve any HTML — this is
    // chart metadata from a SQLite blob, not rich text.
    .replace(/<[^>]*>/g, '')
    // Belt-and-braces: collapse any standalone & < > so an unbalanced
    // input doesn't produce something the browser still treats as markup.
    .replace(/[<>]/g, '')

const sanitizeProvider = (
  provider: ChartProvider,
  version: 1 | 2 = 1
): SanitizedProvider => {
  const out: SanitizedProvider = {}
  for (const [key, value] of Object.entries(provider)) {
    if (key.startsWith('_') || key === 'v1' || key === 'v2') continue
    // remoteUrl / headers are the upstream proxy target and its request
    // headers — for token providers these are getters that resolve a live
    // bearer token. Clients fetch tiles through the proxy path (~tilePath~),
    // never the upstream directly, so these must not appear in the public
    // resources view; emitting them would leak the rotating credential.
    if (key === 'remoteUrl' || key === 'headers') continue
    // Defang any string field that the webapp might later render via
    // innerHTML (Leaflet L.Control.Layers, custom tooltips, etc).
    if (
      (key === 'name' || key === 'description') &&
      typeof value === 'string'
    ) {
      out[key] = stripHtml(value)
    } else {
      out[key] = value
    }
  }
  const v = version === 1 ? provider.v1 : provider.v2
  if (v) {
    for (const [key, value] of Object.entries(v)) {
      out[key] = value
    }
  }
  if (version === 1 && typeof out.tilemapUrl === 'string') {
    out.tilemapUrl = out.tilemapUrl.replace('~tilePath~', chartTilesPath)
  } else if (version === 2 && typeof out.url === 'string') {
    out.url = out.url.replace('~tilePath~', chartTilesPath)
  } else if (version === 2) {
    out.url = ''
  }
  return out
}

const ensureDirectoryExists = async (p: string) => {
  // mkdir with recursive:true is idempotent and skips the existsSync probe,
  // keeping startup off the sync-fs path.
  await fs.promises.mkdir(p, { recursive: true })
}
