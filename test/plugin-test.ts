/**
 * Integration tests for the charts plugin. Spins up an Express app,
 * registers the plugin, issues HTTP requests via chai-http, and asserts
 * responses against expected fixtures.
 */

import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import { gzipSync } from 'zlib'
import * as _ from 'lodash'
import express from 'express'
import { expect } from 'chai'
import { request } from 'chai-http'

// Short debounce so watcher-based tests don't wait 5s per assertion. Must be
// set before requiring the plugin so the module-level RELOAD_DEBOUNCE_MS picks
// it up. Using `import = require` keeps the assignment above this line in
// effect at module-evaluation time, while `import ... from` would be hoisted
// to the top of the file and run before the env var was set.
process.env.SK_CHARTS_RELOAD_DEBOUNCE_MS = '150'

import Plugin = require('../src/index')
import expectedCharts from './expected-charts.json'
import * as TileHelpers from '../src/chartDownloaderTileHelpers'
import { ChartSeedingManager } from '../src/chartDownloader'
import { rawVectorTile, writeVectorMbtiles } from './helpers/vectorMbtiles'

// Global before/after hooks so every test starts from a clean static-state
// baseline. ChartDownloader holds module-level static fields (nextJobId,
// CachingEnabled, CacheStatistics, lastDiskSpaceCheck, lastDiskSpaceResult)
// that survive plugin.stop() — by design in production but cross-test
// poison in a long mocha run.
beforeEach(() => {
  ChartSeedingManager.resetForTests()
})

// The Plugin interface from @signalk/server-api types `start` as
// `(config, restart) => void`, but charts-plugin's real implementation
// is async (the tests sequence on the returned promise). Wrap the type
// here so the test file can await / chain `.then` without fighting the
// upstream declaration.
type PluginInstance = {
  start: (settings: object) => Promise<void>
  stop: () => void
  schema?: () => unknown
}

// TestApp intentionally omits most of ServerAPI since these are
// integration tests that exercise only the HTTP surface, not the
// resource APIs. Cast through `unknown` to sidestep the full interface.
const asPluginApp = (app: TestApp): PluginInstance =>
  Plugin(
    app as unknown as Parameters<typeof Plugin>[0]
  ) as unknown as PluginInstance

// Slightly larger than the debounce, plus slack for the filesystem event to
// propagate and the reload to complete.
const RELOAD_WAIT_MS = 600
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

// Keep the watcher-test temp dir on the same drive as the repo. @signalk/mbtiles
// mangles Windows paths via url.parse (drive letter becomes the protocol), so
// a cross-drive path like C:\Users\...\Temp from a D:\ checkout fails to open.
const TMP_BASE = path.resolve(__dirname, '.tmp')

describe('GET /resources/charts', () => {
  let plugin: PluginInstance
  let testServer: http.Server
  let testApp: TestApp

  beforeEach(() =>
    createDefaultApp().then(({ app, server }) => {
      plugin = asPluginApp(app)
      testServer = server
      testApp = app
    })
  )
  afterEach((done) => {
    if (plugin && plugin.stop) plugin.stop()
    testServer.close(() => done())
  })

  it('returns all charts for default path', () => {
    return plugin
      .start({})
      .then(() => get(testServer, '/signalk/v1/api/resources/charts'))
      .then((result) => {
        expect(result.status).to.equal(200)
        const resultCharts = result.body
        expect(_.keys(resultCharts).length).to.deep.equal(3)
        expect(resultCharts).to.deep.equal(expectedCharts)
      })
  })

  it('handle canonical paths', () => {
    return plugin
      .start({
        chartPaths: ['charts', path.resolve(__dirname, 'charts').toString()]
      })
      .then(() => get(testServer, '/signalk/v1/api/resources/charts'))
      .then((result) => {
        expect(result.status).to.equal(200)
        const resultCharts = result.body
        expect(_.keys(resultCharts).length).to.deep.equal(3)
      })
  })

  it('returns all charts for multiple paths', () => {
    return plugin
      .start({ chartPaths: ['charts', 'charts-2'] })
      .then(() => get(testServer, '/signalk/v1/api/resources/charts'))
      .then((result) => {
        expect(result.status).to.equal(200)
        const resultCharts = result.body
        expect(_.keys(resultCharts).length).to.deep.equal(4)
        expect(resultCharts['test2']).not.to.equal(undefined)
      })
  })

  it('returns empty charts for custom path', () => {
    return plugin
      .start({ chartPaths: ['../src/'] })
      .then(() => get(testServer, '/signalk/v1/api/resources/charts'))
      .then((result) => {
        expect(result.status).to.equal(200)
        expect(result.body).to.deep.equal({})
      })
  })

  it('returns online chart providers', () => {
    return plugin
      .start({
        chartPaths: ['charts'],
        onlineChartProviders: [
          {
            name: 'Test Name',
            minzoom: 2,
            maxzoom: 15,
            format: 'jpg',
            url: 'https://example.com'
          }
        ]
      })
      .then(() => get(testServer, '/signalk/v1/api/resources/charts'))
      .then((result) => {
        // remoteUrl / headers are deliberately NOT exposed in the resources
        // view: for token providers they resolve a live bearer token, and
        // clients always fetch via the proxy tile path, never the upstream
        // directly. Their absence here is the regression guard for that.
        expect(result.body['test-name']).to.deep.equal({
          bounds: [-180, -90, 180, 90],
          format: 'jpg',
          identifier: 'test-name',
          maxzoom: 15,
          minzoom: 2,
          name: 'Test Name',
          proxy: false,
          cacheEnabled: true,
          scale: 250000,
          style: null,
          tilemapUrl: 'https://example.com',
          type: 'tilelayer',
          chartLayers: null
        })
        expect(result.body['test-name']).to.not.have.property('remoteUrl')
        expect(result.body['test-name']).to.not.have.property('headers')
      })
  })

  it('returns one chart', () => {
    const identifier = 'test'
    return plugin
      .start({})
      .then(() =>
        get(testServer, `/signalk/v1/api/resources/charts/${identifier}`)
      )
      .then((result) => {
        expect(result.status).to.equal(200)
        expect(result.body).to.deep.equal(
          expectedCharts[identifier as keyof typeof expectedCharts]
        )
      })
  })

  it('returns 404 for unknown chart', () => {
    return plugin
      .start({})
      .then(() => get(testServer, `/signalk/v1/api/resources/charts/foo`))
      .catch((e) => e.response)
      .then((result) => {
        expect(result.status).to.equal(404)
      })
  })
  it('publishes per-path chart counts in the plugin status banner (issue #8)', () => {
    return plugin.start({ chartPaths: ['charts', 'charts-2'] }).then(() => {
      expect(testApp.lastPluginStatus).to.equal(
        `Started - Found 4 charts: ${path.resolve(
          __dirname,
          'charts'
        )} (3), ${path.resolve(__dirname, 'charts-2')} (1)`
      )
    })
  })

  it('reports 0 charts from the configured path when the path is empty (issue #8)', () => {
    return plugin.start({ chartPaths: ['../src/'] }).then(() => {
      expect(testApp.lastPluginStatus).to.equal(
        `Started - Found 0 charts from ${path.resolve(__dirname, '../src')}`
      )
    })
  })

  it('includes online provider count in the status banner', () => {
    return plugin
      .start({
        chartPaths: ['charts'],
        onlineChartProviders: [
          {
            name: 'Test Name',
            minzoom: 2,
            maxzoom: 15,
            format: 'jpg',
            url: 'https://example.com'
          }
        ]
      })
      .then(() => {
        expect(testApp.lastPluginStatus).to.equal(
          `Started - Found 3 charts from ${path.resolve(
            __dirname,
            'charts'
          )} + 1 online provider`
        )
      })
  })

  it('config schema chartPaths description omits scan info before first start (issue #8)', () => {
    const schema = getChartPathsSchema(plugin)
    expect(schema.description).to.match(/^Path to find charts, relative to/)
    expect(schema.description).to.not.include('Last scan')
  })

  it('config schema chartPaths description shows per-path counts after load (issue #8)', () => {
    return plugin.start({ chartPaths: ['charts', 'charts-2'] }).then(() => {
      const schema = getChartPathsSchema(plugin)
      expect(schema.description).to.include(
        `Last scan: ${path.resolve(__dirname, 'charts')} (3 charts), ${path.resolve(__dirname, 'charts-2')} (1 chart)`
      )
    })
  })

  it('config schema chartPaths description reports zero charts when path is empty (issue #8)', () => {
    return plugin.start({ chartPaths: ['../src/'] }).then(() => {
      const schema = getChartPathsSchema(plugin)
      expect(schema.description).to.include(
        `Last scan: ${path.resolve(__dirname, '../src')} (0 charts)`
      )
    })
  })
})

