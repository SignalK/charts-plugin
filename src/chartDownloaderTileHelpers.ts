import type {
  BBox,
  FeatureCollection,
  Polygon,
  MultiPolygon,
  Feature,
  Position
} from 'geojson'
import splitGeoJSON from 'geojson-antimeridian-cut'
import booleanIntersects from '@turf/boolean-intersects'
import bbox from '@turf/bbox'
import { polygon } from '@turf/helpers'

export interface Tile {
  x: number
  y: number
  z: number
}

export type TileGeneratorFactory = () => Generator<Tile, void, undefined>

type Point = [number, number]

/**
 * Get tiles intersecting features in a GeoJSON FeatureCollection.
 */
export function* getTilesForGeoJSON(
  geojson: FeatureCollection,
  zoomMin = 1,
  zoomMax = 14
): Generator<Tile, void, undefined> {
  // Fix all the polygons received from leaflet to be between -180 and 180

  for (const feature of geojson.features) {
    if (
      feature.geometry.type !== 'Polygon' &&
      feature.geometry.type !== 'MultiPolygon'
    ) {
      console.warn('Skipping non-polygon feature')
      continue
    }

    const boundingBox = bbox(feature.geometry as Polygon) // [minX, minY, maxX, maxY]
    for (let z = zoomMin; z <= zoomMax; z++) {
      const [minX, minY] = lonLatToTileXY(boundingBox[0], boundingBox[3], z) // top-left
      const [maxX, maxY] = lonLatToTileXY(boundingBox[2], boundingBox[1], z) // bottom-right

      for (let x = minX; x <= maxX; x++) {
        for (let y = minY; y <= maxY; y++) {
          const tileBbox = tileToBBox(x, y, z)
          const tilePoly = bboxPolygon(tileBbox)

          if (booleanIntersects(feature as Feature, tilePoly)) {
            yield { x, y, z }
          }
        }
      }
    }
  }
}

export function countTiles(
  tiles: TileGeneratorFactory,
  upperLimit: number = Number.POSITIVE_INFINITY
): number {
  let count = 0
  const tileIterator = tiles()
  for (let r = tileIterator.next(); !r.done; r = tileIterator.next()) {
    count++
    if (count >= upperLimit) {
      break
    }
  }

  return count
}

/**
 * Convert a region object (with a .feature) into a FeatureCollection of Polygons.
 * Note: requires external splitGeoJSON helper.
 */
export function convertFeatureToGeoJSON(
  feature: GeoJSON.Feature<GeoJSON.Geometry>
): FeatureCollection {
  const normalizedFeature = normalizeGeoJSONLongitudes(feature)
  const splitGeoFeature = splitGeoJSON(normalizedFeature)
  const features: Feature<Polygon>[] = []

  const pushFeaturePolygon = (
    orig: Feature,
    coords: Position[][],
    idx?: number
  ) => {
    const poly: Feature<Polygon> = {
      type: 'Feature',
      id: idx != null && orig.id ? `${orig.id}-${idx}` : orig.id,
      geometry: {
        type: 'Polygon',
        coordinates: coords
      },
      properties: orig.properties || {}
    }
    features.push(poly)
  }

  const f = splitGeoFeature as Feature
  if (f.geometry && f.geometry.type === 'MultiPolygon') {
    const coords = (f.geometry as MultiPolygon).coordinates
    for (let i = 0; i < coords.length; i++) {
      pushFeaturePolygon(f, coords[i]!, i)
    }
  } else if (f.geometry && f.geometry.type === 'Polygon') {
    features.push(f as Feature<Polygon>)
  }

  return {
    type: 'FeatureCollection' as const,
    features
  }
}

/**
 * Convert a bounding box to a GeoJSON Polygon Feature.
 *
 * @param bbox - [minLon, minLat, maxLon, maxLat]
 * @param properties - Optional properties to attach to the feature
 * @returns GeoJSON Polygon Feature
 */
