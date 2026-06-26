import http from "node:http";
import crypto from "node:crypto";
import { loadConfig } from "./config.js";
import { GiteaClient } from "./gitea.js";
import { reviewPullRequest } from "./reviewer.js";

const config = loadConfig();
const gitea = new GiteaClient({
  baseUrl: config.giteaBaseUrl,
  token: config.giteaToken,
});

// Основная HTTP-точка входа: health-check и прием webhook-событий от Gitea.
const server = http.createServer(async (request, response) => {
  try {
    if (request.method === "GET" && request.url === "/health") {
      await sendJson(response, 200, { ok: true, version: process.env.RENDER_GIT_COMMIT || process.env.GIT_COMMIT || "local" });
      return;
    }

    if (request.method !== "POST" || request.url !== "/webhook") {
      await sendJson(response, 404, { error: "not found" });
      return;
    }

    const rawBody = await readBody(request);
    if (!verifySignature(request, rawBody, config.webhookSecret)) {
      await sendJson(response, 401, { error: "invalid signature" });
      return;
    }

    const event = String(request.headers["x-gitea-event"] || "");
    if (!isSupportedPullRequestEvent(event)) {
      console.log(`Skipping unsupported Gitea event: ${event}`);
      await sendJson(response, 202, { skipped: true, reason: `unsupported event ${event}` });
      return;
    }

    const payload = JSON.parse(rawBody.toString("utf8"));
    const action = String(payload.action || "").toLowerCase();

    if (isClosedPullRequestAction(action)) {
      console.log(`Skipping closed pull request action: ${action}`);
      await sendJson(response, 202, { skipped: true, reason: `unsupported action ${action}` });
      return;
    }

    const result = await reviewPullRequest({ gitea, config, payload });
    await sendJson(response, 200, result);
  } catch (error) {
    console.error(error);
    await sendJson(response, 500, { error: error.message });
  }
});

server.listen(config.port, () => {
  console.log(`Gitea PR reviewer is listening on :${config.port}`);
});

// Проверяет HMAC-подпись webhook-тела, если в конфигурации задан secret.
function verifySignature(request, rawBody, secret) {
  if (!secret) return true;

  const header = request.headers["x-gitea-signature"];
  if (!header || Array.isArray(header)) return false;

  const expected = crypto.createHmac("sha256", secret).update(rawBody).digest("hex");
  const normalized = header.replace(/^sha256=/, "");

  if (expected.length !== normalized.length) return false;
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(normalized));
}

// Разрешает только события pull request, которые могут поменять решение ревьюера.
function isSupportedPullRequestEvent(event) {
  return [
    "pull_request",
    "pull_request_sync",
    "pull_request_approved",
    "pull_request_review_approved",
  ].includes(event);
}

// Отсекает действия, где PR уже закрыт и автоматическое ревью не имеет смысла.
function isClosedPullRequestAction(action) {
  return ["closed", "merged", "deleted"].includes(action);
}

// Читает тело запроса целиком в Buffer, чтобы его можно было и проверить, и распарсить.
function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("error", reject);
    request.on("end", () => resolve(Buffer.concat(chunks)));
  });
}

// Отправляет JSON-ответ с единым content-type.
async function sendJson(response, status, body) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}
