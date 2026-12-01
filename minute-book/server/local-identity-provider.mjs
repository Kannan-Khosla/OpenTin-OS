import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { generateKeyPair, exportJWK, SignJWT } from "jose";

// Synthetic, loopback-only development fixture. It must never authenticate a real staff account.
export async function startLocalIdentityProvider({ enabled = false, env = process.env, port = 0, clients, subject = "synthetic-owner", onBackchannel } = {}) {
  if (!enabled || env.NODE_ENV === "production" || env.DYNO) throw new Error("The synthetic identity provider is restricted to explicitly enabled local development.");
  if (!Array.isArray(clients) || !clients.length || clients.some((client) => !client.redirect_uris?.length || client.redirect_uris.some((value) => {
    const url = new URL(value); return url.protocol !== "http:" || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  }))) throw new Error("The synthetic identity provider accepts only explicit loopback client callbacks.");
  const logoutEndpoints = new Set(clients.map(client => client.backchannel_logout_uri).filter(Boolean));
  for (const value of logoutEndpoints) {
    const url = new URL(value);
    if (url.protocol !== "http:" || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) || url.username || url.password || url.hash)
      throw new Error("The synthetic identity provider accepts only explicit loopback logout endpoints.");
  }
  const { default: Provider } = await import("oidc-provider");
  const keys = await generateKeyPair("RS256", { extractable: true });
  const jwk = { ...await exportJWK(keys.privateKey), kid: "synthetic-development", alg: "RS256", use: "sig" };
  let provider;
  const server = createServer(async (request, response) => {
    try {
      if (request.url?.startsWith("/interaction/")) {
        const details = await provider.interactionDetails(request, response);
        if (details.prompt.name === "login") {
          await provider.interactionFinished(request, response, { login: { accountId: subject } }, { mergeWithLastSubmission: false });
        } else if (details.prompt.name === "consent") {
          const grant = details.grantId ? await provider.Grant.find(details.grantId) : new provider.Grant({ accountId: details.session.accountId, clientId: details.params.client_id });
          grant.addOIDCScope("openid");
          await provider.interactionFinished(request, response, { consent: { grantId: await grant.save() } }, { mergeWithLastSubmission: true });
        } else { response.writeHead(400); response.end("Unsupported synthetic interaction"); }
        return;
      }
      provider.callback()(request, response);
    } catch { response.writeHead(400); response.end("Synthetic identity request failed"); }
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", resolve); });
  const issuer = `http://127.0.0.1:${server.address().port}`;
  try {
    provider = new Provider(issuer, {
      clients,
      jwks: { keys: [jwk] },
      cookies: { keys: [randomBytes(32).toString("hex")] },
      features: { devInteractions: { enabled: false }, backchannelLogout: { enabled: true } },
      fetch: (url, options) => {
        if (!logoutEndpoints.has(String(url))) throw new Error("Synthetic provider outbound request is not an approved loopback logout endpoint.");
        // The maintained provider blocks loopback by default; this local-only fixture permits exactly its registered logout URLs.
        const localOptions = { ...options, redirect: "manual" };
        delete localOptions.dispatcher;
        return globalThis.fetch(url, localOptions);
      },
      interactions: { url: (_context, interaction) => `/interaction/${interaction.uid}` },
      pkce: { required: () => true },
      findAccount: async (_context, id) => id === subject ? { accountId: id, claims: async () => ({ sub: id }) } : undefined,
    });
    provider.on("backchannel.success", (_context, client) => onBackchannel?.({ clientId: client.clientId, success: true }));
    provider.on("backchannel.error", (_context, error, client) => onBackchannel?.({ clientId: client.clientId, success: false, status: error.response?.status ?? null, message: error.message }));
  } catch (error) { await new Promise((resolve) => server.close(resolve)); throw error; }
  return {
    issuer,
    subject,
    async signLogout({ audience, sub = subject, sid, jti = randomBytes(16).toString("hex"), ...extra } = {}) {
      return new SignJWT({ events: { "http://schemas.openid.net/event/backchannel-logout": {} }, ...(sub ? { sub } : {}), ...(sid ? { sid } : {}), ...extra }).setProtectedHeader({ alg: "RS256", kid: jwk.kid }).setIssuer(issuer).setAudience(audience).setIssuedAt().setJti(jti).sign(keys.privateKey);
    },
    async close() { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); },
  };
}