describe('resource provider registration', () => {
  let plugin: PluginInstance
  let testServer: http.Server
  let testApp: TestApp

  beforeEach(() =>
    createDefaultApp().then(({ app, server }) => {
      plugin = asPluginApp(app)
      testServer = server
      testApp = app
    })
  )
  afterEach((done) => {
    if (plugin && plugin.stop) plugin.stop()
    testServer.close(() => done())
  })

  it('re-registers the charts resource provider after a stop/start cycle', async () => {
    await plugin.start({})
    expect(testApp.resourceProviderRegistrations).to.equal(1)

    plugin.stop()
    await plugin.start({})

    expect(testApp.resourceProviderRegistrations).to.equal(2)
  })
})

describe('GET /signalk/chart-tiles/:identifier/:z/:x/:y', () => {
  let plugin: PluginInstance
  let testServer: http.Server

  beforeEach(() =>
    createDefaultApp().then(({ app, server }) => {
      plugin = asPluginApp(app)
      testServer = server
    })
  )
  afterEach((done) => {
    if (plugin && plugin.stop) plugin.stop()
    testServer.close(() => done())
  })

  it('returns correct tile from MBTiles file', () => {
    return plugin
      .start({})
      .then(() => get(testServer, '/signalk/chart-tiles/test/4/5/6'))
      .then((response) => {
        // unpacked-tiles contains same tiles as the test.mbtiles file
        expectTileResponse(
          response,
          'charts/unpacked-tiles/4/5/6.png',
          'image/png'
        )
      })
  })

  it('returns correct tile from directory', () => {
    return plugin
      .start({})
      .then(() => get(testServer, '/signalk/chart-tiles/unpacked-tiles/4/4/6'))
      .then((response) => {
        expectTileResponse(
          response,
          'charts/unpacked-tiles/4/4/6.png',
          'image/png'
        )
      })
  })

  it('returns correct tile from TMS directory', () => {
    // Y-coordinate flipped
    return plugin
      .start({})
      .then(() => get(testServer, '/signalk/chart-tiles/tms-tiles/5/17/10'))
      .then((response) => {
        expectTileResponse(
          response,
          'charts/tms-tiles/5/17/21.png',
          'image/png'
        )
      })
  })

  it('returns 404 for missing tile', () => {
    // Valid in-grid coordinates (2^5 = 32) but no file on disk: the TMS
    // fixture only ships a small band in x/y.
    return plugin
      .start({})
      .then(() => get(testServer, '/signalk/chart-tiles/tms-tiles/5/10/10'))
      .catch((e) => e.response)
      .then((response) => {
        expect(response.status).to.equal(404)
      })
  })

  it('returns 404 for wrong chart identifier', () => {
    return plugin
      .start({})
      .then(() => get(testServer, '/signalk/chart-tiles/foo/4/4/6'))
      .catch((e) => e.response)
      .then((response) => {
        expect(response.status).to.equal(404)
      })
  })

  // Tile coordinate validation: out-of-range z / x / y. validateTileCoords
  // covers both the non-numeric path (parseInt -> NaN) and the
  // non-negative-but-bogus range (zoom above MAX_ZOOM, x or y at or above
  // 2^z). z=0 is accepted because Leaflet's default minZoom is 0 — rejecting
  // it would break legitimate framing requests from standard map clients.
  it('accepts z=0 (Leaflet default minZoom) and 404s when the tile is absent', () => {
    return plugin
      .start({})
      .then(() => get(testServer, '/signalk/chart-tiles/unpacked-tiles/0/0/0'))
      .catch((e) => e.response)
      .then((response) => {
        expect(response.status).to.equal(404)
      })
  })

  it('returns 400 for zoom above MAX_ZOOM (z=25)', () => {
    return plugin
      .start({})
      .then(() => get(testServer, '/signalk/chart-tiles/unpacked-tiles/25/0/0'))
      .catch((e) => e.response)
      .then((response) => {
        expect(response.status).to.equal(400)
      })
  })

  it('returns 400 for x at the zoom boundary (x = 2^z)', () => {
    // at z=4, valid x range is [0, 15]; x=16 is out of range
    return plugin
      .start({})
      .then(() => get(testServer, '/signalk/chart-tiles/unpacked-tiles/4/16/0'))
      .catch((e) => e.response)
      .then((response) => {
        expect(response.status).to.equal(400)
      })
  })

  it('returns 400 for y at the zoom boundary (y = 2^z)', () => {
    return plugin
      .start({})
      .then(() => get(testServer, '/signalk/chart-tiles/unpacked-tiles/4/0/16'))
      .catch((e) => e.response)
      .then((response) => {
        expect(response.status).to.equal(400)
      })
  })
})

