import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  type AuthMetadataOptions,
  getOAuthProtectedResourceMetadataUrl,
  oauthMetadataResponse,
} from "@modelcontextprotocol/server";
import { type Context, Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "./app";
import type { OAuthConfig } from "./config";
import { all, type Db, get, run } from "./db";
import type { Deps } from "./deps";
import { escapeHtml, PAGE_HEADERS, page } from "./html";
import { CALLBACK_PATH, handleCallback, sessionEmail, startLogin } from "./login";
import type { Scope } from "./tokens";

/*
 * OAuth 2.1 の認可サーバー (Claude のコネクタなどが /mcp につなぐため。docs/design.md の「認証」)。
 * sendo (sendo-feed/sendo) の src/oauth と同じ決まりを、少人数で使う大きさに縮めたもの。
 *
 * - メタデータ: RFC 9728 (/.well-known/oauth-protected-resource/mcp) と RFC 8414
 * - クライアント: 動的登録 (RFC 7591) の公開クライアントだけ。一度も許可されない登録は 1 日で消え、100 まで
 * - 認可: PKCE は S256 だけ。戻る先は登録したものと完全一致 (手元の http はポートを問わない)。
 *   Google でログインしたあと、許可の画面で送る (write) まで許すかを選ぶ
 * - トークン: アクセス 1 時間、リフレッシュ 30 日で使うたびに作り直す。DB には SHA-256 だけ。
 *   作り直した古いリフレッシュトークンや、使った認可コードがもう一度来たら、漏れたとみなして許可ごと消す
 *
 * GOOGLE_CLIENT_ID などを設定していなければ、どの入口も 404。
 */

const ACCESS_PREFIX = "lmcpa_";
const REFRESH_PREFIX = "lmcpr_";
const CODE_TTL_MS = 10 * 60 * 1000;
const ACCESS_TTL_MS = 60 * 60 * 1000;
const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const PENDING_CLIENT_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_PENDING_CLIENTS = 100;
const MAX_BODY_BYTES = 16 * 1024;
const MAX_URI_LENGTH = 2048;
const MAX_REDIRECT_URIS = 20;
const MAX_CLIENT_NAME_LENGTH = 200;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

const CORS = { "access-control-allow-origin": "*" };
const NO_STORE = { ...CORS, "cache-control": "no-store", pragma: "no-cache" };

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function random(): string {
  return randomBytes(32).toString("base64url");
}

function issuer(deps: Deps): string {
  return deps.config.publicUrl.origin;
}

/** トークンの宛先 (RFC 8707 の resource) */
export function mcpResource(deps: Deps): string {
  return `${issuer(deps)}/mcp`;
}

export function resourceMetadataUrl(deps: Deps): string | undefined {
  return deps.config.oauth && getOAuthProtectedResourceMetadataUrl(new URL(mcpResource(deps)));
}

function scopesOf(value: string): Scope[] {
  return value.includes("write") ? ["read", "write"] : ["read"];
}

function formatScopes(scopes: readonly Scope[]): string {
  return scopes.join(" ");
}

function metadataOptions(deps: Deps): AuthMetadataOptions {
  const base = issuer(deps);
  return {
    oauthMetadata: {
      issuer: base,
      authorization_endpoint: `${base}/oauth/authorize`,
      token_endpoint: `${base}/oauth/token`,
      registration_endpoint: `${base}/oauth/register`,
      scopes_supported: ["read", "write"],
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      token_endpoint_auth_methods_supported: ["none"],
      code_challenge_methods_supported: ["S256"],
      authorization_response_iss_parameter_supported: true,
    },
    resourceServerUrl: new URL(mcpResource(deps)),
    scopesSupported: ["read", "write"],
    resourceName: `LINE (${deps.config.accountName})`,
    dangerouslyAllowInsecureIssuerUrl: base.startsWith("http:"),
  };
}

// --- クライアントと戻る先 ---

function isAllowedRedirectUri(value: string): boolean {
  if (value.length > MAX_URI_LENGTH || value.includes("#")) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.username !== "" || url.password !== "") return false;
  return (
    url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname))
  );
}

