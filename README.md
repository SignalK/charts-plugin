# Signal K server Charts plugin

[![CI](https://github.com/SignalK/charts-plugin/actions/workflows/ci.yml/badge.svg)](https://github.com/SignalK/charts-plugin/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/@signalk/charts-plugin.svg)](https://www.npmjs.com/package/@signalk/charts-plugin)
[![License](https://img.shields.io/npm/l/@signalk/charts-plugin.svg)](https://github.com/SignalK/charts-plugin/blob/master/LICENSE)

Signal K Node server plugin to provide chart metadata, such as name, description and location of the actual chart tile data.

Chart metadata is derived from the following supported chart file types:

- MBTiles _(.mbtiles)_
- TMS _(tilemapresource.xml and tiles)_

Additionally, chart metadata can be entered via the plugin configuration for other chart sources and types _(e.g. WMS, WMTS, S-57 tiles and tilejson)_.

Chart metadata is made available to both v1 and v2 Signal K `resources` api paths.

| Server Version | API | Path                               |
| -------------- | --- | ---------------------------------- |
| 1.x.x          | v1  | `/signalk/v1/api/resources/charts` |
| 2.x.x          | v2  | `/signalk/v2/api/resources/charts` |

_Note: Version 2 resource paths will only be made available on Signal K server v2.0.0 and later_

## Usage

1. Install `@signalk/signalk-charts` from the Signal K Server Appstore

2. Configure the plugin in the Admin UI _(**Server -> Plugin Config -> Signal K Charts**)_

3. Activate the plugin

> [!TIP]
> On Victron Venus devices you [need to install some dependencies manually](https://github.com/SignalK/charts-plugin/issues/40#issuecomment-3396744642) before installing the plugin.

Chart metadata will then be available to client apps via the resources api `/resources/charts` for example:

- [Freeboard SK](https://www.npmjs.com/package/@signalk/freeboard-sk)
- [Tuktuk Chart Plotter](https://www.npmjs.com/package/tuktuk-chart-plotter)

## Configuration

### Local Chart Files

To use chart files stored on the Signal K Server the plugin needs to know where your local chart files
are stored to generate the chart metadata.

You can either:

1. Put the chart files in the default location _(`/home/<user>/.signalk/charts`)_
2. Add configuration entries for the folders where the chart files are stored.

<img src="https://user-images.githubusercontent.com/1435910/39382493-57c1e4dc-4a6e-11e8-93e1-cedb4c7662f4.png" alt="Chart paths configuration" width="450"/>

The plugin watches each configured chart path and picks up new, renamed, or deleted chart files automatically, including files in nested subdirectories (e.g. `charts/<region>/<chart>.mbtiles`). Changes are applied after a short debounce (5 seconds by default) so bursts of events from file copies and atomic saves are collapsed into a single reload.

> **Note:** File-system watching relies on native OS events. On some network mounts (SMB/NFS) events may be missed; if a chart doesn't appear after the debounce window, disable and re-enable the plugin.

### Online chart providers

If your chart source is not local to the Signal K Server you can add "Online Chart Providers" and enter the required charts metadata for the source.

You will need to provide the following information:

1. A chart name for client applications to display
2. The URL to the chart source
3. Select the chart image format
4. The minimum and maximum zoom levels where chart data is available.

You can also provide a description detailing the chart content.

<img src="https://github.com/user-attachments/assets/77cb3aaf-5471-4e55-b05d-aad70cacab6a" alt="Online chart providers configuration" width="450"/>

For WMS & WMTS sources you can specify the layers you wish to display.

<img src="https://github.com/user-attachments/assets/b9bfba38-8468-4eca-aeb3-96a80fcbc7a6" alt="Online chart provider layers" width="450"/>

A proxy for online charts can be created using the "Proxy through SignalK server" option. If enabled tiles will be fetched from the remote server and, by default, cached by the SignalK server making it possible to store the tiles for offline usage. Additional http headers can be passed to the remote server by adding colon separated headers, e.g. User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64). User-Agent is the header name and Mozilla... will be the value.

The proxy option is ignored for `mapstyleJSON` and `tileJSON` sources: their URL is a document that describes the chart, not a tile source, so clients receive the URL and load it directly. Any API key in the URL is visible to them, and the configured headers are not sent.

#### Proxy without a tile cache

The proxy can be needed even when server-side tile caching is not wanted. For
example, a chart application opened over HTTPS cannot normally load tiles
directly from an HTTP-only chart service: the browser blocks them as
[mixed content](https://developer.mozilla.org/en-US/docs/Web/Security/Defenses/Mixed_content).
The same source may work when the application is opened over HTTP, but fail when
opened over HTTPS. Disabling the proxy makes the browser contact the tile service
directly and exposes it to this restriction.

Keeping the proxy enabled lets the browser request tiles through the Signal K
origin, using HTTPS when the application is served over HTTPS, while Signal K
fetches the HTTP source on the server. Disabling only tile caching preserves this
access without duplicating an upstream cache or storing tiles on the Signal K
server.

Keep **Proxy through SignalK server** enabled and disable **Cache proxied tiles**
for an online provider to forward every tile request without reading or writing
its server-side MBTiles cache. The **Cache proxied tiles** option is only shown
when **Proxy through SignalK server** is enabled:

```json
{
  "proxy": true,
  "cacheEnabled": false
}
```

`cacheEnabled` defaults to `true` when omitted, preserving existing configurations.
Existing cache files are retained and can be reused after caching is enabled again.
Providers without tile caching are excluded from the seeding tool; seeding and
legacy tile-cache migration requests are rejected for these providers.
The proxy URL, URL placeholders, and upstream request headers still work.
Tile responses still use the existing browser-cache behavior. Without a server tile
cache, the upstream provider must be reachable for each request received by the proxy.

The same `cacheEnabled` option is available on `tokenProviders`. It only controls
the tile cache: token reuse and refresh still follow `tokenEndpoint.ttlSeconds`.

#### URL placeholders

The following placeholders are substituted in the chart URL when the proxy fetches each tile:

| Placeholder   | Replaced with                                                                     |
| ------------- | --------------------------------------------------------------------------------- |
| `{z}`         | Tile zoom level                                                                   |
| `{x}`         | Tile column                                                                       |
| `{y}`         | Tile row (XYZ / Google / OSM scheme, origin at top-left)                          |
| `{-y}`        | Tile row flipped to TMS scheme (origin at bottom-left)                            |
| `{z-2}`       | Zoom minus 2, for NOAA WMTS sources served as a tilemap                           |
| `{bbox}`      | Tile bounds in EPSG:4326, as `minLon,minLat,maxLon,maxLat` (WMS 1.1.1 axis order) |
| `{bbox_3857}` | Tile bounds in EPSG:3857 / Web Mercator meters, as `minX,minY,maxX,maxY`          |

`{bbox}` and `{bbox_3857}` make it possible to proxy and cache WMS sources that do not offer an XYZ endpoint. Prefer `{bbox_3857}` with WMS 1.3.0 endpoints, because WMS 1.3.0 requires `lat,lon` axis order for geographic CRSes such as EPSG:4326 and `{bbox}` always emits `lon,lat`.

Example: NOAA Chart Display Service (S-57 ENC) as a cacheable tile source — set server type `tilelayer`, format `png`, proxy enabled, and use:

```
https://gis.charttools.noaa.gov/arcgis/rest/services/MCS/NOAAChartDisplay/MapServer/exts/MaritimeChartService/WMSServer?service=WMS&version=1.3.0&request=GetMap&layers=0,1,2,3,4,5,6,7,8,9,10,11,12&styles=&crs=EPSG:3857&bbox={bbox_3857}&width=256&height=256&format=image/png&transparent=true
```

### Token providers (declarative dynamic providers)

Some commercial chart sources require a short-lived bearer token fetched from a separate endpoint and rotated periodically (Navionics-via-Garmin, ArcGIS-style key rotation, OAuth client_credentials, etc). Configure these via `tokenProviders` in the plugin config. The plugin fetches the token, caches it for `ttlSeconds`, and templates it into the tile URL and headers per request. No code execution — declarative JSON only.

```json
{
  "tokenProviders": [
    {
      "identifier": "navionics",
      "name": "Navionics",
      "type": "tilelayer",
      "format": "png",
      "scale": 50000,
      "minzoom": 2,
      "maxzoom": 19,
      "bounds": [-180, -90, 180, 90],
      "tokenEndpoint": {
        "url": "https://example.com/api/token",
        "method": "GET",
        "headers": { "User-Agent": "..." },
        "ttlSeconds": 600
      },
      "tile": {
        "url": "https://tile{1-5}.example.com/v1/tile/{z}/{x}/{y}?config={token.configuration_token}",
        "headers": { "Authorization": "Bearer {token.access_token}" }
      }
    }
  ]
}
```

Template placeholders inside `tile.url` and `tile.headers`:

| Placeholder       | Replaced with                                                      |
| ----------------- | ------------------------------------------------------------------ |
| `{token.<field>}` | A string-valued field from the latest token-endpoint JSON response |
| `{a-b}`           | A random integer in `[a, b]` inclusive (sharded tile hostnames)    |
| `{z}` `{x}` `{y}` | Tile coords (substituted by the standard tile fetch path)          |

Token fetches are coalesced — concurrent tile requests share one in-flight token fetch — and an upstream 401/403 invalidates the cached token so the next request refetches it. A token-endpoint failure is logged but doesn't take down tile requests; subsequent fetches retry.

> [!WARNING]
> The plugin executes only the configured HTTP requests. The configs themselves describe how to talk to a third-party service: confirm the provider's terms of use allow it before deploying. SignalK itself ships no provider configs that may break a third party's TOS.

### Cache directory layout

When `cachePath` is set (or defaulted to `~/.signalk/charts/`) the plugin organises its files into three subdirectories that the chart scanner treats differently:

| Subdir      | Scanned? | Purpose                                                                                                                                           |
| ----------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `.working/` | No       | Per-provider working mbtiles caches (`<id>/cache.mbtiles`); written to by the proxy.                                                              |
| `exports/`  | No       | Region snapshot mbtiles produced by seeding jobs with the "separate file" option. Intended for offline transfer (USB stick to another SK server). |
| (any other) | Yes      | Charts the user installed; opened read-only by the scanner.                                                                                       |

The scanner also skips any top-level entry whose name starts with `.`. On startup the plugin migrates pre-3.7 layouts (`<id>.mbtiles_` and `mbtiles/` subdir) into this shape automatically; the migration is idempotent so a repeat startup is a no-op.

### Clearing a provider's cache

The cache is read before the tile server, so a tile cached while the server answered with an error image keeps being served. tile.openstreetmap.org, for example, sends an "access blocked" image with HTTP 200 to clients that don't follow its usage policy, and adding a proper `User-Agent` header afterwards doesn't replace the tiles already cached. Clear the cache to fetch every tile again: use the **Clear Entire Cache for this provider** button in the webapp, or

```bash
curl -X DELETE http://localhost:3000/signalk/chart-tiles/cache/<provider-id>
```

It answers `{"provider": "<provider-id>", "deletedTiles": <n>}`. Tiles seeded for offline use are removed too. The request is refused with 409 while a seeding, delete or migration job runs for the provider.

### Migrating a pre-3.7 PNG cache

Versions before 3.7 stored proxy-cached tiles as one PNG per tile under `<cachePath>/<provider.name>/<z>/<x>/<y>.<format>`. The 3.7 release moves all caching into mbtiles. To reuse an existing PNG cache instead of re-downloading:

```bash
# Kick off the migration (returns 202 immediately)
curl -X POST http://localhost:3000/signalk/chart-tiles/cache/<provider-id>/migrate \
  -H 'Content-Type: application/json' \
  -d '{"sourceName": "<legacy-dir-name>", "deleteSource": false}'

# Poll progress / final counts
curl http://localhost:3000/signalk/chart-tiles/cache/<provider-id>/migrate
```

`sourceName` defaults to `provider.name` (the human-readable name the old cache was keyed under). `deleteSource: true` removes each PNG after a successful insert; the default keeps the source files in place so a botched migration is recoverable. The migration is idempotent — re-running after a failure picks up where the last attempt left off.

### Supported chart formats

- [MBTiles](https://github.com/mapbox/mbtiles-spec) files
- Directory with cached [TMS](https://wiki.osgeo.org/wiki/Tile_Map_Service_Specification) tiles and `tilemapresource.xml`
- Directory with XYZ tiles and `metadata.json`
- Online [TMS](https://wiki.osgeo.org/wiki/Tile_Map_Service_Specification)

Tiles can be raster (`png`, `jpg`, `webp`) or vector (`pbf`, `mvt`).

Vector MBTiles converted from S-57 ENCs are reported with the chart type `S-57`, so that clients can apply chart symbology. They are recognised by their layer names (`LNDARE`, `DEPARE`, `DEPCNT`, `COALNE` or `SOUNDG`). A `type` of `S-57` or `tilelayer` in the MBTiles metadata takes precedence.

Publicly available MBTiles charts can be found from:

- [NOAA Nautical charts](https://distribution.charts.noaa.gov/ncds/index.html)
- [Finnish Transport Agency nautical charts](https://github.com/vokkim/rannikkokartat-mbtiles)
- [Signal K World Coastline Map](https://github.com/netAction/signalk-world-coastline-map), download [MBTiles release](https://github.com/netAction/signalk-world-coastline-map/releases/download/v1.0/signalk-world-coastline-map-database.tgz)

---

### API

Plugin adds support for `/resources/charts` endpoints described in [Signal K specification](http://signalk.org/specification/1.0.0/doc/otherBranches.html#resourcescharts):

#### List available charts

```bash
GET /signalk/v2/api/resources/charts/`
```

#### Return metadata for selected chart

```bash

GET /signalk/v2/api/resources/charts/${identifier}`
```

#### Chart Tiles

Chart tiles are retrieved using the url defined in the chart metadata.

For local chart files located in the Chart Path(s) defined in the plugin configuration, the url will be:

```bash
/signalk/chart-tiles/${identifier}/${z}/${x}/${y}
```

## License

Copyright 2018 Mikko Vesikkala

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

    http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.
