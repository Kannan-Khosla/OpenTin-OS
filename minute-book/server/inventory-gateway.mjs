import { createHmac } from "node:crypto";
import { request as httpRequest } from "node:http";
import { createReadStream, statSync } from "node:fs";
import { extname, resolve, sep } from "node:path";
import { Transform } from "node:stream";
import { inventoryCapabilitiesVersion, inventoryCapabilityKeys, roleCapabilities } from "./identity-permissions.mjs";

const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".ico": "image/x-icon", ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf" };
const safeMethods = new Set(["GET", "HEAD"]);
const forwardedHeaders = ["content-type", "content-length", "accept", "x-csrf-token", "x-minute-book", "idempotency-key", "x-idempotency-key", "origin"];

export function inventoryIdentity(user, method, path, secret, now = Math.floor(Date.now() / 1000)) {
  const capabilities = roleCapabilities(user.role);
  const inventoryCapabilities = Object.fromEntries(inventoryCapabilityKeys.map(key => [key, capabilities[key]]));
  // The Inventory envelope retains its transport roles; authorization uses only the six claims.
  const claims = { sub: user.id, username: user.username, name: user.displayName, role: user.role === "owner" ? "owner" : "staff", inventoryCapabilitiesVersion, inventoryCapabilities, iat: now, exp: now + 15, aud: "opentin-inventory", method, path };
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return `${payload}.${createHmac("sha256", secret).update(payload).digest("hex")}`;
}