export function convertBboxToGeoJSON(
  bbox: BBox,
  properties: Record<string, any> = {}
): FeatureCollection {
  const [minLon, minLat, maxLon, maxLat] = bbox

  // Polygon coordinates must be an array of linear rings
  // First (and only) ring is the outer boundary
  const coordinates: number[][][] = [
    [
      [minLon, minLat], // bottom-left
      [maxLon, minLat], // bottom-right
      [maxLon, maxLat], // top-right
      [minLon, maxLat], // top-left
      [minLon, minLat] // close ring
    ]
  ]

  const geojson: Feature<Polygon> = {
    type: 'Feature',
    geometry: {
      type: 'Polygon',
      coordinates
    },
    properties
  }

  return convertFeatureToGeoJSON(geojson)
}

function normalizeGeoJSONLongitudes(
  feature: GeoJSON.Feature<GeoJSON.Geometry>
) {
  const geom = feature.geometry

  switch (geom.type) {
    case 'Polygon':
      normalizePolygon(geom.coordinates)
      break

    case 'MultiPolygon':
      for (const polygon of geom.coordinates) {
        normalizePolygon(polygon)
      }
      break
    default:
      break
  }
  // }

  return feature
}

function normalizePolygon(rings: number[][][]) {
  for (const ring of rings) {
    for (const coord of ring) {
      coord[0] = normalizeLon(coord[0]!)
    }
  }
}

function normalizeLon(lon: number): number {
  if (lon < -180) return lon + 360
  if (lon > 180) return lon - 360
  return lon
}

/* Coordinate / tile conversions kept as standalone functions */

export function lonLatToTileXY(
  lon: number,
  lat: number,
  zoom: number
): [number, number] {
  const n = 2 ** zoom
  const x = Math.floor(((lon + 180) / 360) * n)
  const y = Math.floor(
    ((1 -
      Math.log(
        Math.tan((lat * Math.PI) / 180) + 1 / Math.cos((lat * Math.PI) / 180)
      ) /
        Math.PI) /
      2) *
      n
  )
  // Longitude 180 (an edge split at the antimeridian) and latitudes past the
  // Web Mercator limit would give an index one past the last tile, or
  // beyond: tile columns and rows run from 0 to n - 1.
  return [clampIndex(x, n), clampIndex(y, n)]
}

function clampIndex(index: number, n: number): number {
  return Math.min(n - 1, Math.max(0, index))
}

export function tileToBBox(x: number, y: number, z: number): BBox {
  const n = 2 ** z
  const lon1 = (x / n) * 360 - 180
  const lat1 =
    (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / n))) * 180) / Math.PI
  const lon2 = ((x + 1) / n) * 360 - 180
  const lat2 =
    (Math.atan(Math.sinh(Math.PI * (1 - (2 * (y + 1)) / n))) * 180) / Math.PI
  return [lon1, lat2, lon2, lat1]
}

export function bboxPolygon(boundingBox: BBox) {
  const [minLon, minLat, maxLon, maxLat] = boundingBox
  return polygon([
    [
      [minLon, minLat],
      [maxLon, minLat],
      [maxLon, maxLat],
      [minLon, maxLat],
      [minLon, minLat]
    ]
  ])
}

function pointInRing(pt: Point, ring: Point[]): boolean {
  const [x, y] = pt
  let inside = false

  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i]!
    const [xj, yj] = ring[j]!

    const intersect =
      yi > y !== yj > y &&
      x < ((xj - xi) * (y - yi)) / (yj - yi + Number.EPSILON) + xi

    if (intersect) inside = !inside
  }

  return inside
}

function pointInPolygonFeature(pt: Point, feature: Polygon): boolean {
  const geom = feature

  if (geom.type === 'Polygon') {
    const [outer, ...holes] = geom.coordinates

    if (!pointInRing(pt, outer as Point[])) return false

    for (const hole of holes) {
      if (pointInRing(pt, hole as Point[])) return false
    }

    return true
  }

  return false
}

function bboxIntersects(a: BBox, b: BBox): boolean {
  return !(a[2] < b[0] || a[0] > b[2] || a[3] < b[1] || a[1] > b[3])
}