const LOOPBACK_AUTHORITY = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?(?=[/?]|$)/;

/** 手元のクライアントは空いているポートをその場で選ぶので、ポートを外して比べる (RFC 8252 の 7.3) */
function withoutLoopbackPort(uri: string): string | undefined {
  const match = LOOPBACK_AUTHORITY.exec(uri);
  return match ? `http://${match[1]}${uri.slice(match[0].length)}` : undefined;
}

function matchesRedirectUri(registered: readonly string[], requested: string): boolean {
  if (registered.includes(requested)) return true;
  const loopback = withoutLoopbackPort(requested);
  return loopback !== undefined && registered.some((uri) => withoutLoopbackPort(uri) === loopback);
}

type Client = { id: string; name: string | null; redirectUris: string[] };

async function findClient(db: Db, id: string): Promise<Client | undefined> {
  const row = await get<{ id: string; name: string | null; redirect_uris: string }>(
    db,
    "SELECT id, name, redirect_uris FROM oauth_clients WHERE id = ?",
    id,
  );
  return row && { id: row.id, name: row.name, redirectUris: JSON.parse(row.redirect_uris) };
}

// --- 認可のリクエスト ---

type AuthorizationRequest = {
  client: Client;
  redirectUri: string;
  state: string | undefined;
  scopes: Scope[];
  codeChallenge: string;
};

type ParsedAuthorization =
  | { ok: true; request: AuthorizationRequest }
  /** redirectTo がなければ、クライアントへ戻さずに画面に出す (戻る先を確かめる前の誤り) */
  | { ok: false; code: string; message: string; redirectTo?: string };

function responseUrl(deps: Deps, redirectUri: string, params: Record<string, string | undefined>) {
  const query = new URLSearchParams();
  for (const [name, value] of Object.entries(params)) {
    if (value !== undefined) query.append(name, value);
  }
  query.append("iss", issuer(deps));
  const separator = !redirectUri.includes("?")
    ? "?"
    : redirectUri.endsWith("?") || redirectUri.endsWith("&")
      ? ""
      : "&";
  return `${redirectUri}${separator}${query.toString()}`;
}

/** resource が、この MCP サーバーを指すか (大文字・小文字、既定のポート、末尾の / の違いは許す) */
function isMcpResource(deps: Deps, value: string): boolean {
  if (value.includes("#") || value.includes("?")) return false;
  try {
    const url = new URL(value);
    return `${url.origin}${url.pathname.replace(/\/$/, "")}` === mcpResource(deps);
  } catch {
    return false;
  }
}

async function parseAuthorization(deps: Deps, query: string): Promise<ParsedAuthorization> {
  const params = new URLSearchParams(query);
  const reject = (code: string, message: string): ParsedAuthorization => ({
    ok: false,
    code,
    message,
  });
  const clientIds = params.getAll("client_id");
  const client =
    clientIds.length === 1 ? await findClient(deps.db, clientIds[0] as string) : undefined;
  if (client === undefined) return reject("invalid_client", "client_id が登録されていない");
  const redirectUris = params.getAll("redirect_uri");
  const redirectUri = redirectUris[0];
  if (
    redirectUris.length !== 1 ||
    redirectUri === undefined ||
    !matchesRedirectUri(client.redirectUris, redirectUri) ||
    !isAllowedRedirectUri(redirectUri)
  ) {
    return reject("invalid_redirect_uri", "redirect_uri がこのクライアントに登録されていない");
  }

  const state = params.get("state") ?? undefined;
  const fail = (code: string, message: string): ParsedAuthorization => ({
    ok: false,
    code,
    message,
    redirectTo: responseUrl(deps, redirectUri, { error: code, error_description: message, state }),
  });
  for (const name of new Set(params.keys())) {
    if (params.getAll(name).length > 1) return fail("invalid_request", `${name} is repeated`);
  }
  if (params.get("response_type") !== "code") {
    return fail("unsupported_response_type", "response_type must be code");
  }
  if (params.get("code_challenge_method") !== "S256") {
    return fail("invalid_request", "code_challenge_method must be S256");
  }
  const codeChallenge = params.get("code_challenge") ?? "";
  if (!/^[A-Za-z0-9_-]{43}$/.test(codeChallenge)) {
    return fail("invalid_request", "code_challenge must be an S256 challenge");
  }
  const resource = params.get("resource");
  if (resource !== null && !isMcpResource(deps, resource)) {
    return fail("invalid_target", "resource must be this MCP server");
  }
  return {
    ok: true,
    request: {
      client,
      redirectUri,
      state,
      scopes: scopesOf(params.get("scope") ?? ""),
      codeChallenge,
    },
  };
}

