import { createRequestLogger, log, createLogEntry } from "./src/logger";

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

async function handleInteraction(
  body: string,
  env: Env,
  requestId: string
): Promise<Response> {
  const interaction = JSON.parse(body) as {
    type: number;
    data?: { name?: string };
  };

  if (interaction.type === 1) {
    return Response.json({ type: 1 });
  }

  if (interaction.type === 2 && interaction.data?.name === "ratio") {
    let content: string;
    try {
      const ratio = await fetchRatio();
      const fee = getFee(ratio);
      content = `Vault buffer ratio: \`${ratio.toFixed(4)}\`\nCurrent withdrawal fee: \`${fee.toFixed(2)}%\``;
      const entry = createLogEntry("info", "Ratio command executed", requestId, {
        ratio: parseFloat(ratio.toFixed(6)),
        fee,
      });
      console.log(JSON.stringify(entry));
    } catch (e) {
      content = `Error fetching ratio: ${e}`;
      const entry = createLogEntry("error", "Ratio command failed", requestId, {
        error: String(e),
      });
      console.error(JSON.stringify(entry));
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
    log("error", "Failed to fetch ratio", { error: String(e) });
    return;
  }

  const lastRatioStr = await env.AVNT_DS_STORE.get("lastRatio");
  if (!lastRatioStr) {
    await env.AVNT_DS_STORE.put("lastRatio", String(ratio));
    log("info", "Initial ratio stored", { ratio });
    return;
  }

  const lastRatio = parseFloat(lastRatioStr);

  // If ratio hasn't changed, skip everything
  if (ratio === lastRatio) {
    log("info", "Ratio unchanged, skipping", { ratio });
    return;
  }

  const delta = Math.abs(ratio - lastRatio) / lastRatio;
  log("info", "Ratio changed", {
    currentRatio: ratio,
    previousRatio: lastRatio,
    deltaPercent: parseFloat((delta * 100).toFixed(4)),
  });

  if (delta >= threshold) {
    const direction = ratio > lastRatio ? "increased" : "fell";
    const lastFee = getFee(lastRatio);
    const currentFee = getFee(ratio);
    const feeDelta = Math.abs(currentFee - lastFee) / lastFee;

    if (feeDelta * 100 > maxFeeChangePercent) {
      log("info", "Alert skipped - fee change threshold exceeded", {
        feeDeltaPercent: parseFloat((feeDelta * 100).toFixed(2)),
        maxFeeChangePercent,
      });
    } else {
      const content =
        `**Ratio Alert**\nVault buffer ratio ${direction} by ${(delta * 100).toFixed(2)}%\n` +
        `Previous: \`${lastRatio.toFixed(4)}\` → Current: \`${ratio.toFixed(4)}\`\n` +
        `Current withdrawal fee: \`${currentFee.toFixed(2)}%\``;
      try {
        await sendDiscordMessage(env.DISCORD_TOKEN, env.ALERT_CHANNEL_ID, content);
        log("info", "Discord alert sent successfully", {
          direction,
          currentFee,
          previousFee: lastFee,
        });
      } catch (e) {
        log("error", "Failed to send Discord alert", { error: String(e) });
      }
    }
  }

  await env.AVNT_DS_STORE.put("lastRatio", String(ratio));
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const logger = createRequestLogger();
    const startTime = Date.now();
    const url = new URL(request.url);

    logger.info("Incoming request", {
      method: request.method,
      pathname: url.pathname,
    });

    try {
      let response: Response;
      let status: number;

      if (request.method === "POST" && url.pathname === "/") {
        const { valid, body } = await verifyDiscordSignature(
          request,
          env.DISCORD_PUBLIC_KEY
        );
        if (!valid) {
          status = 401;
          response = new Response("Invalid signature", { status });
        } else {
          response = await handleInteraction(body, env, logger.requestId);
          status = response.status;
        }
      } else if (request.method === "GET" && url.pathname === "/setup") {
        try {
          await registerCommand(
            env.DISCORD_TOKEN,
            env.DISCORD_APPLICATION_ID,
            env.DISCORD_GUILD_ID
          );
          status = 200;
          response = new Response("Command registered", { status });
          logger.info("Discord command registered successfully");
        } catch (e) {
          status = 500;
          response = new Response(`Failed: ${e}`, { status });
          logger.error("Failed to register command", { error: String(e) });
        }
      } else {
        status = 404;
        response = new Response("Not Found", { status });
      }

      const elapsedMs = Date.now() - startTime;
      logger.info("Request completed", {
        status,
        elapsedMs,
      });

      return response;
    } catch (e) {
      const elapsedMs = Date.now() - startTime;
      logger.error("Unhandled error", {
        error: String(e),
        stack: e instanceof Error ? e.stack : undefined,
        elapsedMs,
      });
      return new Response("Internal Server Error", { status: 500 });
    }
  },

  async scheduled(
    _event: ScheduledEvent,
    env: Env,
    ctx: ExecutionContext
  ): Promise<void> {
    log("info", "Scheduled job started", { type: _event.type, scheduledTime: _event.scheduledTime });
    ctx.waitUntil(
      runMonitor(env).then(() => {
        log("info", "Scheduled job completed");
      }).catch((e) => {
        log("error", "Scheduled job failed", { error: String(e) });
      })
    );
  },
};