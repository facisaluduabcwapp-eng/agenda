import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const VERIFY_TOKEN = Deno.env.get("WHATSAPP_VERIFY_TOKEN");
const META_APP_SECRET = Deno.env.get("META_APP_SECRET");

function textResponse(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
}

function constantTimeEqual(left: string, right: string): boolean {
  if (left.length !== right.length) return false;

  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return difference === 0;
}

async function hasValidMetaSignature(
  body: string,
  signatureHeader: string | null,
  appSecret: string,
): Promise<boolean> {
  const signature = signatureHeader?.match(/^sha256=([a-f0-9]{64})$/i)?.[1];
  if (!signature) return false;

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(appSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const digest = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(body),
  );
  const expected = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0")
  ).join("");

  return constantTimeEqual(expected, signature.toLowerCase());
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function summarizeWebhook(payload: unknown): {
  updateCount: number;
  messageCount: number;
  statusCount: number;
  fields: string[];
} | null {
  if (!isRecord(payload) || payload.object !== "whatsapp_business_account") {
    return null;
  }

  const fields = new Set<string>();
  let updateCount = 0;
  let messageCount = 0;
  let statusCount = 0;

  if (!Array.isArray(payload.entry) || payload.entry.length === 0) {
    return null;
  }

  for (const entry of payload.entry) {
    if (!isRecord(entry) || !Array.isArray(entry.changes)) return null;

    for (const change of entry.changes) {
      if (
        !isRecord(change) ||
        typeof change.field !== "string" ||
        !isRecord(change.value)
      ) {
        return null;
      }

      updateCount += 1;
      fields.add(change.field);

      if (Array.isArray(change.value.messages)) {
        messageCount += change.value.messages.length;
      }
      if (Array.isArray(change.value.statuses)) {
        statusCount += change.value.statuses.length;
      }
    }
  }

  return {
    updateCount,
    messageCount,
    statusCount,
    fields: [...fields],
  };
}

Deno.serve(async (request) => {
  if (request.method === "GET") {
    if (!VERIFY_TOKEN) {
      console.error("Missing WHATSAPP_VERIFY_TOKEN secret");
      return textResponse("Webhook verification is not configured", 500);
    }

    const url = new URL(request.url);
    const mode = url.searchParams.get("hub.mode");
    const token = url.searchParams.get("hub.verify_token");
    const challenge = url.searchParams.get("hub.challenge");

    if (mode !== "subscribe" || token !== VERIFY_TOKEN || challenge === null) {
      return textResponse("Forbidden", 403);
    }

    return textResponse(challenge);
  }

  if (request.method === "POST") {
    if (!META_APP_SECRET) {
      console.error("Missing META_APP_SECRET secret");
      return textResponse("Webhook signature validation is not configured", 500);
    }

    const body = await request.text();
    const signatureIsValid = await hasValidMetaSignature(
      body,
      request.headers.get("x-hub-signature-256"),
      META_APP_SECRET,
    );

    if (!signatureIsValid) {
      return textResponse("Invalid signature", 401);
    }

    let payload: unknown;
    try {
      payload = JSON.parse(body);
    } catch {
      return textResponse("Invalid JSON payload", 400);
    }

    const summary = summarizeWebhook(payload);
    if (!summary) {
      return textResponse("Invalid WhatsApp webhook payload", 400);
    }

    console.info("WhatsApp webhook received", summary);
    return textResponse("EVENT_RECEIVED");
  }

  return textResponse("Method not allowed", 405);
});