function consentPage(
  account: string,
  request: AuthorizationRequest,
  email: string,
  query: string,
): string {
  const name = request.client.name ?? "(名前なし)";
  const host = new URL(request.redirectUri).host;
  const loopback = withoutLoopbackPort(request.redirectUri) !== undefined;
  const writeChecked = request.scopes.includes("write") ? " checked" : "";
  return page(
    `LINE (${account}) へのアクセスの許可`,
    `<p><strong>${escapeHtml(name)}</strong> が、LINE 公式アカウント「${escapeHtml(account)}」のメッセージを読もうとしています。</p>
<div class="box">
<div>名前はクライアントが名乗ったもので、確かめていません。戻る先: <strong>${escapeHtml(host)}</strong></div>
${loopback ? '<div class="warn">戻る先はこの PC の中です。自分で始めたものでなければ拒否してください。</div>' : ""}
<div>ログイン: ${escapeHtml(email)}</div>
</div>
<form method="post" action="/oauth/authorize">
<input type="hidden" name="query" value="${escapeHtml(query)}">
<p>許すこと: 会話とメッセージを読む、未読の印を進める</p>
<p><label><input type="checkbox" name="write" value="1"${writeChecked}> ${escapeHtml(account)}として送るのも許す (相手に届き、月の送信の枠を使う)</label></p>
<button type="submit" name="decision" value="approve">許可</button>
<button type="submit" name="decision" value="deny">拒否</button>
</form>`,
  );
}

function errorPage(c: Context, status: 400 | 401 | 403, message: string) {
  return c.html(page("続けられない", `<p>${escapeHtml(message)}</p>`), status);
}

// --- トークン ---

class TokenError extends Error {
  constructor(
    readonly code:
      | "invalid_request"
      | "invalid_grant"
      | "unsupported_grant_type"
      | "invalid_scope"
      | "invalid_target",
    message: string,
  ) {
    super(message);
  }
}

async function issueTokens(
  deps: Deps,
  grantId: string,
  accessScopes: Scope[],
  refreshScopes: Scope[],
) {
  const now = deps.now();
  const accessToken = ACCESS_PREFIX + random();
  const refreshToken = REFRESH_PREFIX + random();
  const insert = (token: string, kind: string, scopes: Scope[], ttl: number) =>
    run(
      deps.db,
      "INSERT INTO oauth_tokens (hash, grant_id, kind, scopes, expires_at) VALUES (?, ?, ?, ?, ?)",
      sha256(token),
      grantId,
      kind,
      formatScopes(scopes),
      now + ttl,
    );
  await insert(accessToken, "access", accessScopes, ACCESS_TTL_MS);
  await insert(refreshToken, "refresh", refreshScopes, REFRESH_TTL_MS);
  return {
    access_token: accessToken,
    token_type: "Bearer",
    expires_in: ACCESS_TTL_MS / 1000,
    refresh_token: refreshToken,
    scope: formatScopes(accessScopes),
  };
}

async function deleteGrant(db: Db, id: string) {
  await run(db, "DELETE FROM oauth_grants WHERE id = ?", id);
}

type GrantRow = { id: string; client_id: string; email: string; scopes: string; resource: string };

function checkGrant(
  deps: Deps,
  oauth: OAuthConfig,
  grant: GrantRow,
  clientId: string,
  params: URLSearchParams,
) {
  if (grant.client_id !== clientId)
    throw new TokenError("invalid_grant", "issued to another client");
  if (grant.resource !== mcpResource(deps))
    throw new TokenError("invalid_grant", "issued for another resource");
  if (!oauth.allowedEmails.includes(grant.email))
    throw new TokenError("invalid_grant", "the user is no longer allowed");
  const resource = params.get("resource");
  if (resource !== null && !isMcpResource(deps, resource)) {
    throw new TokenError("invalid_target", "resource does not match the authorization");
  }
}