export function createInventoryGateway({ target, secret, directory, auth, publicOrigin }) {
  const upstream = new URL(target);
  if (upstream.protocol !== "http:" || upstream.hostname !== "127.0.0.1" || upstream.username || upstream.password || upstream.pathname !== "/" || upstream.search || upstream.hash)
    throw new Error("Inventory must use a private loopback HTTP address.");
  if (typeof secret !== "string" || Buffer.byteLength(secret) < 32 || !auth) throw new Error("Inventory requires shared authentication and a private service secret.");
  const root = resolve(directory);
  const failure = (response, status, message) => {
    if (response.headersSent) return response.destroy();
    response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "private, no-store" });
    response.end(JSON.stringify({ detail: message }));
  };
  return async function inventory(request, response, url) {
    if (url.pathname !== "/inventory" && !url.pathname.startsWith("/inventory/")) return false;
    const api = url.pathname.startsWith("/inventory/api/");
    const webhook = request.method === "POST" && url.pathname === "/inventory/api/integrations/woocommerce/webhooks/orders";
    const user = webhook ? null : (await auth.session(request)).user;
    if (!user && !webhook) {
      if (api) failure(response, 401, "Sign in to OpenTin OS to continue.");
      else { response.writeHead(302, { Location: "/?returnTo=" + encodeURIComponent(url.pathname + url.search) }); response.end(); }
      return true;
    }
    if (user && (user.disabled || roleCapabilities(user.role).inventoryRead !== true)) {
      failure(response, 403, "Your account does not have Inventory access.");
      return true;
    }
    if (url.pathname === "/inventory") { response.writeHead(308, { Location: "/inventory/" }); response.end(); return true; }
    const expectedOrigin = publicOrigin || `http://${request.headers.host}`;
    if (!webhook && !safeMethods.has(request.method)) {
      if (request.headers.origin !== expectedOrigin || request.headers["x-minute-book"] !== "1") {
        failure(response, 403, "Submit changes from the OpenTin OS workspace.");
        return true;
      }
    }
    if (api) {
      response.setHeader("Cache-Control", "private, no-store");
      const path = url.pathname.slice("/inventory".length);
      if (/%2f|%5c/i.test(path) || path.includes("\\")) { failure(response, 400, "Invalid Inventory path."); return true; }
      if (["/api/auth/login", "/api/auth/register"].includes(path)) { failure(response, 409, "Use the shared OpenTin OS sign-in."); return true; }
      if (path === "/api/auth/logout" && request.method === "POST") {
        await auth.logout(request);
        response.writeHead(204, { "Set-Cookie": auth.clearCookie(), "Cache-Control": "private, no-store" }); response.end(); return true;
      }
      let decodedPath;
      try { decodedPath = decodeURIComponent(path); } catch { failure(response, 400, "Invalid Inventory path."); return true; }
      const headers = Object.fromEntries(forwardedHeaders.filter(name => request.headers[name] !== undefined).map(name => [name, request.headers[name]]));
      headers.host = new URL(expectedOrigin).host;
      headers["x-forwarded-proto"] = new URL(expectedOrigin).protocol.slice(0, -1);
      if (user) headers["x-opentin-identity"] = inventoryIdentity(user, request.method, decodedPath, secret);
      if (webhook) for (const name of ["x-wc-webhook-source", "x-wc-webhook-signature", "x-wc-webhook-topic", "x-wc-webhook-resource", "x-wc-webhook-event", "x-wc-webhook-id", "x-wc-webhook-delivery-id"]) {
        if (request.headers[name] !== undefined) headers[name] = request.headers[name];
      }
      const bodyLimit = webhook ? 1024 * 1024 : 16 * 1024 * 1024;
      if (Number(request.headers["content-length"] || 0) > bodyLimit) { failure(response, 413, "Inventory request is too large."); return true; }
      const proxy = httpRequest(new URL(path + url.search, upstream), { method: request.method, headers }, incoming => {
        if (incoming.headers.location) {
          let location;
          try { location = new URL(incoming.headers.location, expectedOrigin); }
          catch { incoming.resume(); failure(response, 502, "Inventory returned an invalid redirect."); return; }
          if (location.origin !== expectedOrigin) { incoming.resume(); failure(response, 502, "Inventory returned an invalid redirect."); return; }
          const prefix = location.pathname === "/inventory" || location.pathname.startsWith("/inventory/") ? "" : "/inventory";
          response.setHeader("Location", prefix + location.pathname + location.search + location.hash);
        }
        for (const name of ["content-type", "content-disposition", "content-length", "content-encoding", "cache-control", "x-csrf-token", "x-request-id"]) {
          if (incoming.headers[name] !== undefined) response.setHeader(name, incoming.headers[name]);
        }
        response.writeHead(incoming.statusCode || 502);
        incoming.on("error", () => response.destroy());
        incoming.pipe(response);
      });
      proxy.setTimeout(55000, () => proxy.destroy(new Error("Inventory request timed out")));
      proxy.on("error", () => failure(response, 503, "Inventory is temporarily unavailable. Please retry."));
      request.on("aborted", () => proxy.destroy());
      response.on("close", () => { if (!response.writableEnded) proxy.destroy(); });
      let bytes = 0;
      const limiter = new Transform({ transform(chunk, encoding, callback) {
        bytes += chunk.length;
        if (bytes > bodyLimit) { failure(response, 413, "Inventory request is too large."); callback(new Error("Request too large")); }
        else callback(null, chunk);
      } });
      limiter.on("error", () => proxy.destroy());
      request.pipe(limiter).pipe(proxy);
      return true;
    }
    if (!safeMethods.has(request.method)) { failure(response, 405, "Method not allowed."); return true; }
    let relative;
    try { relative = decodeURIComponent(url.pathname.slice("/inventory/".length)) || "index.html"; } catch { failure(response, 400, "Invalid file path."); return true; }
    const file = resolve(root, relative);
    if (!file.startsWith(root + sep) || !types[extname(file)]) { failure(response, 404, "File not found."); return true; }
    let stat;
    try { stat = statSync(file); } catch { failure(response, 404, "File not found."); return true; }
    if (!stat.isFile()) { failure(response, 404, "File not found."); return true; }
    response.setHeader("Content-Type", types[extname(file)]);
    response.setHeader("Content-Length", stat.size);
    response.setHeader("Permissions-Policy", "camera=(self), microphone=(), geolocation=()");
    response.setHeader("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; connect-src 'self'; font-src 'self'; frame-src 'self' blob:; worker-src 'self' blob:; frame-ancestors 'none'; object-src 'none'; base-uri 'self'; form-action 'self'");
    response.writeHead(200);
    if (request.method === "HEAD") response.end();
    else createReadStream(file).on("error", () => response.destroy()).pipe(response);
    return true;
  };
}
