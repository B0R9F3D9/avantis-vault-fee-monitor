const API_URL =
  "https://api.avantisfi.com/v1/cached/history/analytics/collateral-ratio/0";

interface HistoryEntry {
  date: string;
  vaultBufferRatio: number;
}

interface RatioResponse {
  history: HistoryEntry[];
  success: boolean;
}

export interface Env {
  DISCORD_TOKEN: string;
  DISCORD_APPLICATION_ID: string;
  DISCORD_PUBLIC_KEY: string;
  DISCORD_GUILD_ID?: string;
  ALERT_CHANNEL_ID: string;
  THRESHOLD?: string;
  MAX_FEE_CHANGE_PERCENT?: string;
  AVNT_DS_STORE: KVNamespace;
}

function getFee(ratio: number): number {
  if (ratio < 0.9) return 2.5;
  if (ratio < 0.95) return 1.5;
  if (ratio < 1.0) return 0.5;
  if (ratio < 1.05) return 0.25;
  if (ratio < 1.1) return 0.1;
  return 0.0;
}

async function fetchRatio(): Promise<number> {
  const resp = await fetch(API_URL, {
    headers: { "Content-Type": "application/json" },
  });
  if (!resp.ok) throw new Error(`unexpected status: ${resp.status}`);
  const data = (await resp.json()) as RatioResponse;
  if (!data.success || data.history.length === 0)
    throw new Error("empty or unsuccessful response");
  return data.history[data.history.length - 1]!.vaultBufferRatio;
}

function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < hex.length; i += 2) {
    bytes[i / 2] = parseInt(hex.slice(i, i + 2), 16);
  }
  return bytes;
}

async function verifyDiscordSignature(
  request: Request,
  publicKey: string
): Promise<{ valid: boolean; body: string }> {
  const signature = request.headers.get("X-Signature-Ed25519");
  const timestamp = request.headers.get("X-Signature-Timestamp");
  if (!signature || !timestamp) return { valid: false, body: "" };
  const body = await request.text();
  const key = await crypto.subtle.importKey(
    "raw",
    hexToBytes(publicKey),
    { name: "Ed25519" },
    false,
    ["verify"]
  );
  const valid = await crypto.subtle.verify(
    "Ed25519",
    key,
    hexToBytes(signature),
    new TextEncoder().encode(timestamp + body)
  );
  return { valid, body };
}

async function sendDiscordMessage(
  token: string,
  channelId: string,
  content: string
): Promise<void> {
  const resp = await fetch(
    `https://discord.com/api/v10/channels/${channelId}/messages`,
    {
      method: "POST",
      headers: {
        Authorization: `Bot ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ content }),
    }
  );
  if (!resp.ok) {
    throw new Error(`Discord API error: ${resp.status} ${await resp.text()}`);
  }
}

async function registerCommand(
  token: string,
  applicationId: string,
  guildId?: string
): Promise<void> {
  const url = guildId
    ? `https://discord.com/api/v10/applications/${applicationId}/guilds/${guildId}/commands`
    : `https://discord.com/api/v10/applications/${applicationId}/commands`;
  const resp = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bot ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      name: "ratio",
      description: "Get current vault buffer ratio",
      type: 1,
    }),
  });
  if (!resp.ok) {
    throw new Error(
      `register command error: ${resp.status} ${await resp.text()}`
    );
  }
}

async function handleInteraction(body: string, env: Env): Promise<Response> {
  const interaction = JSON.parse(body) as {
    type: number;
    data?: { name?: string };
  };

  // Discord PING
  if (interaction.type === 1) {
    return Response.json({ type: 1 });
  }

  // Application command /ratio
  if (interaction.type === 2 && interaction.data?.name === "ratio") {
    let content: string;
    try {
      const ratio = await fetchRatio();
      const fee = getFee(ratio);
      content = `Vault buffer ratio: \`${ratio.toFixed(4)}\`\nCurrent withdrawal fee: \`${fee.toFixed(2)}%\``;
    } catch (e) {
      content = `Error fetching ratio: ${e}`;
    }
    return Response.json({ type: 4, data: { content } });
  }

  return new Response("Unknown interaction", { status: 400 });
}

async function runMonitor(env: Env): Promise<void> {
  const threshold = parseFloat(env.THRESHOLD ?? "0.01");
  const maxFeeChangePercent = parseFloat(env.MAX_FEE_CHANGE_PERCENT ?? "50");

  let ratio: number;
  try {
    ratio = await fetchRatio();
  } catch (e) {
    console.error("[monitor] fetch error:", e);
    return;
  }

  const lastRatioStr = await env.AVNT_DS_STORE.get("lastRatio");
  if (!lastRatioStr) {
    await env.AVNT_DS_STORE.put("lastRatio", String(ratio));
    console.log("[monitor] initial ratio:", ratio);
    return;
  }

  const lastRatio = parseFloat(lastRatioStr);
  const delta = Math.abs(ratio - lastRatio) / lastRatio;
  console.log(
    `[monitor] ratio=${ratio.toFixed(6)} prev=${lastRatio.toFixed(6)} delta=${(delta * 100).toFixed(4)}%`
  );

  if (delta >= threshold) {
    const direction = ratio > lastRatio ? "increased" : "fell";
    const lastFee = getFee(lastRatio);
    const currentFee = getFee(ratio);
    const feeDelta = Math.abs(currentFee - lastFee) / lastFee;

    if (feeDelta * 100 > maxFeeChangePercent) {
      console.log(
        `[monitor] miss trigger: fee change ${(feeDelta * 100).toFixed(2)}% exceeds max (${maxFeeChangePercent}%), skipping alert`
      );
    } else {
      const content =
        `**Ratio Alert**\nVault buffer ratio ${direction} by ${(delta * 100).toFixed(2)}%\n` +
        `Previous: \`${lastRatio.toFixed(4)}\` → Current: \`${ratio.toFixed(4)}\`\n` +
        `Current withdrawal fee: \`${currentFee.toFixed(2)}%\``;
      try {
        await sendDiscordMessage(env.DISCORD_TOKEN, env.ALERT_CHANNEL_ID, content);
      } catch (e) {
        console.error("[monitor] send alert error:", e);
      }
    }
  }

  await env.AVNT_DS_STORE.put("lastRatio", String(ratio));
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    // POST / — Discord interactions
    if (request.method === "POST" && url.pathname === "/") {
      const { valid, body } = await verifyDiscordSignature(
        request,
        env.DISCORD_PUBLIC_KEY
      );
      if (!valid) return new Response("Invalid signature", { status: 401 });
      return handleInteraction(body, env);
    }

    // GET /setup — register /ratio slash command (call once after deploy)
    if (request.method === "GET" && url.pathname === "/setup") {
      try {
        await registerCommand(
          env.DISCORD_TOKEN,
          env.DISCORD_APPLICATION_ID,
          env.DISCORD_GUILD_ID
        );
        return new Response("Command registered", { status: 200 });
      } catch (e) {
        return new Response(`Failed: ${e}`, { status: 500 });
      }
    }

    return new Response("Not Found", { status: 404 });
  },

  async scheduled(
    _event: ScheduledEvent,
    env: Env,
    ctx: ExecutionContext
  ): Promise<void> {
    ctx.waitUntil(runMonitor(env));
  },
};