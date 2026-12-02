/**
 * Builds the location argument for the @signalk/mbtiles constructor.
 *
 * Given a string, the library runs it through url.parse and unescapes the
 * pathname, so a file path is read as a URL: a Windows drive letter becomes
 * the URL scheme and is dropped, '#' starts a fragment and '%41' turns into
 * 'A'. Passing an already-parsed object skips that step and opens the file at
 * exactly the given path.
 *
 * Input:  ('C:\\charts\\#1\\cache.mbtiles', 'rwc')
 * String: url.parse gives pathname '/charts/' (drive and file name lost)
 * Object: { pathname: 'C:\\charts\\#1\\cache.mbtiles', query: { mode: 'rwc' } }
 */

/** SQLite open mode: read-only, read-write, or read-write-create. */
export type MbtilesMode = 'ro' | 'rw' | 'rwc'

export interface MbtilesUri {
  pathname: string
  query: { mode: MbtilesMode }
}

export const mbtilesUri = (file: string, mode: MbtilesMode): MbtilesUri => ({
  pathname: file,
  query: { mode }
})
