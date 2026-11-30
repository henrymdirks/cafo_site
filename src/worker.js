import dataset from "./dataset.generated.json";

const cookieName = "cafo_voter";
const uuidPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const readVotes = `
  SELECT COALESCE(t.correct, 0) AS correct, COALESCE(t.incorrect, 0) AS incorrect,
         COALESCE(t.review_correct, 0) AS review_correct, COALESCE(t.review_incorrect, 0) AS review_incorrect,
         v.correct AS choice, v.includes_lagoon,
         (SELECT COUNT(*) FROM lagoon_reports WHERE dataset = ?1 AND detection_id = ?2) AS lagoon_reports,
         EXISTS(SELECT 1 FROM lagoon_reports WHERE dataset = ?1 AND detection_id = ?2 AND voter = ?3) AS reported
  FROM (SELECT 1) AS detection
  LEFT JOIN vote_totals t ON t.dataset = ?1 AND t.detection_id = ?2
  LEFT JOIN votes v ON v.dataset = ?1 AND v.detection_id = ?2 AND v.voter = ?3
`;
const saveVote = `
  INSERT INTO votes (dataset, detection_id, voter, correct, includes_lagoon) VALUES (?1, ?2, ?3, ?4, ?5)
  ON CONFLICT (dataset, detection_id, voter) DO UPDATE SET
    correct = excluded.correct, includes_lagoon = excluded.includes_lagoon
  WHERE excluded.includes_lagoon >= votes.includes_lagoon
    AND (votes.correct != excluded.correct OR votes.includes_lagoon != excluded.includes_lagoon)
`;
const addLagoonReport = `INSERT OR IGNORE INTO lagoon_reports (dataset, detection_id, voter) VALUES (?1, ?2, ?3)`;
const removeLagoonReport = `DELETE FROM lagoon_reports WHERE dataset = ?1 AND detection_id = ?2 AND voter = ?3`;
const votedPageSize = 4096;
const listVoted = `
  SELECT detection_id FROM vote_totals
  WHERE dataset = ?1 AND detection_id > ?2 AND detection_id <= ?3
    AND (correct > 0 OR incorrect > 0)
  ORDER BY detection_id
  LIMIT ?4
`;

function json(data, status = 200, headers = {}) {
  return Response.json(data, {
    status,
    headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...headers },
  });
}

async function readVotedPage(request, db, url, version) {
  if (version !== dataset.version) return json({ error: "The dataset changed. Reload the map and try again." }, 409);
  if (request.method !== "GET") return json({ error: "Method not allowed." }, 405, { Allow: "GET" });
  const after = url.searchParams.get("after") ?? "0";
  if (!/^(0|[1-9][0-9]{0,8})$/.test(after) || Number(after) > dataset.count) {
    return json({ error: "Invalid detection cursor." }, 400);
  }

  try {
    const { results } = await db.prepare(listVoted)
      .bind(version, Number(after), dataset.count, votedPageSize + 1).all();
    const ids = results.slice(0, votedPageSize).map(({ detection_id }) => detection_id);
    return json({ ids, next: results.length > votedPageSize ? ids.at(-1) : null });
  } catch (error) {
    console.error("Vote status request failed", error);
    return json({ error: "Vote status is temporarily unavailable. Try again shortly." }, 503);
  }
}

async function readSubmission(request) {
  const reader = request.body?.getReader();
  if (!reader) return null;

  const bytes = new Uint8Array(100);
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (length + value.length > bytes.length) {
      await reader.cancel();
      return null;
    }
    bytes.set(value, length);
    length += value.length;
  }
  try {
    return JSON.parse(new TextDecoder().decode(bytes.subarray(0, length)));
  } catch {
    return null;
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(request);

    const voted = /^\/api\/voted\/([a-f0-9]{24})$/.exec(url.pathname);
    if (voted) return readVotedPage(request, env.DB, url, voted[1]);

    const match = /^\/api\/votes\/([a-f0-9]{24})\/([1-9][0-9]{0,8})$/.exec(url.pathname);
    if (!match) return json({ error: "Detection not found." }, 404);
    if (match[1] !== dataset.version) return json({ error: "The dataset changed. Reload the map and try again." }, 409);
    const id = Number(match[2]);
    if (id > dataset.count) return json({ error: "Detection not found." }, 404);
    if (request.method !== "GET" && request.method !== "PUT") {
      return json({ error: "Method not allowed." }, 405, { Allow: "GET, PUT" });
    }

    const cookies = (request.headers.get("Cookie") || "").split(/;\s*/);
    const incoming = cookies.find((cookie) => cookie.startsWith(cookieName + "="))?.slice(cookieName.length + 1);
    const existing = uuidPattern.test(incoming ?? "");
    const voter = existing ? incoming : crypto.randomUUID();
    const cookie = `${cookieName}=${voter}; Path=/api/votes; Max-Age=31536000; HttpOnly; SameSite=Lax`
      + (url.protocol === "https:" ? "; Secure" : "");

    try {
      const read = env.DB.prepare(readVotes).bind(dataset.version, id, voter);
      let result;
      if (request.method === "PUT") {
        if (request.headers.get("Origin") !== url.origin) {
          return json({ error: "Review requests must come from the map." }, 403);
        }
        if (!existing) return json({ error: "Allow browser cookies and reopen the detection to submit a review." }, 428);
        if (request.headers.get("Content-Type")?.split(";")[0] !== "application/json") {
          return json({ error: "Invalid review format." }, 415);
        }
        const { choice, scope, reported } = (await readSubmission(request)) ?? {};
        let write;
        if (typeof reported === "boolean" && choice === undefined && scope === undefined) {
          write = env.DB.prepare(reported ? addLagoonReport : removeLagoonReport).bind(dataset.version, id, voter);
        } else if ((choice === "correct" || choice === "incorrect") && reported === undefined &&
                   (scope === undefined || scope === "combined")) {
          write = env.DB.prepare(saveVote)
            .bind(dataset.version, id, voter, Number(choice === "correct"), Number(scope === "combined"));
        } else {
          return json({ error: "Invalid review submission." }, 400);
        }
        const [, updated] = await env.DB.batch([write, read]);
        result = updated.results[0];
        if (choice && scope === undefined && result.includes_lagoon) {
          return json({ error: "Reload the map to use the updated review controls." }, 409);
        }
      } else {
        result = await read.first();
      }
      const choice = result.choice === null ? null : result.choice === 1 ? "correct" : "incorrect";
      return json({
        correct: result.correct - result.review_correct,
        incorrect: result.incorrect - result.review_incorrect,
        choice: result.includes_lagoon ? null : choice,
        review: {
          correct: result.review_correct, incorrect: result.review_incorrect,
          choice: result.includes_lagoon ? choice : null,
        },
        lagoon: { count: result.lagoon_reports, reported: Boolean(result.reported) },
      }, 200, existing ? {} : { "Set-Cookie": cookie });
    } catch (error) {
      console.error("Vote database request failed", error);
      return json({ error: "Voting is temporarily unavailable. Try again shortly." }, 503);
    }
  },
};