describe('vector charts', () => {
  let plugin: PluginInstance
  let testServer: http.Server
  let upstream: http.Server | undefined
  let root: string
  // The v2 API is served by the Signal K server through this callback.
  let listV2Charts:
    (() => Promise<Record<string, Record<string, unknown>>>) | undefined

  beforeEach(async () => {
    const { app, server } = await createDefaultApp()
    listV2Charts = undefined
    Object.assign(app, {
      registerResourceProvider: (provider: {
        methods: { listResources: NonNullable<typeof listV2Charts> }
      }) => {
        listV2Charts = provider.methods.listResources
      }
    })
    plugin = asPluginApp(app)
    testServer = server
    upstream = undefined
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'charts-vector-'))
  })
  afterEach(async () => {
    plugin.stop()
    // MBTiles.close completes on setImmediate; Windows refuses to delete an
    // open SQLite file.
    await new Promise<void>((resolve) => setImmediate(resolve))
    for (const server of [testServer, upstream]) {
      if (server) await new Promise((resolve) => server.close(resolve))
    }
    fs.rmSync(root, { recursive: true, force: true })
  })

  // fetch exposes the headers as sent and undoes Content-Encoding the way a
  // browser does, so a wrong header shows up as an undecoded body.
  const fetchTile = async (id: string) => {
    const response = await fetch(
      `http://localhost:${serverPort(testServer)}/signalk/chart-tiles/${id}/0/0/0`
    )
    return {
      status: response.status,
      type: response.headers.get('content-type'),
      encoding: response.headers.get('content-encoding'),
      cacheControl: response.headers.get('cache-control'),
      body: Buffer.from(await response.arrayBuffer())
    }
  }

  for (const format of ['pbf', 'mvt']) {
    it(`serves a local S-57 chart of gzipped ${format} tiles`, async () => {
      writeVectorMbtiles(path.join(root, 'enc.mbtiles'), ['DEPARE'], { format })
      await plugin.start({ chartPaths: [root], cachePath: root })

      const { body } = await get(testServer, '/signalk/v1/api/resources/charts')
      expect(body.enc).to.include({ type: 'S-57', format })
      expect(body.enc.chartLayers).to.deep.equal(['DEPARE'])

      const tile = await fetchTile('enc')
      expect(tile.status).to.equal(200)
      expect(tile.type).to.equal('application/x-protobuf')
      expect(tile.encoding).to.equal('gzip')
      expect(tile.body.equals(rawVectorTile('DEPARE'))).to.equal(true)
    })
  }

  const startDirectory = async (format: string, tile: Buffer) => {
    const chart = path.join(root, 'tiles')
    fs.mkdirSync(path.join(chart, '0/0'), { recursive: true })
    fs.writeFileSync(
      path.join(chart, 'metadata.json'),
      JSON.stringify({ name: 'Tiles', format })
    )
    fs.writeFileSync(path.join(chart, `0/0/0.${format}`), tile)
    await plugin.start({ chartPaths: [root], cachePath: root })
  }

  it('serves webp tiles from a directory', async () => {
    await startDirectory('webp', Buffer.from('image'))
    const tile = await fetchTile('tiles')
    expect(tile.status).to.equal(200)
    expect(tile.type).to.equal('image/webp')
    expect(tile.body.toString()).to.equal('image')
  })

  for (const format of ['pbf', 'mvt']) {
    // Unpacking an MBTiles file leaves its tiles gzipped; tippecanoe can also
    // write them uncompressed.
    for (const gzipped of [true, false]) {
      it(`serves ${gzipped ? 'gzipped' : 'plain'} ${format} tiles from a directory`, async () => {
        const plain = rawVectorTile('water')
        await startDirectory(format, gzipped ? gzipSync(plain) : plain)
        const { body } = await get(
          testServer,
          '/signalk/v1/api/resources/charts'
        )
        expect(body.tiles.type).to.equal('tilelayer')
        const tile = await fetchTile('tiles')
        expect(tile.status).to.equal(200)
        expect(tile.type).to.equal('application/x-protobuf')
        expect(tile.encoding).to.equal(gzipped ? 'gzip' : null)
        expect(tile.cacheControl).to.equal('public, max-age=7776000')
        expect(tile.body.equals(plain)).to.equal(true)
      })
    }
  }

  it('returns 404 for a vector tile missing from a directory', async () => {
    await startDirectory('pbf', rawVectorTile('water'))
    const response = await get(testServer, '/signalk/chart-tiles/tiles/1/0/0')
    expect(response.status).to.equal(404)
  })

  it('returns 404 when a file sits where the zoom directory should be', async () => {
    await startDirectory('pbf', rawVectorTile('water'))
    fs.writeFileSync(path.join(root, 'tiles/1'), '')
    const response = await get(testServer, '/signalk/chart-tiles/tiles/1/0/0')
    expect(response.status).to.equal(404)
  })

  const startProxy = async (
    format: string,
    body: Buffer,
    upstreamHeaders: http.OutgoingHttpHeaders = {}
  ) => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        ...upstreamHeaders
      })
      res.end(body)
    })
    upstream = server
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    await plugin.start({
      chartPaths: [path.resolve(__dirname, '../src')],
      cachePath: root,
      onlineChartProviders: [
        {
          name: 'Remote',
          minzoom: 1,
          maxzoom: 5,
          format,
          url: `http://127.0.0.1:${serverPort(server)}/{z}/{x}/{y}`,
          proxy: true
        }
      ]
    })
  }

  const raw = rawVectorTile('water')

  for (const format of ['pbf', 'mvt', 'PBF']) {
    it(`labels proxied ${format} tiles as vector tiles`, async () => {
      await startProxy(format, raw)
      const tile = await fetchTile('remote')
      expect(tile.type).to.equal('application/x-protobuf')
      expect(tile.encoding).to.equal(null)
      expect(tile.body.equals(raw)).to.equal(true)
    })
  }

  // Static hosts often store tiles gzipped and send them without saying so.
  it('declares the encoding of tiles the upstream sent gzipped but unlabelled', async () => {
    await startProxy('pbf', gzipSync(raw))
    const tile = await fetchTile('remote')
    expect(tile.encoding).to.equal('gzip')
    expect(tile.body.equals(raw)).to.equal(true)
  })

  it('does not declare an encoding the proxy fetch already undid', async () => {
    await startProxy('pbf', gzipSync(raw), { 'Content-Encoding': 'gzip' })
    const tile = await fetchTile('remote')
    expect(tile.encoding).to.equal(null)
    expect(tile.body.equals(raw)).to.equal(true)
  })

  it('keeps the image content type for proxied raster tiles', async () => {
    await startProxy('png', Buffer.from('image'))
    const tile = await fetchTile('remote')
    expect(tile.type).to.equal('image/png')
    expect(tile.encoding).to.equal(null)
  })

  for (const serverType of ['mapstyleJSON', 'tileJSON']) {
    it(`hands out the ${serverType} URL itself when the proxy is enabled`, async () => {
      const url = 'https://example.com/chart.json'
      await plugin.start({
        chartPaths: [path.resolve(__dirname, '../src')],
        cachePath: root,
        onlineChartProviders: [
          {
            name: 'Document',
            minzoom: 1,
            maxzoom: 5,
            format: 'pbf',
            serverType,
            url,
            proxy: true
          }
        ]
      })
      const v1 = await get(testServer, '/signalk/v1/api/resources/charts')
      expect(v1.body.document).to.include({ tilemapUrl: url, proxy: false })
      const v2 = await listV2Charts!()
      expect(v2.document).to.include({ url, proxy: false })
      // No tile cache is created for a chart without tiles of its own.
      expect(fs.readdirSync(root)).to.deep.equal([])
    })
  }
})

describe('chart folder watcher', function () {
  this.timeout(10000)
  let plugin: PluginInstance
  let testServer: http.Server
  let tmpDir: string
  const fixtureMbtiles = path.resolve(__dirname, 'charts/test.mbtiles')

  beforeEach(() => {
    fs.mkdirSync(TMP_BASE, { recursive: true })
    return createDefaultApp().then(({ app, server }) => {
      plugin = asPluginApp(app)
      testServer = server
      tmpDir = fs.mkdtempSync(path.join(TMP_BASE, 'watch-'))
    })
  })
  afterEach((done) => {
    if (plugin && plugin.stop) plugin.stop()
    testServer.close(() => {
      // Give Windows a moment to release any file handles we just closed.
      setTimeout(() => {
        try {
          fs.rmSync(tmpDir, {
            recursive: true,
            force: true,
            maxRetries: 5,
            retryDelay: 50
          })
        } catch {
          // best-effort cleanup
        }
        done()
      }, 50)
    })
  })

  it('picks up a new chart file added after startup', async () => {
    await plugin.start({ chartPaths: [tmpDir] })
    let response = await get(testServer, '/signalk/v1/api/resources/charts')
    expect(Object.keys(response.body).length).to.equal(0)

    fs.copyFileSync(fixtureMbtiles, path.join(tmpDir, 'added.mbtiles'))
    await wait(RELOAD_WAIT_MS)

    response = await get(testServer, '/signalk/v1/api/resources/charts')
    expect(Object.keys(response.body)).to.include('added')
  })

  it('drops a chart that has been deleted', async () => {
    // Use a directory-based chart (TMS tiles) rather than an .mbtiles file.
    // Deleting an open SQLite file is blocked on Windows; directories aren't,
    // so this exercises the watcher's "removal" path without being tangled up
    // in node:sqlite file-locking behavior.
    const tmsSrc = path.resolve(__dirname, 'charts/tms-tiles')
    const tmsDst = path.join(tmpDir, 'deleteme')
    fs.cpSync(tmsSrc, tmsDst, { recursive: true })

    await plugin.start({ chartPaths: [tmpDir] })
    let response = await get(testServer, '/signalk/v1/api/resources/charts')
    expect(Object.keys(response.body)).to.include('deleteme')

    fs.rmSync(tmsDst, { recursive: true, force: true })
    await wait(RELOAD_WAIT_MS)

    response = await get(testServer, '/signalk/v1/api/resources/charts')
    expect(Object.keys(response.body)).to.not.include('deleteme')
  })

  it('discovers charts in nested subdirectories', async () => {
    const region = path.join(tmpDir, 'region-a')
    fs.mkdirSync(region)
    fs.copyFileSync(fixtureMbtiles, path.join(region, 'nested.mbtiles'))

    await plugin.start({ chartPaths: [tmpDir] })
    const response = await get(testServer, '/signalk/v1/api/resources/charts')
    expect(Object.keys(response.body)).to.include('nested')
  })

  it('picks up a chart added to a nested subdirectory after startup', async () => {
    const region = path.join(tmpDir, 'region-b')
    fs.mkdirSync(region)
    await plugin.start({ chartPaths: [tmpDir] })

    fs.copyFileSync(fixtureMbtiles, path.join(region, 'late.mbtiles'))
    await wait(RELOAD_WAIT_MS)

    const response = await get(testServer, '/signalk/v1/api/resources/charts')
    expect(Object.keys(response.body)).to.include('late')
  })

  it('ignores invalid files without dropping good charts', async () => {
    fs.copyFileSync(fixtureMbtiles, path.join(tmpDir, 'stable.mbtiles'))
    await plugin.start({ chartPaths: [tmpDir] })

    let response = await get(testServer, '/signalk/v1/api/resources/charts')
    expect(Object.keys(response.body)).to.include('stable')

    // An .mbtiles file that isn't a valid SQLite database. openMbtilesFile
    // rejects it, but that shouldn't take out the 'stable' chart already loaded.
    fs.writeFileSync(path.join(tmpDir, 'broken.mbtiles'), 'not a sqlite db')
    await wait(RELOAD_WAIT_MS)

    response = await get(testServer, '/signalk/v1/api/resources/charts')
    expect(Object.keys(response.body)).to.include('stable')
    expect(Object.keys(response.body)).to.not.include('broken')
  })
})

