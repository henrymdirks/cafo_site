import { readPoint, recordBytes } from "./points.js";

const byId = (id) => document.getElementById(id);
const number = new Intl.NumberFormat("en-US");
const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });
const percent = new Intl.NumberFormat("en-US", { style: "percent", maximumFractionDigits: 2 });
const mobile = matchMedia("(max-width: 720px)");
const voteButtons = Array.from(document.querySelectorAll("[data-choice]"));
const layerButtons = Array.from(document.querySelectorAll("[data-layer]"));
const filters = Array.from(document.querySelectorAll("[name=filter]"));
const voteFilters = Array.from(document.querySelectorAll("[name=vote-filter]"));
const nextButton = byId("next-detection");
const nextStatus = byId("next-detection-status");
const maxZoom = 19;
const detectionViewMeters = 320;

let dataset, points, clusterWorker, moveFrame, voteRequest, focusMarker;
let token = 0;
let lagoonOnly = false;
let voteFilter = "all";
let votedIds = new Set();
let voteIndexRequest;
let voteIndexLoadedAt = 0;
const votesDuringIndexLoad = new Set();
let activeLayer = "streets";
let selected = null;
let groupIds = null;
let voteState = null;
let lagoonReport = null;
let tileTimer;
const visitedDetections = new Set();
let nextRequest = 0;

function setMapNotice(message) {
  byId("map-notice").textContent = message;
  byId("map-notice").hidden = !message;
}

function failMap() {
  byId("map-count").textContent = "Detections unavailable";
  setMapNotice("The detection map could not load. Reload the page to try again.");
  nextButton.disabled = true;
}

if (!window.L) {
  failMap();
  throw new Error("Leaflet failed to load");
}

const L = window.L;
const map = L.map("map", {
  zoomControl: false,
  minZoom: 3,
  zoomSnap: 0.5,
  maxZoom,
  maxBounds: [[-60, -179.99], [82, 179.99]],
  maxBoundsViscosity: 1,
}).setView([38.3, -96], 4);

const baseLayers = {
  streets: L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
    className: "street-tiles",
    noWrap: true,
    maxZoom,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
  }),
  aerial: L.tileLayer("https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryOnly/MapServer/tile/{z}/{y}/{x}", {
    noWrap: true,
    maxZoom,
    // Scale the imagery at closer zooms. USGS does not reliably serve tiles above 16.
    maxNativeZoom: 16,
    attribution: 'Imagery USDA / <a href="https://www.usgs.gov/programs/national-geospatial-program/national-map">USGS The National Map</a>',
  }),
};
for (const [name, layer] of Object.entries(baseLayers)) {
  layer.on("tileerror", () => {
    if (name !== activeLayer) return;
    clearTimeout(tileTimer);
    tileTimer = setTimeout(() => setMapNotice("Some background map tiles are unavailable."), 180);
  });
  layer.on("loading", () => {
    if (name === activeLayer) {
      clearTimeout(tileTimer);
      setMapNotice("");
    }
  });
}
baseLayers.streets.addTo(map);
map.attributionControl.setPrefix(false);
L.control.zoom({ position: "topright" }).addTo(map);
const markers = new Map();
const selectionPane = map.createPane("selection");
selectionPane.style.zIndex = "625";
selectionPane.style.pointerEvents = "none";
const selectionRing = L.circleMarker([0, 0], {
  pane: "selection", interactive: false, radius: 12, className: "selection-ring",
  weight: 3, fill: false,
});

function changeLayer(name) {
  if (activeLayer === name) return;
  map.removeLayer(baseLayers[activeLayer]);
  clearTimeout(tileTimer);
  setMapNotice("");
  activeLayer = name;
  baseLayers[name].addTo(map);
  layerButtons.forEach((button) => button.setAttribute("aria-pressed", String(button.dataset.layer === name)));
  byId("inspect").textContent = name === "aerial" ? "Recenter on detection" : "View aerial imagery";
}

function focusDetection() {
  if (!selected) return;
  const location = L.latLng(selected.lat, selected.lon);
  const detailZoom = map.getBoundsZoom(location.toBounds(detectionViewMeters), false, [32, 32]);
  map.setView(location, Math.max(detailZoom, map.getZoom()), { animate: false });
  changeLayer("aerial");
  if (mobile.matches) byId("map").scrollIntoView({ block: "start" });
}