function required(params: URLSearchParams, name: string): string {
  const value = params.get(name);
  if (!value) throw new TokenError("invalid_request", `${name} is required`);
  return value;
}

async function exchangeCode(
  deps: Deps,
  oauth: OAuthConfig,
  params: URLSearchParams,
  clientId: string,
) {
  const code = required(params, "code");
  const redirectUri = required(params, "redirect_uri");
  const verifier = required(params, "code_verifier");
  const row = await get<
    GrantRow & {
      redirect_uri: string;
      code_challenge: string;
      expires_at: number;
      used_at: number | null;
    }
  >(
    deps.db,
    `SELECT g.id, g.client_id, g.email, g.scopes, g.resource,
            c.redirect_uri, c.code_challenge, c.expires_at, c.used_at
     FROM oauth_codes c JOIN oauth_grants g ON g.id = c.grant_id WHERE c.hash = ?`,
    sha256(code),
  );
  if (row === undefined) throw new TokenError("invalid_grant", "invalid authorization code");
  // 使った印を、まだ付いていないときだけ付ける。同時に 2 つ来ても、片方だけが通る
  const marked = await run(
    deps.db,
    "UPDATE oauth_codes SET used_at = ? WHERE hash = ? AND used_at IS NULL",
    deps.now(),
    sha256(code),
  );
  if (marked.changes === 0) {
    await deleteGrant(deps.db, row.id);
    throw new TokenError("invalid_grant", "authorization code was already used");
  }
  if (row.expires_at <= deps.now())
    throw new TokenError("invalid_grant", "authorization code has expired");
  checkGrant(deps, oauth, row, clientId, params);
  if (row.redirect_uri !== redirectUri)
    throw new TokenError("invalid_grant", "redirect_uri does not match");
  if (
    !/^[A-Za-z0-9\-._~]{43,128}$/.test(verifier) ||
    createHash("sha256").update(verifier).digest("base64url") !== row.code_challenge
  ) {
    throw new TokenError("invalid_grant", "code_verifier does not match the code_challenge");
  }
  await run(
    deps.db,
    "UPDATE oauth_clients SET approved_at = coalesce(approved_at, ?) WHERE id = ?",
    deps.now(),
    row.client_id,
  );
  const scopes = scopesOf(row.scopes);
  return await issueTokens(deps, row.id, scopes, scopes);
}

async function refresh(deps: Deps, oauth: OAuthConfig, params: URLSearchParams, clientId: string) {
  const token = required(params, "refresh_token");
  const row = await get<
    GrantRow & { token_scopes: string; expires_at: number; rotated_at: number | null }
  >(
    deps.db,
    `SELECT g.id, g.client_id, g.email, g.scopes, g.resource,
            t.scopes AS token_scopes, t.expires_at, t.rotated_at
     FROM oauth_tokens t JOIN oauth_grants g ON g.id = t.grant_id
     WHERE t.hash = ? AND t.kind = 'refresh'`,
    sha256(token),
  );
  if (row === undefined) throw new TokenError("invalid_grant", "invalid refresh token");
  if (row.expires_at <= deps.now())
    throw new TokenError("invalid_grant", "refresh token has expired");
  checkGrant(deps, oauth, row, clientId, params);

  const granted = scopesOf(row.token_scopes);
  const requested = (params.get("scope") ?? "")
    .split(" ")
    .filter((s): s is Scope => s === "read" || s === "write");
  if (requested.some((s) => !granted.includes(s))) {
    throw new TokenError("invalid_scope", "scope exceeds the authorization");
  }
  const accessScopes = requested.length > 0 ? scopesOf(requested.join(" ")) : granted;
  // 作り直した印を、まだ付いていないときだけ付ける。もう付いていれば、漏れたものが使われた
  const rotated = await run(
    deps.db,
    "UPDATE oauth_tokens SET rotated_at = ? WHERE hash = ? AND rotated_at IS NULL",
    deps.now(),
    sha256(token),
  );
  if (rotated.changes === 0) {
    await deleteGrant(deps.db, row.id);
    throw new TokenError("invalid_grant", "refresh token was already used");
  }
  return await issueTokens(deps, row.id, accessScopes, granted);
}

