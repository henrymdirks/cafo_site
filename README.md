# CAFO Detection Map

Explore detections from `ALL_final_detections_combined.csv`. Select a numbered group to zoom in, or select a point to see its coordinates, model probabilities, source file, and community votes. Switch to **Aerial** to inspect a location using USGS imagery.

## Run locally

Use Node.js 22 or newer and Python 3. From the project directory, run:

```sh
npm ci
npm run dev
```

Open [http://localhost:8787](http://localhost:8787). The dev command builds the map and applies the SQL migration to Wrangler's local D1 database.

## Deploy to Cloudflare

1. Sign in with `npx wrangler login`.
2. Run `npx wrangler d1 create cafo-votes`. If Wrangler offers to add the binding automatically, decline and put the returned database ID in the existing `DB` binding in `wrangler.jsonc`.
3. Run `npm run deploy`, then open the `workers.dev` URL printed by Wrangler.

The build packages each CSV detection into a static map asset and excludes the raw CSV from deployment. Map assets are served directly by Cloudflare. Vote reads and writes run through a Worker with a D1 database. This setup fits the [Workers Free](https://developers.cloudflare.com/workers/static-assets/billing-and-limitations/) and [D1 Free](https://developers.cloudflare.com/d1/platform/pricing/) plans within their quotas. The basemap requests tiles directly from [OpenStreetMap](https://operations.osmfoundation.org/policies/tiles/) and [USGS The National Map](https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryOnly/MapServer).

Votes are anonymous. A browser cookie identifies one editable vote per detection. Different browser profiles can vote independently. Votes apply to the dataset version shown on the map. A build that changes the packed records or their order creates a new dataset version, and previous votes stay in D1 under their original version.