function fitDataset() {
  if (!dataset) return;
  const padding = mobile.matches ? [22, 28] : [45, 55];
  map.fitBounds(dataset.bounds, { padding, animate: false });
}

function queueViewport() {
  if (!points || !clusterWorker) return;
  cancelAnimationFrame(moveFrame);
  const nextToken = ++token;
  moveFrame = requestAnimationFrame(() => {
    const bounds = map.getBounds();
    clusterWorker.postMessage({
      token: nextToken,
      zoom: map.getZoom(),
      lagoonOnly,
      voteFilter,
      bounds: {
        north: bounds.getNorth(), south: bounds.getSouth(),
        west: bounds.getWest(), east: bounds.getEast(),
      },
    });
  });
}

function markerIcon(group) {
  if (group.count === 1) {
    const variant = group.lagoonCount ? " lagoon" : "";
    const active = selected?.id === group.id ? " active" : "";
    return L.divIcon({
      className: "detection-marker", html: `<span class="marker-ring${variant}${active}"></span>`, iconSize: [32, 32],
    });
  }
  // Scale by orders of magnitude so small groups stay readable and large ones stay bounded.
  const size = Math.min(76, Math.round(25 + 10 * Math.log10(group.count)));
  const lagoonShare = 100 * group.lagoonCount / group.count;
  return L.divIcon({
    className: "detection-marker",
    html: `<span class="marker-cluster" style="--lagoon-share: ${lagoonShare}%">${compact.format(group.count)}</span>`,
    iconSize: [size, size],
  });
}

function renderMarkers({ data }) {
  if (data.token !== token) return;
  byId("map-count").textContent = `${number.format(data.visible)} in view`;
  const current = new Set(data.groups.map((group) => group.key));
  for (const [key, marker] of markers) {
    if (!current.has(key)) {
      marker.remove();
      markers.delete(key);
    }
  }
  for (const group of data.groups) {
    const label = group.count === 1
      ? `Review detection ${group.id}, ${group.lagoonCount ? "with lagoon" : "no lagoon"}`
      : `${number.format(group.count)} detections, ${number.format(group.lagoonCount)} with lagoon, ${group.ids ? "choose a detection" : "zoom in"}`;
    let marker = markers.get(group.key);
    if (!marker) {
      marker = L.marker([group.lat, group.lon], {
        icon: markerIcon(group), title: label, alt: label,
      }).addTo(map);
      marker.on("click", () => activateMarker(marker));
      markers.set(group.key, marker);
    } else {
      if (marker.group.count !== group.count || marker.group.lagoonCount !== group.lagoonCount) {
        marker.setIcon(markerIcon(group));
      }
      marker.setLatLng([group.lat, group.lon]);
    }
    marker.group = group;
    const element = marker.getElement();
    element.title = label;
    element.setAttribute("aria-label", label);
  }
  highlightSelected();
}

function highlightSelected() {
  const position = selected && [selected.lat, selected.lon];
  const inspect = position && map.getZoom() >= 16;
  const selectedPixel = inspect && map.latLngToLayerPoint(position);
  if (inspect && !markers.has(`point-${selected.id}`)) {
    selectionRing.setLatLng(position).setStyle({ color: selected.lagoon ? "var(--lagoon)" : "var(--no-lagoon)" }).addTo(map);
  } else {
    selectionRing.remove();
  }
  for (const [key, marker] of markers) {
    const active = key === `point-${selected?.id}`;
    const element = marker.getElement();
    const ring = element.querySelector(".marker-ring");
    ring?.classList.toggle("active", active);
    // Clear any numbered cluster that would cover the site under review.
    const covered = selectedPixel && !ring &&
      selectedPixel.distanceTo(map.latLngToLayerPoint(marker.getLatLng())) < marker.options.icon.options.iconSize[0] / 2;
    element.hidden = Boolean(covered);
    marker.setZIndexOffset(active ? 1000 : 0);
  }
}

function activateMarker(marker) {
  const { group } = marker;
  if (group.count === 1) {
    focusMarker = marker;
    selectDetection(group.id);
  } else if (group.ids) {
    focusMarker = marker;
    showGroup(group.ids);
  } else {
    closeReview(false);
    map.setView(group.center, Math.min(map.getZoom() + 2, 17));
  }
}