describe('proxy tile caching policy', () => {
  let plugin: PluginInstance
  let testServer: http.Server
  let upstream: http.Server
  let cachePath: string
  let tileRequests: number
  let tokenRequests: number
  let upstreamStatus: number
  let receivedHeader: string | string[] | undefined
  let receivedUrl: string | undefined
  let resourceRegistrations: number
  // While set, tile responses wait for releaseTiles(), so a seeding job
  // stays running.
  let holdTiles: boolean
  let heldTiles: Array<() => void>
  const releaseTiles = () => {
    holdTiles = false
    for (const respond of heldTiles.splice(0)) respond()
  }

  beforeEach(async () => {
    const { app, server } = await createDefaultApp()
    resourceRegistrations = 0
    holdTiles = false
    heldTiles = []
    Object.assign(app.config, { version: '2.33.0' })
    Object.assign(app, {
      registerResourceProvider: () => resourceRegistrations++
    })
    plugin = asPluginApp(app)
    testServer = server
    cachePath = fs.mkdtempSync(path.join(os.tmpdir(), 'charts-proxy-policy-'))
    tileRequests = 0
    tokenRequests = 0
    upstreamStatus = 200
    upstream = http.createServer((req, res) => {
      if (req.url === '/token') {
        tokenRequests++
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ access: 'test-token' }))
        return
      }
      tileRequests++
      receivedHeader = req.headers['x-chart-test']
      receivedUrl = req.url
      const body = `tile-${tileRequests}`
      const respond = () => {
        res.writeHead(upstreamStatus, { 'Content-Type': 'image/png' })
        res.end(body)
      }
      if (holdTiles) heldTiles.push(respond)
      else respond()
    })
    await new Promise<void>((resolve) =>
      upstream.listen(0, '127.0.0.1', resolve)
    )
  })

  afterEach(async () => {
    releaseTiles()
    // Wait for the cache handle to close: Windows refuses to delete an open
    // SQLite file.
    await stop()
    await Promise.all(
      [testServer, upstream].map(
        (server) =>
          new Promise<void>((resolve) => server.close(() => resolve()))
      )
    )
    fs.rmSync(cachePath, { recursive: true, force: true })
  })

  const tileRoute = '/signalk/chart-tiles/proxy-policy/4/5/6'
  const cachedTile = fs.readFileSync(
    path.join(__dirname, 'charts/unpacked-tiles/4/5/6.png')
  )
  const cacheFile = () =>
    path.join(cachePath, '.working/proxy-policy/cache.mbtiles')
  const installCachedFixture = () => {
    fs.mkdirSync(path.dirname(cacheFile()), { recursive: true })
    fs.copyFileSync(path.join(__dirname, 'charts/test.mbtiles'), cacheFile())
  }
  const stop = async () => {
    plugin.stop()
    // MBTiles.close completes on setImmediate; wait before inspecting/reopening it.
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
  const start = (cacheEnabled?: boolean) =>
    plugin.start({
      chartPaths: [path.resolve(__dirname, '../src')],
      cachePath,
      onlineChartProviders: [
        {
          name: 'Proxy policy',
          format: 'png',
          serverType: 'tilelayer',
          minzoom: 1,
          maxzoom: 5,
          proxy: true,
          ...(cacheEnabled === undefined ? {} : { cacheEnabled }),
          url: `http://127.0.0.1:${serverPort(upstream)}/{z}/{x}/{y}.png`,
          headers: ['X-Chart-Test: preserved']
        }
      ]
    })

  for (const policy of [undefined, true]) {
    it(`keeps persistent caching when cacheEnabled is ${policy}`, async () => {
      await start(policy)
      const first = await get(testServer, tileRoute)
      expect(first.status).to.equal(200)
      expect(fs.existsSync(cacheFile())).to.equal(true)
      await stop()
      installCachedFixture()
      await start(policy)
      const second = await get(testServer, tileRoute)
      expect(second.status).to.equal(200)
      expect(second.body.equals(cachedTile)).to.equal(true)
      expect(tileRequests).to.equal(1)
    })
  }

  it('fetches every request through the proxy without creating a tile cache', async () => {
    await start(false)
    const charts = await get(testServer, '/signalk/v1/api/resources/charts')
    expect(charts.body['proxy-policy'].tilemapUrl).to.equal(
      tileRoute.replace('4/5/6', '{z}/{x}/{y}')
    )
    expect(charts.body['proxy-policy'].cacheEnabled).to.equal(false)
    const first = await get(testServer, tileRoute)
    const second = await get(testServer, tileRoute)
    expect(first.status).to.equal(200)
    expect(first.body.toString()).to.equal('tile-1')
    expect(second.status).to.equal(200)
    expect(second.body.toString()).to.equal('tile-2')
    expect(receivedHeader).to.equal('preserved')
    expect(receivedUrl).to.equal('/4/5/6.png')
    expect(tileRequests).to.equal(2)
    expect(fs.readdirSync(cachePath)).to.deep.equal([])
  })

  it('ignores an existing cache without changing it, and can enable it again', async () => {
    installCachedFixture()
    const cachedBytes = fs.readFileSync(cacheFile())
    await start(false)
    const response = await get(testServer, tileRoute)
    expect(response.status).to.equal(200)
    expect(response.body.toString()).to.equal('tile-1')
    expect(fs.readFileSync(cacheFile()).equals(cachedBytes)).to.equal(true)
    await stop()
    await start(true)
    const restored = await get(testServer, tileRoute)
    expect(restored.body.equals(cachedTile)).to.equal(true)
    expect(tileRequests).to.equal(1)
    expect(resourceRegistrations).to.equal(2)
  })

  it('reports an upstream failure without falling back to cached tiles', async () => {
    installCachedFixture()
    await start(false)
    upstreamStatus = 500
    const response = await get(testServer, tileRoute)
    expect(response.status).to.equal(502)
    expect(tileRequests).to.equal(1)
    const stats = await get(testServer, '/signalk/chart-tiles/cache/stats')
    expect(stats.body['proxy-policy'].failures).to.equal(1)
  })

  it('rejects seeding and migration while tile caching is disabled', async () => {
    await start(false)
    for (const route of ['proxy-policy', 'proxy-policy/migrate']) {
      const response = await request
        .execute(testServer)
        .post(`/signalk/chart-tiles/cache/${route}`)
        .send({
          maxZoom: 2,
          bbox: { minLon: 0, minLat: 0, maxLon: 1, maxLat: 1 }
        })
      expect(response.status).to.equal(400)
      expect(response.text).to.match(/caching disabled|caching is disabled/i)
    }
    expect(fs.readdirSync(cachePath)).to.deep.equal([])
    expect(tileRequests).to.equal(0)
  })

  // A cache that holds a provider's "access blocked" image keeps serving it,
  // because the cache is read before the network. Clearing the cache is how
  // the user gets real tiles again once the cause is fixed.
  it('clears the cache so every tile is fetched from the remote again', async () => {
    installCachedFixture()
    await start(true)
    const cached = await get(testServer, tileRoute)
    expect(cached.body.equals(cachedTile)).to.equal(true)
    expect(tileRequests).to.equal(0)

    const cleared = await request
      .execute(`http://localhost:${serverPort(testServer)}`)
      .delete('/signalk/chart-tiles/cache/proxy-policy')
    expect(cleared.status).to.equal(200)
    expect(cleared.body.provider).to.equal('proxy-policy')
    expect(cleared.body.deletedTiles).to.be.greaterThan(0)

    const fetched = await get(testServer, tileRoute)
    expect(fetched.status).to.equal(200)
    expect(fetched.body.toString()).to.equal('tile-1')
    expect(tileRequests).to.equal(1)
  })

  it('refuses to clear the cache while a seeding job for it runs', async function () {
    // The job checks free disk space before its first fetch, which spawns a
    // process on Windows.
    this.timeout(15000)
    await start(true)
    holdTiles = true
    const job = await request
      .execute(`http://localhost:${serverPort(testServer)}`)
      .post('/signalk/chart-tiles/cache/proxy-policy')
      .send({
        action: 'start',
        maxZoom: '2',
        bbox: { minLon: 0, minLat: 0, maxLon: 1, maxLat: 1 }
      })
    expect(job.status).to.equal(202)
    // The job is running once its first tile request reached the upstream.
    const deadline = Date.now() + 10000
    while (heldTiles.length === 0 && Date.now() < deadline) await wait(10)
    expect(heldTiles.length).to.be.greaterThan(0)

    const refused = await request
      .execute(`http://localhost:${serverPort(testServer)}`)
      .delete('/signalk/chart-tiles/cache/proxy-policy')
    expect(refused.status).to.equal(409)
  })

  it('reports clearing an unknown or uncached provider as an error', async () => {
    await start(false)
    const uncached = await request
      .execute(`http://localhost:${serverPort(testServer)}`)
      .delete('/signalk/chart-tiles/cache/proxy-policy')
    expect(uncached.status).to.equal(400)
    expect(uncached.text).to.match(/caching is disabled/i)
    const unknown = await request
      .execute(`http://localhost:${serverPort(testServer)}`)
      .delete('/signalk/chart-tiles/cache/does-not-exist')
    expect(unknown.status).to.equal(404)
  })

  it('keeps token authentication when only the tile cache is disabled', async () => {
    const base = `http://127.0.0.1:${serverPort(upstream)}`
    await plugin.start({
      chartPaths: [path.resolve(__dirname, '../src')],
      cachePath,
      tokenProviders: [
        {
          identifier: 'proxy-policy',
          name: 'Token proxy',
          format: 'png',
          cacheEnabled: false,
          tokenEndpoint: { url: `${base}/token`, ttlSeconds: 600 },
          tile: {
            url: `${base}/{z}/{x}/{y}.png`,
            headers: { 'X-Chart-Test': '{token.access}' }
          }
        }
      ]
    })
    for (let i = 0; i < 2; i++) {
      const response = await get(testServer, tileRoute)
      expect(response.status).to.equal(200)
    }
    expect(tileRequests).to.equal(2)
    expect(tokenRequests).to.equal(1)
    expect(receivedHeader).to.equal('test-token')
    expect(fs.readdirSync(cachePath)).to.deep.equal([])
  })
})