function isTileFullyInside(tileBBox: BBox, feature: Polygon): boolean {
  const [minLon, minLat, maxLon, maxLat] = tileBBox

  return (
    pointInPolygonFeature([minLon, minLat], feature) &&
    pointInPolygonFeature([minLon, maxLat], feature) &&
    pointInPolygonFeature([maxLon, minLat], feature) &&
    pointInPolygonFeature([maxLon, maxLat], feature)
  )
}

function subdivide(tile: Tile): Tile[] {
  const { x, y, z } = tile
  const z2 = z + 1

  return [
    { x: x * 2, y: y * 2, z: z2 },
    { x: x * 2 + 1, y: y * 2, z: z2 },
    { x: x * 2, y: y * 2 + 1, z: z2 },
    { x: x * 2 + 1, y: y * 2 + 1, z: z2 }
  ]
}

// Whether a tile lies within the tile range that covers a bbox at its zoom,
// computed the same way as in getTilesForGeoJSON.
function inTileRange(tile: Tile, polygonBBox: BBox): boolean {
  const [minX, minY] = lonLatToTileXY(polygonBBox[0], polygonBBox[3], tile.z)
  const [maxX, maxY] = lonLatToTileXY(polygonBBox[2], polygonBBox[1], tile.z)
  return tile.x >= minX && tile.x <= maxX && tile.y >= minY && tile.y <= maxY
}

// Tiles from minZoom to maxZoom inside one tile at zoom z, itself included
// when z >= minZoom: each zoom level holds four times the tiles of the one
// above, so this is the geometric sum of 4^(k - z) for those levels.
// Example: z=0, minZoom=1, maxZoom=2 counts 4 + 16 = 20 tiles.
function tilesBelow(z: number, minZoom: number, maxZoom: number): number {
  const first = Math.max(z, minZoom)
  if (first > maxZoom) return 0
  return (Math.pow(4, maxZoom - z + 1) - Math.pow(4, first - z)) / 3
}

/**
 * Estimates the number of tiles a seeding job covers, without listing them.
 *
 * Walks the tile pyramid depth first from zoom 0, so the stack holds at most
 * three siblings per zoom level whatever the size of the area. A tile fully
 * inside the polygon adds its whole subtree at once; only tiles on the
 * polygon's edge are subdivided, so the work follows the length of the edge,
 * not the area.
 */
export function countTilesAdaptiveIterative(
  geojson: FeatureCollection,
  minZoom: number,
  maxZoom: number
): number {
  let count = 0
  for (const feature of geojson.features) {
    if (
      feature.geometry.type !== 'Polygon' &&
      feature.geometry.type !== 'MultiPolygon'
    ) {
      console.warn('Skipping non-polygon feature')
      continue
    }
    const polygonBBox = bbox(feature.geometry) as BBox
    const stack: Tile[] = [{ x: 0, y: 0, z: 0 }]

    while (stack.length > 0) {
      const tile = stack.pop()!
      const tileBBox = tileToBBox(tile.x, tile.y, tile.z)

      // Fast reject. The tile range per zoom is the one getTilesForGeoJSON
      // seeds, which leaves out tiles that only touch the bbox along an edge.
      if (
        !bboxIntersects(tileBBox, polygonBBox) ||
        !inTileRange(tile, polygonBBox)
      ) {
        continue
      }

      // This assumes that if all four corners of a tile are inside the
      // polygon, the whole tile is. That is not always true (a C-shaped
      // polygon), but close enough for an estimate.
      if (isTileFullyInside(tileBBox, feature.geometry as Polygon)) {
        count += tilesBelow(tile.z, minZoom, maxZoom)
        continue
      }
      const tilePoly = bboxPolygon(tileBBox)
      if (!booleanIntersects(feature as Feature, tilePoly)) {
        continue
      }
      if (tile.z >= minZoom) count++
      if (tile.z < maxZoom) {
        const children = subdivide(tile)

        for (let i = children.length - 1; i >= 0; i--) {
          // children was just produced by subdivide(); the index is in-range,
          // so the non-null assertion is safe under noUncheckedIndexedAccess.
          stack.push(children[i]!)
        }
      }
    }
  }

  return count
}