function showPanel(panel, focus = false) {
  ["empty", "group", "detail"].forEach((name) => { byId(name).hidden = name !== panel; });
  if (focus) {
    byId(`${panel}-title`).focus({ preventScroll: true });
    if (panel !== "detail" || !mobile.matches) byId("review").scrollIntoView({ block: "nearest" });
  }
}

function resetNextSearch() {
  nextRequest++;
  nextButton.disabled = !selected || voteFilters.some((input) => input.checked && input.value !== voteFilter);
  nextStatus.textContent = "";
}

function restartRoute() {
  visitedDetections.clear();
  if (selected) visitedDetections.add(selected.id);
  resetNextSearch();
}

function findNextDetection() {
  if (!selected || nextButton.disabled) return;
  nextButton.disabled = true;
  clusterWorker.postMessage({
    next: { request: ++nextRequest, id: selected.id, visited: visitedDetections, lagoonOnly, voteFilter },
  });
}

function receiveMapUpdate(event) {
  const { nextRequest: request, nearestId } = event.data;
  if (request === undefined) {
    renderMarkers(event);
    return;
  }
  if (request !== nextRequest) return;
  if (nearestId === null) {
    nextStatus.textContent = "No more detections match these filters.";
    return;
  }
  if (voteFilter !== "all" && votedIds.has(nearestId) !== (voteFilter === "voted")) {
    resetNextSearch();
    findNextDetection();
    return;
  }
  selectDetection(nearestId, { advance: true });
  nextButton.focus({ preventScroll: true });
}

function closeReview(restoreFocus = true) {
  if (groupIds && selected && restoreFocus) {
    showGroup(groupIds);
    return;
  }
  voteRequest?.abort();
  selected = null;
  groupIds = null;
  restartRoute();
  showPanel("empty");
  highlightSelected();
  if (restoreFocus) (focusMarker?.getElement() ?? byId("reset")).focus();
  focusMarker = null;
}

function showGroup(ids) {
  voteRequest?.abort();
  selected = null;
  groupIds = ids;
  restartRoute();
  byId("group-title").textContent = `${number.format(ids.length)} nearby detections`;
  const items = ids.map((id) => {
    const item = document.createElement("li");
    const button = document.createElement("button");
    const point = readPoint(points, id);
    button.type = "button";
    button.textContent = `Detection ${number.format(id)} · ${percent.format(point.confidence)} CAFO probability`;
    button.addEventListener("click", () => selectDetection(id, { fromGroup: true }));
    item.append(button);
    return item;
  });
  byId("group-list").replaceChildren(...items);
  showPanel("group", true);
  highlightSelected();
}

function selectDetection(id, { fromGroup = false, advance = false } = {}) {
  voteRequest?.abort();
  if (!fromGroup) groupIds = null;
  selected = readPoint(points, id);
  if (!advance) visitedDetections.clear();
  visitedDetections.add(id);
  resetNextSearch();
  const { lat, lon, cafo, lagoon, confidence, lagoonConfidence, source } = selected;
  byId("detail-id").textContent = `Detection ${number.format(id)}`;
  byId("coordinates").textContent = `${lat.toFixed(6)}, ${lon.toFixed(6)}`;
  byId("cafo").textContent = `${cafo ? "Detected" : "Not detected"} · ${percent.format(confidence)}`;
  byId("lagoon").textContent = `${lagoon ? "Detected" : "Not detected"} · ${percent.format(lagoonConfidence)}`;
  byId("lagoon").classList.toggle("lagoon", lagoon);
  byId("source").textContent = dataset.sources[source];
  showPanel("detail", !advance);
  focusDetection();
  highlightSelected();
  loadVotes();
}