describe('tile cache HTTP endpoints', () => {
  let plugin: PluginInstance
  let testServer: http.Server
  const proxyProvider = {
    name: 'Proxy Test',
    minzoom: 3,
    maxzoom: 5,
    format: 'png',
    url: 'https://example.com/{z}/{x}/{y}.png',
    proxy: true
  }
  // A proxied vector-style source: appears as a chart resource but has no tile
  // pyramid to seed. Reproduces the mapstyleJSON case from issue #104.
  const mapStyleProvider = {
    name: 'Style Test',
    minzoom: 3,
    maxzoom: 5,
    format: 'png',
    url: 'https://example.com/style.json',
    serverType: 'mapstyleJSON',
    proxy: true
  }
  // A non-proxy provider has no upstream cache to seed.
  const directProvider = {
    name: 'Direct Test',
    minzoom: 3,
    maxzoom: 5,
    format: 'png',
    url: 'https://example.com/{z}/{x}/{y}.png',
    proxy: false
  }

  beforeEach(() =>
    createDefaultApp().then(({ app, server }) => {
      plugin = asPluginApp(app)
      testServer = server
    })
  )
  afterEach((done) => {
    if (plugin && plugin.stop) plugin.stop()
    testServer.close(() => done())
  })

  it('POST /cache/:identifier returns 404 when the provider is unknown', async () => {
    await plugin.start({ onlineChartProviders: [proxyProvider] })
    const res = await request
      .execute(`http://localhost:${serverPort(testServer)}`)
      .post('/signalk/chart-tiles/cache/does-not-exist')
      .send({
        maxZoom: '5',
        bbox: { minLon: 0, minLat: 0, maxLon: 1, maxLat: 1 }
      })
      .catch((e: any) => e.response)
    expect(res.status).to.equal(404)
  })

  it('POST /cache/:identifier returns 400 when maxZoom is missing', async () => {
    await plugin.start({ onlineChartProviders: [proxyProvider] })
    const res = await request
      .execute(`http://localhost:${serverPort(testServer)}`)
      .post('/signalk/chart-tiles/cache/proxy-test')
      .send({ bbox: { minLon: 0, minLat: 0, maxLon: 1, maxLat: 1 } })
      .catch((e: any) => e.response)
    expect(res.status).to.equal(400)
  })

  // Zoom-validation checks run before bbox/tile inspection so the caller gets
  // the most-specific rejection instead of a generic 500 from a downstream
  // NaN-in-tile-math failure.
  it('POST /cache/:identifier returns 400 for non-numeric maxZoom', async () => {
    await plugin.start({ onlineChartProviders: [proxyProvider] })
    const res = await request
      .execute(`http://localhost:${serverPort(testServer)}`)
      .post('/signalk/chart-tiles/cache/proxy-test')
      .send({
        maxZoom: 'banana',
        bbox: { minLon: 0, minLat: 0, maxLon: 1, maxLat: 1 }
      })
      .catch((e) => e.response)
    expect(res.status).to.equal(400)
  })

  it('POST /cache/:identifier returns 400 for maxZoom above 24', async () => {
    await plugin.start({ onlineChartProviders: [proxyProvider] })
    const res = await request
      .execute(`http://localhost:${serverPort(testServer)}`)
      .post('/signalk/chart-tiles/cache/proxy-test')
      .send({
        maxZoom: '25',
        bbox: { minLon: 0, minLat: 0, maxLon: 1, maxLat: 1 }
      })
      .catch((e) => e.response)
    expect(res.status).to.equal(400)
  })

  it('POST /cache/:identifier returns 400 for inverted bbox (minLat > maxLat)', async () => {
    await plugin.start({ onlineChartProviders: [proxyProvider] })
    const res = await request
      .execute(`http://localhost:${serverPort(testServer)}`)
      .post('/signalk/chart-tiles/cache/proxy-test')
      .send({
        maxZoom: '5',
        bbox: { minLon: 0, minLat: 10, maxLon: 1, maxLat: 5 }
      })
      .catch((e) => e.response)
    expect(res.status).to.equal(400)
  })

  it('POST /cache/:identifier returns 400 for out-of-range latitude', async () => {
    await plugin.start({ onlineChartProviders: [proxyProvider] })
    const res = await request
      .execute(`http://localhost:${serverPort(testServer)}`)
      .post('/signalk/chart-tiles/cache/proxy-test')
      .send({
        maxZoom: '5',
        bbox: { minLon: 0, minLat: -91, maxLon: 1, maxLat: 90 }
      })
      .catch((e: any) => e.response)
    expect(res.status).to.equal(400)
  })

  it('POST /cache/:identifier returns 400 for out-of-range longitude', async () => {
    await plugin.start({ onlineChartProviders: [proxyProvider] })
    const res = await request
      .execute(`http://localhost:${serverPort(testServer)}`)
      .post('/signalk/chart-tiles/cache/proxy-test')
      .send({
        maxZoom: '5',
        bbox: { minLon: -181, minLat: 0, maxLon: 181, maxLat: 10 }
      })
      .catch((e: any) => e.response)
    expect(res.status).to.equal(400)
  })

  it('POST /cache/:identifier returns 400 for non-finite bbox value', async () => {
    await plugin.start({ onlineChartProviders: [proxyProvider] })
    const res = await request
      .execute(`http://localhost:${serverPort(testServer)}`)
      .post('/signalk/chart-tiles/cache/proxy-test')
      .send({
        maxZoom: '5',
        bbox: { minLon: 'nope', minLat: 0, maxLon: 1, maxLat: 1 }
      })
      .catch((e) => e.response)
    expect(res.status).to.equal(400)
  })

  it('POST /cache/:identifier returns 400 when no region/bbox is given', async () => {
    await plugin.start({ onlineChartProviders: [proxyProvider] })
    const res = await request
      .execute(`http://localhost:${serverPort(testServer)}`)
      .post('/signalk/chart-tiles/cache/proxy-test')
      .send({ maxZoom: '5' })
      .catch((e) => e.response)
    expect(res.status).to.equal(400)
  })

  it('POST /cache/:identifier returns 202 with the new job info', async () => {
    await plugin.start({ onlineChartProviders: [proxyProvider] })
    const res = await request
      .execute(`http://localhost:${serverPort(testServer)}`)
      .post('/signalk/chart-tiles/cache/proxy-test')
      .send({
        maxZoom: '5',
        bbox: { minLon: 0, minLat: 0, maxLon: 1, maxLat: 1 }
      })
    expect(res.status).to.equal(202)
    expect(res.body).to.include.keys(['id', 'totalTiles', 'status'])
    // Init populates the tile set; totalTiles must be non-zero before the
    // response so a follow-up POST /cache/jobs/:id { action: 'start' } can
    // act on a known shape.
    expect(res.body.totalTiles).to.be.greaterThan(0)
    // No auto-start: seeding is an explicit second step.
    expect(res.body.downloadedTiles).to.equal(0)
  })

  it('POST /cache/:identifier returns 400 for a mapstyleJSON provider', async () => {
    // Issue #104: the chart is a valid resource and shows up in clients, but it
    // has no raster tiles to prefetch, so the seed request must be rejected with
    // a clear reason rather than spawning a doomed job.
    await plugin.start({ onlineChartProviders: [mapStyleProvider] })
    const res = await request
      .execute(`http://localhost:${serverPort(testServer)}`)
      .post('/signalk/chart-tiles/cache/style-test')
      .send({
        maxZoom: '5',
        bbox: { minLon: 0, minLat: 0, maxLon: 1, maxLat: 1 }
      })
      .catch((e) => e.response)
    expect(res.status).to.equal(400)
    expect(res.text).to.include('mapstyleJSON')
  })

  it('POST /cache/:identifier returns 400 for a non-proxy provider', async () => {
    await plugin.start({ onlineChartProviders: [directProvider] })
    const res = await request
      .execute(`http://localhost:${serverPort(testServer)}`)
      .post('/signalk/chart-tiles/cache/direct-test')
      .send({
        maxZoom: '5',
        bbox: { minLon: 0, minLat: 0, maxLon: 1, maxLat: 1 }
      })
      .catch((e) => e.response)
    expect(res.status).to.equal(400)
  })

  it('POST /cache/jobs/:id returns 400 on a non-numeric job id', async () => {
    await plugin.start({ onlineChartProviders: [proxyProvider] })
    const res = await request
      .execute(`http://localhost:${serverPort(testServer)}`)
      .post('/signalk/chart-tiles/cache/jobs/not-a-number')
      .send({ action: 'start' })
      .catch((e) => e.response)
    expect(res.status).to.equal(400)
  })

  it('POST /cache/jobs/:id returns 404 for an unknown job', async () => {
    await plugin.start({ onlineChartProviders: [proxyProvider] })
    const res = await request
      .execute(`http://localhost:${serverPort(testServer)}`)
      .post('/signalk/chart-tiles/cache/jobs/99999')
      .send({ action: 'start' })
      .catch((e) => e.response)
    expect(res.status).to.equal(404)
  })

  it('POST /cache/jobs/:id returns 400 for a missing action', async () => {
    await plugin.start({ onlineChartProviders: [proxyProvider] })
    const createRes = await request
      .execute(`http://localhost:${serverPort(testServer)}`)
      .post('/signalk/chart-tiles/cache/proxy-test')
      .send({
        maxZoom: '4',
        bbox: { minLon: 0, minLat: 0, maxLon: 1, maxLat: 1 }
      })
    expect(createRes.status).to.equal(202)
    const jobId = createRes.body.id

    const res = await request
      .execute(`http://localhost:${serverPort(testServer)}`)
      .post(`/signalk/chart-tiles/cache/jobs/${jobId}`)
      .send({})
      .catch((e) => e.response)
    expect(res.status).to.equal(400)
  })

  it('POST /cache/jobs/:id returns 400 for an unknown action', async () => {
    await plugin.start({ onlineChartProviders: [proxyProvider] })
    const createRes = await request
      .execute(`http://localhost:${serverPort(testServer)}`)
      .post('/signalk/chart-tiles/cache/proxy-test')
      .send({
        maxZoom: '4',
        bbox: { minLon: 0, minLat: 0, maxLon: 1, maxLat: 1 }
      })
    const jobId = createRes.body.id

    const res = await request
      .execute(`http://localhost:${serverPort(testServer)}`)
      .post(`/signalk/chart-tiles/cache/jobs/${jobId}`)
      .send({ action: 'detonate' })
      .catch((e) => e.response)
    expect(res.status).to.equal(400)
  })

  it('GET /cache/stats returns a per-provider stats object', async () => {
    await plugin.start({ onlineChartProviders: [proxyProvider] })
    const res = await request
      .execute(`http://localhost:${serverPort(testServer)}`)
      .get('/signalk/chart-tiles/cache/stats')
    expect(res.status).to.equal(200)
    // Body shape is `{ <providerId>: { requests, hits, misses, failures } }`.
    // Stats accumulate as tiles are fetched; an idle test just verifies the
    // shape (object with expected keys per provider, or an empty {}).
    expect(res.body).to.be.an('object')
  })

  it('GET /cache/regions returns an empty FeatureCollection when none saved', async () => {
    await plugin.start({ onlineChartProviders: [proxyProvider] })
    const res = await request
      .execute(`http://localhost:${serverPort(testServer)}`)
      .get('/signalk/chart-tiles/cache/regions')
    expect(res.status).to.equal(200)
    expect(res.body).to.deep.equal({
      type: 'FeatureCollection',
      features: []
    })
  })

  it('POST /cache/regions persists a FeatureCollection that GET returns', async () => {
    await plugin.start({ onlineChartProviders: [proxyProvider] })
    const fc = {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          properties: { name: 'baltic' },
          geometry: {
            type: 'Polygon',
            coordinates: [
              [
                [10, 53],
                [20, 53],
                [20, 60],
                [10, 60],
                [10, 53]
              ]
            ]
          }
        }
      ]
    }
    const post = await request
      .execute(`http://localhost:${serverPort(testServer)}`)
      .post('/signalk/chart-tiles/cache/regions')
      .send(fc)
    expect(post.status).to.equal(200)
    const get = await request
      .execute(`http://localhost:${serverPort(testServer)}`)
      .get('/signalk/chart-tiles/cache/regions')
    expect(get.body).to.deep.equal(fc)
  })

  it('POST /cache/jobs/:id with action=start returns 409 for a non-Idle job', async () => {
    await plugin.start({ onlineChartProviders: [proxyProvider] })
    const createRes = await request
      .execute(`http://localhost:${serverPort(testServer)}`)
      .post('/signalk/chart-tiles/cache/proxy-test')
      .send({
        action: 'start',
        maxZoom: '4',
        bbox: { minLon: 0, minLat: 0, maxLon: 1, maxLat: 1 }
      })
    expect(createRes.status).to.equal(202)
    const jobId = createRes.body.id
    // Wait briefly for the seed to actually complete (small bbox at z=4
    // resolves to ~1 tile, the fake provider URL fails to fetch but the
    // job still moves through Seeding -> Completed).
    await wait(200)
    const restart = await request
      .execute(`http://localhost:${serverPort(testServer)}`)
      .post(`/signalk/chart-tiles/cache/jobs/${jobId}`)
      .send({ action: 'start' })
      .catch((e) => e.response)
    expect(restart.status).to.equal(409)
  })

  it('POST /cache/:identifier/migrate returns 404 for an unknown provider', async () => {
    await plugin.start({ onlineChartProviders: [proxyProvider] })
    const res = await request
      .execute(`http://localhost:${serverPort(testServer)}`)
      .post('/signalk/chart-tiles/cache/does-not-exist/migrate')
      .send({})
      .catch((e) => e.response)
    expect(res.status).to.equal(404)
  })

  it('POST /cache/:identifier/migrate rejects ../ in sourceName', async () => {
    await plugin.start({ onlineChartProviders: [proxyProvider] })
    const res = await request
      .execute(`http://localhost:${serverPort(testServer)}`)
      .post('/signalk/chart-tiles/cache/proxy-test/migrate')
      .send({ sourceName: '../escape' })
      .catch((e) => e.response)
    expect(res.status).to.equal(400)
  })

  // cachePath defaults to <configPath>/charts (here: test/charts), the same
  // root the chart scanner reads. A migrate sourceName that resolves onto an
  // installed directory chart (one carrying tilemapresource.xml / metadata.json)
  // stays inside cachePath — so it passes the escape check — but must still be
  // refused, otherwise deleteSource:true would walk and unlink the user's
  // installed chart tiles, which share the <z>/<x>/<y> layout the migrator
  // expects. Both fixture chart dirs are exercised.
  it('POST /cache/:identifier/migrate refuses an installed TMS chart (tilemapresource.xml)', async () => {
    await plugin.start({ onlineChartProviders: [proxyProvider] })
    const res = await request
      .execute(`http://localhost:${serverPort(testServer)}`)
      .post('/signalk/chart-tiles/cache/proxy-test/migrate')
      .send({ sourceName: 'tms-tiles', deleteSource: true })
      .catch((e) => e.response)
    expect(res.status).to.equal(409)
  })

  it('POST /cache/:identifier/migrate refuses an installed XYZ chart (metadata.json)', async () => {
    await plugin.start({ onlineChartProviders: [proxyProvider] })
    const res = await request
      .execute(`http://localhost:${serverPort(testServer)}`)
      .post('/signalk/chart-tiles/cache/proxy-test/migrate')
      .send({ sourceName: 'unpacked-tiles', deleteSource: true })
      .catch((e) => e.response)
    expect(res.status).to.equal(409)
  })

  it('GET /cache/:identifier/migrate returns 404 before migration is started', async () => {
    await plugin.start({ onlineChartProviders: [proxyProvider] })
    const res = await request
      .execute(`http://localhost:${serverPort(testServer)}`)
      .get('/signalk/chart-tiles/cache/proxy-test/migrate')
      .catch((e) => e.response)
    expect(res.status).to.equal(404)
  })

  it('POST then GET /cache/:identifier/migrate reports the recorded state', async () => {
    await plugin.start({ onlineChartProviders: [proxyProvider] })
    // Empty source dir is the simplest case: migration completes with
    // zero counts immediately and we can read the resulting state.
    const post = await request
      .execute(`http://localhost:${serverPort(testServer)}`)
      .post('/signalk/chart-tiles/cache/proxy-test/migrate')
      .send({ sourceName: 'no-such-dir' })
    expect(post.status).to.equal(202)
    expect(post.body.provider).to.equal('proxy-test')
    // Poll for completion rather than sleeping a fixed budget. A real
    // migration on a slow CI runner could exceed any single sleep
    // duration; polling stays fast on the happy path.
    const baseUrl = `http://localhost:${serverPort(testServer)}`
    const deadline = Date.now() + 2000
    let get: Awaited<ReturnType<ReturnType<typeof request.execute>['get']>>
    do {
      get = await request
        .execute(baseUrl)
        .get('/signalk/chart-tiles/cache/proxy-test/migrate')
      if (get.body?.state !== 'running') break
      await wait(20)
    } while (Date.now() < deadline)
    expect(get!.status).to.equal(200)
    expect(get!.body.state).to.equal('completed')
    expect(get!.body.counts).to.deep.equal({
      migrated: 0,
      skipped: 0,
      failed: 0
    })
  })

  it('POST /cache/:identifier/migrate returns 400 for a non-proxy provider with no working mbtiles', async () => {
    // Same provider name but proxy:false → no working mbtiles handle is
    // opened at startup. The migrate endpoint should reject with 400 and
    // a message pointing at the misconfiguration.
    const nonProxyProvider = {
      ...proxyProvider,
      proxy: false
    }
    await plugin.start({ onlineChartProviders: [nonProxyProvider] })
    const res = await request
      .execute(`http://localhost:${serverPort(testServer)}`)
      .post('/signalk/chart-tiles/cache/proxy-test/migrate')
      .send({})
      .catch((e) => e.response)
    expect(res.status).to.equal(400)
    expect(res.text).to.match(/no working mbtiles cache/i)
  })

  it('POST /cache/:identifier/migrate returns 429 when re-fired inside the cooldown window', async () => {
    // First POST kicks off a migration on a missing dir → completes
    // immediately. A second POST inside the cooldown returns 429 with a
    // Retry-After header.
    await plugin.start({ onlineChartProviders: [proxyProvider] })
    const baseUrl = `http://localhost:${serverPort(testServer)}`
    const first = await request
      .execute(baseUrl)
      .post('/signalk/chart-tiles/cache/proxy-test/migrate')
      .send({ sourceName: 'no-such-dir' })
    expect(first.status).to.equal(202)
    // Poll for the first to finish.
    const deadline = Date.now() + 2000
    while (Date.now() < deadline) {
      const status = await request
        .execute(baseUrl)
        .get('/signalk/chart-tiles/cache/proxy-test/migrate')
      if (status.body?.state !== 'running') break
      await wait(20)
    }
    const second = await request
      .execute(baseUrl)
      .post('/signalk/chart-tiles/cache/proxy-test/migrate')
      .send({ sourceName: 'no-such-dir' })
      .catch((e) => e.response)
    expect(second.status).to.equal(429)
    expect(second.headers['retry-after']).to.match(/^\d+$/)
  })

  it('POST /cache/jobs/:id action=stop transitions a Running job', async () => {
    // stop sets cancelRequested; the seed worker observes it on its next
    // tile dequeue and returns. A subsequent GET should reflect the
    // cancelled state.
    await plugin.start({ onlineChartProviders: [proxyProvider] })
    const baseUrl = `http://localhost:${serverPort(testServer)}`
    const create = await request
      .execute(baseUrl)
      .post('/signalk/chart-tiles/cache/proxy-test')
      .send({
        action: 'start',
        maxZoom: '4',
        bbox: { minLon: 0, minLat: 0, maxLon: 1, maxLat: 1 }
      })
    expect(create.status).to.equal(202)
    const jobId = create.body.id
    const stop = await request
      .execute(baseUrl)
      .post(`/signalk/chart-tiles/cache/jobs/${jobId}`)
      .send({ action: 'stop' })
    expect(stop.status).to.equal(200)
  })

  it('POST /cache/jobs/:id action=remove drops the job from the registry', async () => {
    await plugin.start({ onlineChartProviders: [proxyProvider] })
    const baseUrl = `http://localhost:${serverPort(testServer)}`
    const create = await request
      .execute(baseUrl)
      .post('/signalk/chart-tiles/cache/proxy-test')
      .send({
        action: 'start',
        maxZoom: '4',
        bbox: { minLon: 0, minLat: 0, maxLon: 1, maxLat: 1 }
      })
    const jobId = create.body.id
    const remove = await request
      .execute(baseUrl)
      .post(`/signalk/chart-tiles/cache/jobs/${jobId}`)
      .send({ action: 'remove' })
    expect(remove.status).to.equal(200)
    // GET /cache/jobs should no longer include the removed job.
    const list = await request
      .execute(baseUrl)
      .get('/signalk/chart-tiles/cache/jobs')
    const ids = (list.body as Array<{ id: number }>).map((j) => j.id)
    expect(ids).to.not.include(jobId)
  })

  it('POST /cache/jobs/:id action=delete settles without an unhandled rejection', async () => {
    // deleteCache() is fire-and-forget: the handler returns 202 and the work
    // runs detached. If it rejects (locked DB, disk error) without a terminal
    // .catch(), Node turns it into an unhandledRejection that kills the whole
    // server. Assert no unhandledRejection escapes for the lifetime of the
    // call, and that the delete job reaches a terminal state.
    await plugin.start({ onlineChartProviders: [proxyProvider] })
    const baseUrl = `http://localhost:${serverPort(testServer)}`
    const rejections: unknown[] = []
    const onUnhandled = (reason: unknown) => rejections.push(reason)
    process.on('unhandledRejection', onUnhandled)
    try {
      const create = await request
        .execute(baseUrl)
        .post('/signalk/chart-tiles/cache/proxy-test')
        .send({
          action: 'delete',
          maxZoom: '4',
          bbox: { minLon: 0, minLat: 0, maxLon: 1, maxLat: 1 }
        })
      expect(create.status).to.equal(202)
      const jobId = create.body.id
      // Let the detached delete run to completion / failure, then give the
      // microtask queue a tick so any missing .catch() would have surfaced.
      const deadline = Date.now() + 2000
      let status = ''
      do {
        const list = await request
          .execute(baseUrl)
          .get('/signalk/chart-tiles/cache/jobs')
        const job = (list.body as Array<{ id: number; status: string }>).find(
          (j) => j.id === jobId
        )
        status = job?.status ?? ''
        if (status === '' || /Completed|Failed/.test(status)) break
        await wait(20)
      } while (Date.now() < deadline)
      await wait(50)
      expect(rejections, `unhandledRejection(s): ${rejections}`).to.have.length(
        0
      )
    } finally {
      process.removeListener('unhandledRejection', onUnhandled)
    }
  })

  it('tokenProviders config registers a provider that appears in /resources/charts', async () => {
    // Verifies the config -> ChartProvider wiring without going to the
    // network: the provider just needs to be discoverable as a chart.
    await plugin.start({
      tokenProviders: [
        {
          identifier: 'navionics',
          name: 'Navionics',
          tokenEndpoint: {
            url: 'https://example.test/token',
            method: 'GET',
            ttlSeconds: 600
          },
          tile: {
            url: 'https://example.test/{z}/{x}/{y}?t={token.access}'
          }
        }
      ]
    })
    const res = await request
      .execute(`http://localhost:${serverPort(testServer)}`)
      .get('/signalk/v1/api/resources/charts')
    expect(res.status).to.equal(200)
    expect(res.body).to.have.property('navionics')
  })
})

