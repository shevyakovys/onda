import { failure, json, newSecret, projectUrl, readObject, RequestError, rpc, secretHash, userId, uuidPattern } from "../_shared/ondo-edge.ts";

const actions = new Set(["status", "connect_telegram", "diagnose_telegram", "setup_email", "set_enabled"]);
const origins = new Set((Deno.env.get("ONDO_WEB_ORIGINS") ?? "https://shevyakovys.github.io").split(",").map(origin => origin.trim()));

async function telegram(token: string, method: string, values: object = {}) {
  let response;
  try {
    response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(values),
      redirect: "error",
      signal: AbortSignal.timeout(6500)
    });
  } catch {
    throw new RequestError(502, "telegram_unavailable");
  }
  if (response.status === 401 || response.status === 404) throw new RequestError(400, "invalid_bot_token");
  if (!response.ok) throw new RequestError(502, "telegram_unavailable");
  const data = await response.json();
  if (!data.ok) throw new RequestError(502, "telegram_unavailable");
  return data.result;
}

function intakeUrl(channel: string, workspaceId: string) {
  return `${projectUrl}/functions/v1/ondo-intake/${channel}/${workspaceId}`;
}

type WorkspaceOwner = { p_workspace_id: string; p_user_id: string };

function telegramToken(value: unknown) {
  if (typeof value !== "string" || !/^\d{1,20}:[A-Za-z0-9_-]{20,100}$/.test(value.trim())) {
    throw new RequestError(400, "invalid_bot_token");
  }
  return value.trim();
}

async function telegramBot(token: string) {
  const bot = await telegram(token, "getMe");
  if (!bot?.is_bot || !Number.isSafeInteger(bot.id)) throw new RequestError(400, "invalid_bot_token");
  return bot;
}

async function diagnoseTelegram(owner: WorkspaceOwner, value: unknown) {
  const token = telegramToken(value);
  const bot = await telegramBot(token);
  if (!await rpc("ondo_telegram_bot_matches", { ...owner, p_bot_id: String(bot.id) })) {
    throw new RequestError(409, "telegram_bot_mismatch");
  }
  const webhook = await telegram(token, "getWebhookInfo");
  if (typeof webhook?.url !== "string") throw new RequestError(502, "telegram_unavailable");
  const endpoint = intakeUrl("telegram", owner.p_workspace_id);
  const lastError = new Date(Number(webhook.last_error_date) * 1000);
  return {
    state: !webhook.url ? "missing" : webhook.url === endpoint ? "ready" : "different_endpoint",
    pending_count: Number.isSafeInteger(webhook.pending_update_count) ? Math.max(0, webhook.pending_update_count) : 0,
    last_error_at: webhook.last_error_date > 0 && Number.isFinite(lastError.getTime()) ? lastError.toISOString() : null
  };
}

async function connectTelegram(owner: WorkspaceOwner, value: unknown) {
  const token = telegramToken(value);
  const bot = await telegramBot(token);
  const username = bot.username || bot.active_usernames?.[0];
  if (typeof username !== "string" || !/^[A-Za-z0-9_]{5,64}$/.test(username)) {
    throw new RequestError(400, "invalid_bot_token");
  }
  const webhook = await telegram(token, "getWebhookInfo");
  const endpoint = intakeUrl("telegram", owner.p_workspace_id);
  if (webhook?.url && webhook.url !== endpoint) throw new RequestError(409, "telegram_webhook_in_use");
  const secret = newSecret();
  const hash = await secretHash(secret);
  const state = await rpc("ondo_channel_configure", {
    ...owner, p_channel: "telegram", p_key_hash: hash, p_bot_id: String(bot.id), p_username: username
  });
  if (state !== "reserved") throw new RequestError(409, state);

  // Keep the reservation until it expires if Telegram's response is uncertain. A retry can rotate the secret safely.
  const connected = await telegram(token, "setWebhook", { url: endpoint, secret_token: secret, allowed_updates: ["message"] });
  if (connected !== true) throw new RequestError(502, "telegram_unavailable");

  const ready = await rpc("ondo_telegram_finish", { ...owner, p_key_hash: hash, p_success: true });
  if (!ready) throw new RequestError(409, "connection_busy");
}

Deno.serve(async (request: Request) => {
  const origin = request.headers.get("origin");
  const headers = new Headers({ Vary: "Origin" });
  if (origin && (origins.has(origin) || /^http:\/\/(?:localhost|127\.0\.0\.1):\d{1,5}$/.test(origin))) {
    headers.set("Access-Control-Allow-Origin", origin);
    headers.set("Access-Control-Allow-Methods", "POST, OPTIONS");
    headers.set("Access-Control-Allow-Headers", "authorization, apikey, content-type");
  } else if (origin) {
    return failure(new RequestError(403, "forbidden"), headers);
  }
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });
  if (request.method !== "POST") return failure(new RequestError(405, "method_not_allowed"), headers);

  try {
    const data = await readObject(request, 4096);
    if (!actions.has(data.action) || typeof data.workspace_id !== "string" || !uuidPattern.test(data.workspace_id)) {
      throw new RequestError(400, "invalid_payload");
    }
    const owner = { p_workspace_id: data.workspace_id.toLowerCase(), p_user_id: await userId(request) };
    const channels = await rpc("ondo_channel_status", { ...owner, p_owner: data.action !== "status" });
    if (data.action === "status") return json({ channels }, 200, headers);
    if (data.action === "diagnose_telegram") {
      if (!channels.telegram) throw new RequestError(409, "not_connected");
      const telegram_diagnostic = await diagnoseTelegram(owner, data.bot_token);
      return json({ channels, telegram_diagnostic }, 200, headers);
    }

    if (data.action === "setup_email") {
      const secret = newSecret();
      const emailCredentials = { ...owner, p_key_hash: await secretHash(secret) };
      if (data.only_if_missing === true) {
        if (!await rpc("ondo_email_channel_create", emailCredentials)) {
          throw new RequestError(409, "email_already_connected");
        }
      } else {
        await rpc("ondo_channel_configure", { ...emailCredentials, p_channel: "email" });
      }
      return json({ endpoint: intakeUrl("email", owner.p_workspace_id), secret, channels: {
        ...channels, email: { last_received_at: null, received_count: 0, ...channels.email, enabled: true,
          last_gmail_sync_at: null, last_gmail_sync_result: null }
      } }, 200, headers);
    }
    if (data.action === "connect_telegram") {
      await connectTelegram(owner, data.bot_token);
    } else {
      if (!["telegram", "email"].includes(data.channel) || typeof data.enabled !== "boolean") {
        throw new RequestError(400, "invalid_payload");
      }
      if (!await rpc("ondo_channel_toggle", { ...owner, p_channel: data.channel, p_enabled: data.enabled })) {
        throw new RequestError(409, channels[data.channel] ? "connection_busy" : "not_connected");
      }
    }
    return json({ channels: await rpc("ondo_channel_status", owner) }, 200, headers);
  } catch (error) {
    return failure(error, headers);
  }
});
