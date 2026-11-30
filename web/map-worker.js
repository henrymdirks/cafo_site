import { readPoint, recordBytes } from "./points.js";

let x, y, latRadians, lagoon, count;
let votedIds = new Set();

function project(lat, lon) {
  const sin = Math.sin(lat * Math.PI / 180);
  return [(lon + 180) / 360, 0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)];
}

const longitude = (x) => x * 360 - 180;
const latitude = (y) => Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180 / Math.PI;
const inset = (value, min, max) => Math.max(min, Math.min(max, value));

function initialize(data) {
  const view = new DataView(data);
  count = view.byteLength / recordBytes;
  x = new Float64Array(count);
  y = new Float64Array(count);
  latRadians = new Float64Array(count);
  lagoon = new Uint8Array(count);
  for (let i = 0; i < count; i++) {
    const point = readPoint(view, i + 1);
    [x[i], y[i]] = project(point.lat, point.lon);
    latRadians[i] = point.lat * Math.PI / 180;
    lagoon[i] = point.lagoon;
  }
}

function matchesFilters(index, lagoonOnly, voteFilter) {
  return (!lagoonOnly || lagoon[index]) &&
    (voteFilter === "all" || votedIds.has(index + 1) === (voteFilter === "voted"));
}

function findNearest({ request, id, visited, lagoonOnly, voteFilter }) {
  const anchor = id - 1;
  const latitude = latRadians[anchor];
  const cosine = Math.cos(latitude);
  let bestDistance = Infinity;
  let nearestId = null;

  for (let i = 0; i < count; i++) {
    if (i === anchor || !matchesFilters(i, lagoonOnly, voteFilter) || visited.has(i + 1)) continue;
    // The haversine term preserves distance order without converting each candidate to meters.
    const northSouth = Math.sin((latRadians[i] - latitude) / 2) ** 2;
    const eastWest = Math.sin((x[i] - x[anchor]) * Math.PI) ** 2;
    const distance = northSouth + cosine * Math.cos(latRadians[i]) * eastWest;
    if (distance < bestDistance) {
      bestDistance = distance;
      nearestId = i + 1;
    }
  }

  self.postMessage({ nextRequest: request, nearestId });
}

function query({ token, bounds, zoom, lagoonOnly, voteFilter }) {
  const [left, bottom] = project(bounds.south, bounds.west);
  const [right, top] = project(bounds.north, bounds.east);
  const cell = (zoom < 8 ? 72 : zoom < 17 ? 37 : 25) / (256 * 2 ** zoom);
  const tilesAcross = Math.ceil(1 / cell);
  const cells = new Map();
  let visible = 0;

  for (let i = 0; i < count; i++) {
    if (x[i] < left || x[i] > right || y[i] < top || y[i] > bottom || !matchesFilters(i, lagoonOnly, voteFilter)) continue;
    visible++;
    const key = Math.floor(x[i] / cell) + Math.floor(y[i] / cell) * tilesAcross;
    let group = cells.get(key);
    if (!group) {
      group = { key, count: 0, lagoonCount: 0, x: 0, y: 0, id: i + 1 };
      if (zoom >= 17) group.ids = [];
      cells.set(key, group);
    }
    group.count++;
    group.lagoonCount += lagoon[i];
    group.x += x[i];
    group.y += y[i];
    group.ids?.push(i + 1);
  }

  const groups = Array.from(cells.values(), (group) => {
    const cluster = group.count > 1;
    const centerX = group.x / group.count;
    const centerY = group.y / group.count;
    // Nudge overview clusters toward their cell centers to reduce visual overlap.
    let markerX = centerX;
    let markerY = centerY;
    if (cluster && zoom < 8) {
      const gridX = (group.key % tilesAcross + 0.5) * cell;
      const gridY = (Math.floor(group.key / tilesAcross) + 0.5) * cell;
      markerX = inset(centerX * 0.6 + gridX * 0.4, left, right);
      markerY = inset(centerY * 0.6 + gridY * 0.4, top, bottom);
    }
    return {
      key: cluster ? `group-${zoom}-${group.key}` : `point-${group.id}`,
      count: group.count,
      lagoonCount: group.lagoonCount,
      id: group.id,
      ids: group.ids,
      lon: longitude(markerX),
      lat: latitude(markerY),
      center: cluster ? [latitude(centerY), longitude(centerX)] : null,
    };
  });
  self.postMessage({ token, visible, groups });
}

self.onmessage = ({ data }) => {
  if (data.points) initialize(data.points);
  else if (data.votedIds) votedIds = data.votedIds;
  else if (data.votedId) votedIds.add(data.votedId);
  else if (data.next) findNearest(data.next);
  else query(data);
};