/** /mcp に来た OAuth のアクセストークンを確かめる。使えなければ undefined */
export async function authenticateOAuthToken(
  deps: Deps,
  token: string,
): Promise<{ clientId: string; scopes: Scope[]; expiresAt: number } | undefined> {
  const oauth = deps.config.oauth;
  if (oauth === undefined || !token.startsWith(ACCESS_PREFIX)) return undefined;
  const row = await get<{
    id: string;
    client_id: string;
    email: string;
    resource: string;
    scopes: string;
    expires_at: number;
  }>(
    deps.db,
    `SELECT g.id, g.client_id, g.email, g.resource, t.scopes, t.expires_at
     FROM oauth_tokens t JOIN oauth_grants g ON g.id = t.grant_id
     WHERE t.hash = ? AND t.kind = 'access'`,
    sha256(token),
  );
  if (
    row === undefined ||
    row.expires_at <= deps.now() ||
    row.resource !== mcpResource(deps) ||
    !oauth.allowedEmails.includes(row.email)
  ) {
    return undefined;
  }
  await run(deps.db, "UPDATE oauth_grants SET last_used_at = ? WHERE id = ?", deps.now(), row.id);
  return {
    clientId: row.client_id,
    scopes: scopesOf(row.scopes),
    expiresAt: Math.floor(row.expires_at / 1000),
  };
}

// --- 片付けと CLI ---

/** 期限の切れたものを消す (jobs.ts から) */
export async function expireOAuth(db: Db, now: number) {
  await run(db, "DELETE FROM oauth_codes WHERE expires_at <= ?", now);
  await run(db, "DELETE FROM oauth_tokens WHERE expires_at <= ?", now);
  await run(
    db,
    `DELETE FROM oauth_grants WHERE created_at <= ?
       AND id NOT IN (SELECT grant_id FROM oauth_codes)
       AND id NOT IN (SELECT grant_id FROM oauth_tokens)`,
    now - CODE_TTL_MS,
  );
  await run(
    db,
    "DELETE FROM oauth_clients WHERE approved_at IS NULL AND created_at <= ?",
    now - PENDING_CLIENT_TTL_MS,
  );
  await run(db, "DELETE FROM login_states WHERE expires_at <= ?", now);
  await run(db, "DELETE FROM sessions WHERE expires_at <= ?", now);
}

export function listGrants(db: Db) {
  return all<{
    id: string;
    client_name: string | null;
    email: string;
    scopes: string;
    created_at: number;
    last_used_at: number | null;
  }>(
    db,
    `SELECT g.id, c.name AS client_name, g.email, g.scopes, g.created_at, g.last_used_at
     FROM oauth_grants g JOIN oauth_clients c ON c.id = g.client_id ORDER BY g.created_at`,
  );
}

export async function revokeGrant(db: Db, id: string): Promise<boolean> {
  return (await run(db, "DELETE FROM oauth_grants WHERE id = ?", id)).changes > 0;
}

// --- HTTP ---

function oauthError(c: Context, status: 400 | 413 | 429, error: string, description: string) {
  return c.json({ error, error_description: description }, status, NO_STORE);
}

function preflight(c: Context) {
  return c.body(null, 204, {
    ...CORS,
    "access-control-allow-methods": "POST, OPTIONS",
    "access-control-allow-headers":
      c.req.header("access-control-request-headers") ?? "content-type",
    "access-control-max-age": "86400",
  });
}

/** 秘密のない Authorization: Basic で client_id を送ってくるクライアントもある */
function basicClientId(header: string | undefined): string | undefined {
  const encoded = /^Basic\s+(\S+)\s*$/i.exec(header ?? "")?.[1];
  if (encoded === undefined) return undefined;
  try {
    const decoded = Buffer.from(encoded, "base64").toString("latin1");
    const end = decoded.indexOf(":");
    return decodeURIComponent(end < 0 ? decoded : decoded.slice(0, end));
  } catch {
    return undefined;
  }
}

