// Matches the little-endian record written by scripts/build.py.
export const recordBytes = 16;

export function readPoint(view, id) {
  const offset = (id - 1) * recordBytes;
  const flags = view.getUint16(offset + 14, true);
  return {
    id,
    lon: view.getInt32(offset, true) / 1_000_000,
    lat: view.getInt32(offset + 4, true) / 1_000_000,
    confidence: view.getUint16(offset + 8, true) / 10_000,
    lagoonConfidence: view.getUint16(offset + 10, true) / 10_000,
    source: view.getUint16(offset + 12, true),
    cafo: Boolean(flags & 1),
    lagoon: Boolean(flags & 2),
  };
}