describe('tile helpers (Coordinate math)', () => {
  const filePath = path.join(__dirname, 'regions.json')
  const raw = fs.readFileSync(filePath, 'utf-8')
  const geojson = JSON.parse(raw) as GeoJSON.FeatureCollection<
    GeoJSON.Geometry,
    { name?: string; id?: string }
  >

  const minZoom = 3
  const maxZoom = 15

  if (!geojson.features || geojson.features.length === 0) {
    throw new Error('No features found in regions.json')
  }

  geojson.features.forEach((feature, index) => {
    const name =
      (feature.properties &&
        (feature.properties.name || feature.properties.id)) ||
      `feature-${index}`

    it(`counts tiles for ${name}`, function () {
      this.timeout(20000)
      const geojson = TileHelpers.convertFeatureToGeoJSON(feature)
      const tiles = () =>
        TileHelpers.getTilesForGeoJSON(geojson, minZoom, maxZoom)
      let start = performance.now()
      const slowCount = TileHelpers.countTiles(tiles, 100000000)
      let end = performance.now()
      console.log(
        `Feature: ${name} → ${slowCount} (slow): ${(end - start).toFixed(2)} ms)`
      )

      start = performance.now()
      const fastCount = TileHelpers.countTilesAdaptiveIterative(
        geojson,
        minZoom,
        maxZoom
      )
      end = performance.now()

      let percentageDifference =
        Math.abs((slowCount - fastCount) / slowCount) * 100

      console.log(
        `Feature: ${name} → ${fastCount}: ${(end - start).toFixed(2)} ms)`
      )
      console.log(
        'Percentage difference: ' + percentageDifference.toFixed(2) + '%'
      )

      expect(percentageDifference).to.lessThan(2)
    })
  })
})