async function readBody(c: Context): Promise<string | undefined> {
  if (Number(c.req.header("content-length") ?? 0) > MAX_BODY_BYTES) return undefined;
  const text = await c.req.text();
  return Buffer.byteLength(text) > MAX_BODY_BYTES ? undefined : text;
}

const RegistrationSchema = z.looseObject({
  redirect_uris: z.array(z.string()).min(1).max(MAX_REDIRECT_URIS),
  client_name: z.string().optional(),
});

/** OAuth の入口。deps はリクエストごとに c.env で受ける (app.ts) */
export const oauthApp = new Hono<AppEnv>();

const metadata = (c: Context<AppEnv>) => {
  const { deps } = c.env;
  return (
    (deps.config.oauth && oauthMetadataResponse(c.req.raw, metadataOptions(deps))) ?? c.notFound()
  );
};
oauthApp.all("/.well-known/oauth-protected-resource/mcp", metadata);
oauthApp.all("/.well-known/oauth-authorization-server", metadata);

for (const path of ["/oauth/authorize", CALLBACK_PATH]) {
  oauthApp.use(path, async (c, next) => {
    await next();
    for (const [name, value] of Object.entries(PAGE_HEADERS)) c.res.headers.set(name, value);
  });
}

oauthApp.get("/oauth/authorize", async (c) => {
  const { deps } = c.env;
  const oauth = deps.config.oauth;
  if (oauth === undefined) return c.notFound();
  const query = new URL(c.req.url).search.slice(1);
  const parsed = await parseAuthorization(deps, query);
  if (!parsed.ok) {
    return parsed.redirectTo
      ? c.redirect(parsed.redirectTo, 302)
      : errorPage(c, 400, parsed.message);
  }
  const email = await sessionEmail(deps, oauth, c);
  if (email === undefined) return startLogin(deps, oauth, c, `/oauth/authorize?${query}`);
  return c.html(consentPage(deps.config.accountName, parsed.request, email, query));
});

oauthApp.post("/oauth/authorize", async (c) => {
  const { deps } = c.env;
  const oauth = deps.config.oauth;
  if (oauth === undefined) return c.notFound();
  // フォームはこのサーバーの許可の画面からだけ受ける
  if (c.req.header("origin") !== deps.config.publicUrl.origin) {
    return errorPage(c, 403, "このページからは許可できません。");
  }
  const email = await sessionEmail(deps, oauth, c);
  if (email === undefined)
    return errorPage(c, 401, "ログインが切れました。最初からやり直してください。");
  const form = await c.req.parseBody();
  const query = typeof form.query === "string" ? form.query : "";
  const parsed = await parseAuthorization(deps, query);
  if (!parsed.ok) {
    return parsed.redirectTo
      ? c.redirect(parsed.redirectTo, 303)
      : errorPage(c, 400, parsed.message);
  }
  const { request } = parsed;
  if (form.decision !== "approve") {
    return c.redirect(
      responseUrl(deps, request.redirectUri, {
        error: "access_denied",
        error_description: "the user denied the request",
        state: request.state,
      }),
      303,
    );
  }
  const grantId = randomUUID();
  const code = random();
  const scopes: Scope[] = form.write === "1" ? ["read", "write"] : ["read"];
  await run(
    deps.db,
    "INSERT INTO oauth_grants (id, client_id, email, scopes, resource, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    grantId,
    request.client.id,
    email,
    formatScopes(scopes),
    mcpResource(deps),
    deps.now(),
  );
  await run(
    deps.db,
    "INSERT INTO oauth_codes (hash, grant_id, redirect_uri, code_challenge, expires_at) VALUES (?, ?, ?, ?, ?)",
    sha256(code),
    grantId,
    request.redirectUri,
    request.codeChallenge,
    deps.now() + CODE_TTL_MS,
  );
  return c.redirect(responseUrl(deps, request.redirectUri, { code, state: request.state }), 303);
});

