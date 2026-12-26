/**
 * Builds small vector MBTiles files for tests, so each test can state the
 * metadata it depends on instead of relying on an opaque binary fixture.
 */

import { DatabaseSync } from 'node:sqlite'
import { gzipSync } from 'node:zlib'

/**
 * A minimal Mapbox vector tile: one layer, version 2, no features.
 * Protobuf fields: Tile.layers (3) { name (1), version (15) = 2 }.
 */
export const rawVectorTile = (layer: string): Buffer => {
  const name = Buffer.from(layer, 'utf8')
  const body = Buffer.concat([
    Buffer.from([0x0a, name.length]),
    name,
    Buffer.from([0x78, 0x02])
  ])
  return Buffer.concat([Buffer.from([0x1a, body.length]), body])
}

/**
 * Writes an MBTiles file with a single gzipped tile at 0/0/0. `layerIds` end
 * up in the `json` metadata row, which is where tippecanoe puts them.
 */
export const writeVectorMbtiles = (
  file: string,
  layerIds: string[],
  metadata: Record<string, string> = {}
): void => {
  const db = new DatabaseSync(file)
  try {
    db.exec(`
      CREATE TABLE metadata (name TEXT, value TEXT);
      CREATE TABLE tiles (zoom_level INTEGER, tile_column INTEGER,
                          tile_row INTEGER, tile_data BLOB);
    `)
    const rows = {
      name: 'Vector test',
      format: 'pbf',
      bounds: '-10,-10,10,10',
      minzoom: '0',
      maxzoom: '0',
      json: JSON.stringify({ vector_layers: layerIds.map((id) => ({ id })) }),
      ...metadata
    }
    const insert = db.prepare('INSERT INTO metadata VALUES (?, ?)')
    for (const [name, value] of Object.entries(rows)) insert.run(name, value)
    db.prepare('INSERT INTO tiles VALUES (0, 0, 0, ?)').run(
      gzipSync(rawVectorTile(layerIds[0] ?? 'empty'))
    )
  } finally {
    db.close()
  }
}