function renderVote({ message = "", busy = false, error = false, retry = false } = {}) {
  for (const button of voteButtons) {
    button.disabled = busy || !voteState;
    button.setAttribute("aria-pressed", String(voteState?.review.choice === button.dataset.choice));
  }
  byId("vote-status").classList.toggle("error", error);
  byId("vote-status").textContent = message;
  byId("retry-votes").hidden = !retry;
  byId("tally").hidden = !voteState;
  byId("legacy-tally").hidden = !voteState || voteState.correct + voteState.incorrect === 0;
  if (voteState) {
    const { correct, incorrect } = voteState.review;
    byId("tally").textContent = `${number.format(correct)} both correct · ${number.format(incorrect)} at least one wrong`;
    byId("legacy-tally").textContent = `Earlier CAFO-only votes · ${number.format(voteState.correct)} correct · ${number.format(voteState.incorrect)} incorrect`;
  }
}

function renderLagoonReport({ message = "", busy = false } = {}) {
  const button = byId("lagoon-report");
  const reportLabel = selected.lagoon ? "Report no lagoon here" : "Report a missed lagoon";
  button.textContent = lagoonReport?.reported ? "Undo lagoon report" : reportLabel;
  button.disabled = busy || !lagoonReport;
  byId("lagoon-report-status").textContent = message;
  byId("lagoon-report-count").hidden = !lagoonReport?.count;
  if (lagoonReport?.count) {
    byId("lagoon-report-count").textContent = `${number.format(lagoonReport.count)} lagoon ${lagoonReport.count === 1 ? "report" : "reports"}`;
  }
}