oauthApp.get(CALLBACK_PATH, (c) => {
  const { deps } = c.env;
  const oauth = deps.config.oauth;
  return oauth === undefined ? c.notFound() : handleCallback(deps, oauth, c);
});

oauthApp.options("/oauth/token", (c) => (c.env.deps.config.oauth ? preflight(c) : c.notFound()));
oauthApp.post("/oauth/token", async (c) => {
  const { deps } = c.env;
  const oauth = deps.config.oauth;
  if (oauth === undefined) return c.notFound();
  if (!/^application\/x-www-form-urlencoded\b/i.test(c.req.header("content-type") ?? "")) {
    return oauthError(c, 400, "invalid_request", "use application/x-www-form-urlencoded");
  }
  const body = await readBody(c);
  if (body === undefined) return oauthError(c, 413, "invalid_request", "request body is too large");
  const params = new URLSearchParams(body);
  for (const name of new Set(params.keys())) {
    if (params.getAll(name).length > 1)
      return oauthError(c, 400, "invalid_request", `${name} is repeated`);
  }
  const bodyClientId = params.get("client_id") ?? undefined;
  const headerClientId = basicClientId(c.req.header("authorization"));
  if (
    bodyClientId !== undefined &&
    headerClientId !== undefined &&
    bodyClientId !== headerClientId
  ) {
    return oauthError(
      c,
      400,
      "invalid_request",
      "client_id does not match the authorization header",
    );
  }
  const clientId = bodyClientId ?? headerClientId;
  try {
    if (!clientId) throw new TokenError("invalid_request", "client_id is required");
    const grantType = params.get("grant_type");
    if (grantType === "authorization_code")
      return c.json(await exchangeCode(deps, oauth, params, clientId), 200, NO_STORE);
    if (grantType === "refresh_token")
      return c.json(await refresh(deps, oauth, params, clientId), 200, NO_STORE);
    throw new TokenError(
      "unsupported_grant_type",
      "grant_type must be authorization_code or refresh_token",
    );
  } catch (error) {
    if (error instanceof TokenError) return oauthError(c, 400, error.code, error.message);
    throw error;
  }
});

oauthApp.options("/oauth/register", (c) => (c.env.deps.config.oauth ? preflight(c) : c.notFound()));
oauthApp.post("/oauth/register", async (c) => {
  const { deps } = c.env;
  if (deps.config.oauth === undefined) return c.notFound();
  const body = await readBody(c);
  if (body === undefined)
    return oauthError(c, 413, "invalid_client_metadata", "request body is too large");
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    return oauthError(c, 400, "invalid_client_metadata", "request body must be JSON");
  }
  const parsed = RegistrationSchema.safeParse(json);
  if (!parsed.success) {
    return oauthError(
      c,
      400,
      "invalid_client_metadata",
      `redirect_uris must be 1-${MAX_REDIRECT_URIS} strings`,
    );
  }
  const redirectUris = parsed.data.redirect_uris;
  if (!redirectUris.every(isAllowedRedirectUri)) {
    return oauthError(
      c,
      400,
      "invalid_redirect_uri",
      "redirect_uris must be https or http on localhost",
    );
  }
  const name = parsed.data.client_name?.trim().slice(0, MAX_CLIENT_NAME_LENGTH) || null;
  const pending = await get<{ n: number }>(
    deps.db,
    "SELECT count(*) AS n FROM oauth_clients WHERE approved_at IS NULL",
  );
  if ((pending?.n ?? 0) >= MAX_PENDING_CLIENTS) {
    return oauthError(
      c,
      429,
      "temporarily_unavailable",
      "too many pending client registrations; try again later",
    );
  }
  const id = randomUUID();
  const now = deps.now();
  await run(
    deps.db,
    "INSERT INTO oauth_clients (id, name, redirect_uris, created_at) VALUES (?, ?, ?, ?)",
    id,
    name,
    JSON.stringify(redirectUris),
    now,
  );
  return c.json(
    {
      client_id: id,
      client_id_issued_at: Math.floor(now / 1000),
      ...(name !== null && { client_name: name }),
      redirect_uris: redirectUris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    },
    201,
    NO_STORE,
  );
});