const expectTileResponse = (
  response: ChaiHttp.Response,
  expectedTilePath: string,
  expectedFormat: string
) => {
  const expectedTile = fs.readFileSync(
    path.resolve(__dirname, expectedTilePath)
  )
  expect(response.status).to.equal(200)
  expect(response.headers['content-type']).to.equal(expectedFormat)
  expect(response.headers['cache-control']).to.equal('public, max-age=7776000')
  expect(response.body.toString('hex')).to.deep.equal(
    expectedTile.toString('hex')
  )
}

interface TestApp extends express.Express {
  debug: (...msg: unknown[]) => void
  error: (msg: string) => void
  config: { configPath: string; version: string }
  statusMessage: () => string
  setPluginStatus: (pluginId: string, status: string) => void
  setPluginError: (pluginId: string, status: string) => void
  getDataDirPath: () => string
  registerResourceProvider: (provider: object) => void
  resourceProviderRegistrations: number
  lastPluginStatus?: string
}

const createDefaultApp = (): Promise<{ app: TestApp; server: http.Server }> => {
  const app = express() as TestApp
  app.use(express.json())
  app.config = { configPath: path.resolve(__dirname), version: '2.0.0' }
  app.resourceProviderRegistrations = 0
  app.registerResourceProvider = () => {
    app.resourceProviderRegistrations++
  }
  app.statusMessage = () => 'started'
  app.error = () => undefined
  app.debug = () => undefined
  // Single-arg signature matches what the plugin actually calls at runtime;
  // the ServerAPI type is (id, status) but Signal K server binds the id.
  app.setPluginStatus = ((status: string) => {
    app.lastPluginStatus = status
  }) as unknown as TestApp['setPluginStatus']
  app.setPluginError = () => undefined
  // Plugin uses this to locate regions.json. A scoped temp dir per app
  // keeps tests from sharing state and lets the cleanup in afterEach
  // reclaim disk.
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'charts-plugin-data-'))
  app.getDataDirPath = () => dataDir

  return new Promise((resolve) => {
    const server = http.createServer(app)
    server.listen(() => {
      const address = server.address()
      if (address && typeof address !== 'string') {
        app.set('port', address.port)
        console.log(`Test server on port ${address.port}`)
      }
      resolve({ app, server })
    })
  })
}

const get = (server: http.Server, location: string) => {
  const address = server.address()
  if (!address || typeof address === 'string') {
    throw new Error('Test server has no address')
  }
  const baseUrl = `http://localhost:${address.port}`
  return request.execute(baseUrl).get(location)
}

const getChartPathsSchema = (plugin: PluginInstance) => {
  // The per-path scan-count text lives on the array's items, not the array
  // itself: the admin UI renders an array field's own description twice, so the
  // dynamic description is attached to the item to avoid the duplicate.
  const schema = plugin.schema?.() as {
    properties: {
      chartPaths: { items: { description: string } }
    }
  }
  if (!schema?.properties?.chartPaths?.items) {
    throw new Error('schema() did not return chartPaths.items')
  }
  return schema.properties.chartPaths.items
}

const serverPort = (server: http.Server): number => {
  const address = server.address()
  if (!address || typeof address === 'string') {
    throw new Error('Test server has no address')
  }
  return address.port
}