async function requestVotes({ signal, submission } = {}) {
  const response = await fetch(`/api/votes/${dataset.version}/${selected.id}`, {
    signal,
    ...(submission && {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(submission),
    }),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data?.review || !data?.lagoon) {
    throw new Error(data?.error ?? "Voting is temporarily unavailable. Try again shortly.");
  }
  return data;
}

async function loadVotes() {
  const request = new AbortController();
  voteRequest?.abort();
  voteRequest = request;
  voteState = null;
  lagoonReport = null;
  renderVote({ message: "Loading community votes…", busy: true });
  renderLagoonReport();
  try {
    const state = await requestVotes({ signal: request.signal });
    if (request.signal.aborted) return;
    if (state.correct + state.incorrect + state.review.correct + state.review.incorrect > 0) rememberVoted(selected.id);
    voteState = state;
    lagoonReport = state.lagoon;
    renderVote({ message: state.review.choice ? "You can change your vote." : "" });
    renderLagoonReport({ message: lagoonReport.reported ? "You reported a lagoon error." : "" });
  } catch (error) {
    if (!request.signal.aborted) renderVote({ message: error.message, retry: true, error: true });
  }
}

async function vote(choice) {
  if (!selected || !voteState || voteState.review.choice === choice) return;
  const id = selected.id;
  const request = new AbortController();
  voteRequest = request;
  renderVote({ message: "Saving your vote…", busy: true });
  try {
    // A save can complete after the reviewer moves to another detection.
    const state = await requestVotes({ submission: { choice, scope: "combined" } });
    rememberVoted(id);
    if (request.signal.aborted) return;
    voteState = state;
    renderVote({ message: "Your vote was saved." });
  } catch (error) {
    if (!request.signal.aborted) renderVote({ message: error.message, error: true });
  }
}

async function toggleLagoonReport() {
  if (!selected || !lagoonReport) return;
  const detection = selected;
  const reported = !lagoonReport.reported;
  renderLagoonReport({ message: "Saving…", busy: true });
  try {
    const state = await requestVotes({ submission: { reported } });
    if (selected !== detection) return;
    lagoonReport = state.lagoon;
    renderLagoonReport({ message: reported ? "Lagoon report saved." : "Lagoon report removed." });
  } catch (error) {
    if (selected === detection) renderLagoonReport({ message: error.message });
  }
}

function rememberVoted(id) {
  if (voteIndexRequest) votesDuringIndexLoad.add(id);
  if (votedIds.has(id)) return;
  votedIds.add(id);
  clusterWorker.postMessage({ votedId: id });
  if (voteFilter === "unvoted" && groupIds?.includes(id)) {
    groupIds = groupIds.filter((groupId) => groupId !== id);
    if (!groupIds.length) groupIds = null;
    if (!selected) {
      if (groupIds) showGroup(groupIds);
      else closeReview(false);
    }
  }
  if (voteFilter !== "all") {
    if (nextStatus.textContent) resetNextSearch();
    queueViewport();
  }
}

async function fetchVotedIds() {
  const ids = new Set();
  let after = 0;
  do {
    const response = await fetch(`/api/voted/${dataset.version}?after=${after}`);
    const page = await response.json().catch(() => null);
    if (!response.ok || !Array.isArray(page?.ids)) {
      throw new Error(page?.error ?? "Vote status is temporarily unavailable. Try again shortly.");
    }
    page.ids.forEach((id) => ids.add(id));
    after = page.next;
  } while (after !== null);

  for (const id of votesDuringIndexLoad) ids.add(id);
  votedIds = ids;
  clusterWorker.postMessage({ votedIds });
  voteIndexLoadedAt = Date.now();
}

async function applyVoteFilter(input) {
  const status = byId("vote-filter-status");
  status.textContent = "";
  resetNextSearch();
  if (input.value !== "all" && Date.now() - voteIndexLoadedAt >= 30_000) {
    status.textContent = "Loading community vote status…";
    voteIndexRequest ??= fetchVotedIds().finally(() => {
      voteIndexRequest = null;
      votesDuringIndexLoad.clear();
    });
    try {
      await voteIndexRequest;
    } catch (error) {
      if (input.checked) {
        voteFilters.find((option) => option.value === voteFilter).checked = true;
        status.textContent = error.message;
        resetNextSearch();
      }
      return;
    }
    if (!input.checked) return;
    status.textContent = "";
  }

  voteFilter = input.value;
  const selectedMatches = !selected || voteFilter === "all" || votedIds.has(selected.id) === (voteFilter === "voted");
  if (!selectedMatches || groupIds) closeReview(false);
  else restartRoute();
  queueViewport();
}

map.on("moveend zoomend resize", queueViewport);
new ResizeObserver(() => map.invalidateSize({ debounceMoveend: true })).observe(byId("map"));
layerButtons.forEach((button) => button.addEventListener("click", () => changeLayer(button.dataset.layer)));
filters.forEach((input) => input.addEventListener("change", () => {
  lagoonOnly = input.value === "lagoon";
  if ((selected && lagoonOnly && !selected.lagoon) || groupIds) closeReview(false);
  else restartRoute();
  queueViewport();
}));
voteFilters.forEach((input) => input.addEventListener("change", () => applyVoteFilter(input)));
byId("close-detail").addEventListener("click", () => closeReview());
byId("close-group").addEventListener("click", () => closeReview());
nextButton.addEventListener("click", findNextDetection);
byId("retry-votes").addEventListener("click", loadVotes);
byId("lagoon-report").addEventListener("click", toggleLagoonReport);
byId("home").addEventListener("click", (event) => {
  if (!dataset || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  closeReview(false);
  lagoonOnly = false;
  voteFilter = "all";
  for (const input of [...filters, ...voteFilters]) input.checked = input.defaultChecked;
  byId("vote-filter-status").textContent = "";
  changeLayer("streets");
  fitDataset();
  queueViewport();
  document.querySelector(".sidebar").scrollTop = 0;
  window.scrollTo(0, 0);
});
byId("reset").addEventListener("click", () => {
  closeReview(false);
  fitDataset();
});
byId("inspect").addEventListener("click", focusDetection);
voteButtons.forEach((button) => button.addEventListener("click", () => vote(button.dataset.choice)));

async function loadMap() {
  try {
    const summary = await fetch("/dataset.json", { cache: "no-cache" });
    if (!summary.ok) throw new Error("Dataset metadata unavailable");
    dataset = await summary.json();
    byId("total").textContent = number.format(dataset.count);
    byId("lagoon-total").textContent = number.format(dataset.lagoonCount);
    byId("reset").disabled = false;
    fitDataset();

    const response = await fetch(`/points-${dataset.version}.bin`);
    if (!response.ok) throw new Error("Detection data unavailable");
    const data = await response.arrayBuffer();
    if (data.byteLength !== dataset.count * recordBytes) throw new Error("Unexpected detection data size");
    clusterWorker = new Worker("/map-worker.js", { type: "module" });
    clusterWorker.onmessage = receiveMapUpdate;
    clusterWorker.onerror = failMap;
    points = new DataView(data);
    clusterWorker.postMessage({ points: data });
    byId("vote-filter").disabled = false;
    queueViewport();
  } catch (error) {
    console.error(error);
    failMap();
  }
}

loadMap();
