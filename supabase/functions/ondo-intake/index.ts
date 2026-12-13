import { bearer, failure, json, readObject, RequestError, rpc, secretHash, uuidPattern } from "../_shared/ondo-edge.ts";

const gmailSyncResults = new Set(["ok", "gmail_error", "delivery_error"]);

function text(value: unknown, length: number) {
  if (typeof value !== "string") return "";
  return Array.from(value.replaceAll("\0", "").trim()).slice(0, length).join("");
}

function telegramLead(data: Record<string, any>) {
  const message = data.message;
  const sender = message?.from;
  if (message?.chat?.type !== "private" || !sender || sender.is_bot ||
    !Number.isSafeInteger(message.chat.id) || !Number.isSafeInteger(message.message_id)) return null;

  const request = text(message.text ?? message.caption, 4000);
  if (!request || /^\/(?:start|help)(?:@\w+)?(?:\s|$)/i.test(request)) return null;
  const name = [text(sender.first_name, 120), text(sender.last_name, 120)].filter(Boolean).join(" ");
  const username = text(sender.username, 64);
  return {
    id: `${message.chat.id}:${message.message_id}`,
    name: text(name, 120) || "Клиент из Telegram",
    contact: username ? `@${username}` : `Telegram ID ${message.chat.id}`,
    request
  };
}

function emailLead(data: Record<string, unknown>) {
  const from = text(data.from, 240);
  const subject = text(data.subject, 300);
  const body = text(data.text, 4000);
  if (typeof data.id !== "string" || !/^[A-Za-z0-9._:-]{1,200}$/.test(data.id) || !from || (!subject && !body)) {
    throw new RequestError(400, "invalid_payload");
  }
  const address = from.match(/^(.*?)\s*<([^<>]+)>\s*$/);
  const name = address?.[1].trim().replace(/^"|"$/g, "") || address?.[2] || from;
  return { id: data.id, name: text(name, 120) || "Письмо клиента", contact: address?.[2].trim() || from,
    request: text([subject, body].filter(Boolean).join("\n\n"), 4000) };
}

Deno.serve(async (request: Request) => {
  if (request.method !== "POST") return failure(new RequestError(405, "method_not_allowed"));
  const path = new URL(request.url).pathname.split("/");
  const [handler, channel, workspaceId] = path.slice(-3);
  if (handler !== "ondo-intake" || !["telegram", "email"].includes(channel) || !uuidPattern.test(workspaceId)) {
    return failure(new RequestError(404, "not_found"));
  }
  const secret = channel === "telegram" ? request.headers.get("x-telegram-bot-api-secret-token") : bearer(request);
  if (!secret || !/^[0-9a-f]{64}$/.test(secret)) return failure(new RequestError(401, "invalid_secret"));

  try {
    const data = await readObject(request, 65536);
    const keyHash = await secretHash(secret);
    if (channel === "email" && data.type === "gmail_sync") {
      if (!gmailSyncResults.has(data.result)) throw new RequestError(400, "invalid_sync_result");
      const recorded = await rpc("ondo_record_gmail_sync", {
        p_workspace_id: workspaceId, p_key_hash: keyHash, p_result: data.result
      });
      if (!recorded) throw new RequestError(401, "invalid_secret");
      return json({ status: "reported" });
    }
    const lead = channel === "telegram" ? telegramLead(data) : emailLead(data);
    const status = await rpc("ondo_receive_channel_payload", {
      p_workspace_id: workspaceId, p_channel: channel, p_key_hash: keyHash,
      p_external_id: lead?.id ?? null, p_name: lead?.name ?? null,
      p_contact: lead?.contact ?? null, p_request: lead?.request ?? null
    });
    if (status === "invalid_secret") return failure(new RequestError(401, "invalid_secret"));
    if (status === "paused") return failure(new RequestError(503, "channel_paused"));
    if (status === "retry") return failure(new RequestError(503, "connection_busy"));
    if (!["accepted", "duplicate", "ignored"].includes(status)) return failure(new RequestError(503, "temporarily_unavailable"));
    return json({ status });
  } catch (error) {
    return failure(error);
  }
});
