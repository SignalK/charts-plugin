/**
 * Unit tests for charts.ts. findCharts is exercised against the real chart
 * fixtures in test/charts; the goal here is to pin its contract (what it
 * discovers, what it rejects) separately from the plugin-level integration
 * scenarios in plugin-test.ts.
 */

import fs from 'fs'
import os from 'os'
import path from 'path'
import { expect } from 'chai'
import { findCharts } from '../src/charts'
import { writeVectorMbtiles } from './helpers/vectorMbtiles'

const CHARTS_DIR = path.resolve(__dirname, 'charts')

describe('charts: findCharts', () => {
  it('returns an identifier-keyed map of chart providers', async () => {
    const result = await findCharts(CHARTS_DIR)
    expect(result).to.be.an('object')
    expect(Object.keys(result)).to.have.length.greaterThan(0)
    for (const [id, chart] of Object.entries(result)) {
      expect(chart.identifier).to.equal(id)
    }
  })

  it('discovers the MBTiles fixture and tags its file format', async () => {
    const result = await findCharts(CHARTS_DIR)
    const mbtiles = result.test
    expect(mbtiles, 'test.mbtiles fixture').to.exist
    expect(mbtiles!._fileFormat).to.equal('mbtiles')
    expect(mbtiles!.format).to.equal('png')
  })

  it('discovers directory-backed (TMS) charts with _flipY set', async () => {
    const result = await findCharts(CHARTS_DIR)
    const tms = result['tms-tiles']
    expect(tms, 'tms-tiles fixture').to.exist
    expect(tms!._fileFormat).to.equal('directory')
    expect(tms!._flipY).to.equal(true)
  })

  it('discovers directory-backed (metadata.json) charts with _flipY cleared', async () => {
    const result = await findCharts(CHARTS_DIR)
    const unpacked = result['unpacked-tiles']
    expect(unpacked, 'unpacked-tiles fixture').to.exist
    expect(unpacked!._fileFormat).to.equal('directory')
    expect(unpacked!._flipY).to.equal(false)
  })

  it('returns an empty map for a directory with no charts', async () => {
    // The fixture tree contains subfolders of plain PNGs; without tilemap
    // metadata they should not be treated as charts.
    const result = await findCharts(path.join(CHARTS_DIR, 'tms-tiles', '4'))
    expect(result).to.deep.equal({})
  })

  it('returns an empty map for a non-existent directory rather than throwing', async () => {
    // A misconfigured chart path shouldn't take the plugin down; the caller
    // logs and continues with the providers that did load.
    const result = await findCharts(path.join(CHARTS_DIR, 'does-not-exist'))
    expect(result).to.deep.equal({})
  })

  it('does not invoke onScanError for a non-existent directory (ENOENT)', async () => {
    // ENOENT is the "user misconfiguration" path, not a transient failure —
    // the caller should trust the empty result rather than preserve a stale
    // last-good set because of it.
    let errorFired = false
    await findCharts(path.join(CHARTS_DIR, 'does-not-exist'), () => {
      errorFired = true
    })
    expect(errorFired).to.equal(false)
  })

  it('invokes onScanError when readdir fails with a non-ENOENT code', async () => {
    // Pointing findCharts at a file (not a directory) yields ENOTDIR from
    // readdir, which represents the class of transient / unexpected failures
    // the callback is meant to flag. The caller uses this signal to keep
    // the last-good chart set instead of wiping providers.
    let errorFired = false
    const result = await findCharts(
      path.join(CHARTS_DIR, 'test.mbtiles'),
      () => {
        errorFired = true
      }
    )
    expect(errorFired).to.equal(true)
    expect(result).to.deep.equal({})
  })
})

describe('charts: findCharts paths', () => {
  let root: string
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'charts-find-'))
  })
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true })
  })

  // A chart path is a file path, not a URL: '#', '%' or a Windows drive
  // letter in it must not change which file is opened.
  it('opens an MBTiles chart whose directory name looks like URL syntax', async () => {
    const dir = path.join(root, 'charts #1 %41')
    fs.mkdirSync(dir)
    fs.copyFileSync(
      path.join(CHARTS_DIR, 'test.mbtiles'),
      path.join(dir, 'test.mbtiles')
    )
    const result = await findCharts(dir)
    expect(result.test, 'test.mbtiles in the odd directory').to.exist
    expect(result.test!._fileFormat).to.equal('mbtiles')
    expect(fs.readdirSync(root)).to.deep.equal(['charts #1 %41'])
    result.test!._mbtilesHandle?.close(() => undefined)
  })
})

describe('charts: MBTiles chart type', () => {
  let root: string
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'charts-type-'))
  })
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true })
  })

  const typeOf = async (
    layerIds: string[],
    metadata: Record<string, string> = {}
  ) => {
    writeVectorMbtiles(path.join(root, 'chart.mbtiles'), layerIds, metadata)
    const { chart } = await findCharts(root)
    expect(chart, 'chart.mbtiles').to.exist
    await new Promise<void>((resolve) =>
      chart!._mbtilesHandle!.close(() => resolve())
    )
    return chart!.type
  }

  // An ENC converted with GDAL and tippecanoe: one tile layer per S-57 object
  // class, and the MBTiles spec's own layer type.
  it('reports S-57 for vector tiles whose layers are S-57 object classes', async () => {
    expect(
      await typeOf(['M_COVR', 'DEPARE', 'SOUNDG'], { type: 'overlay' })
    ).to.equal('S-57')
  })

  for (const layer of ['LNDARE', 'DEPARE', 'DEPCNT', 'COALNE', 'SOUNDG']) {
    it(`recognises S-57 by the ${layer} layer alone`, async () => {
      expect(await typeOf([layer])).to.equal('S-57')
    })
  }

  it('recognises S-57 layers in mvt tiles', async () => {
    expect(await typeOf(['DEPARE'], { format: 'mvt' })).to.equal('S-57')
  })

  it('reports tilelayer for an OpenMapTiles base map', async () => {
    expect(
      await typeOf(['water', 'landcover', 'transportation'], {
        type: 'baselayer'
      })
    ).to.equal('tilelayer')
  })

  it('reports tilelayer for vector tiles that name no layers', async () => {
    expect(await typeOf([])).to.equal('tilelayer')
  })

  it('takes an explicit S-57 type, in any case, over the layer names', async () => {
    expect(await typeOf(['custom'], { type: 's-57' })).to.equal('S-57')
  })

  it('takes an explicit tilelayer type over S-57 layer names', async () => {
    expect(await typeOf(['DEPARE'], { type: 'tilelayer' })).to.equal(
      'tilelayer'
    )
  })

  it('ignores a type that is not a string', async () => {
    const json = JSON.stringify({ type: 1, vector_layers: [{ id: 'DEPARE' }] })
    expect(await typeOf([], { json })).to.equal('S-57')
  })

  // Clients decode S-57 charts as vector tiles, which images are not.
  it('never reports S-57 for raster tiles', async () => {
    expect(await typeOf(['DEPARE'], { format: 'png', type: 'S-57' })).to.equal(
      'tilelayer'
    )
  })
})
