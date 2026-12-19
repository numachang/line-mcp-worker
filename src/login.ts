import { createHash, randomBytes } from "node:crypto";
import type { Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { z } from "zod";
import type { OAuthConfig } from "./config";
import { get, run } from "./db";
import type { Deps } from "./deps";
import { page } from "./html";

/*
 * 許可の画面の前に、Google でログインしてもらう (OpenID Connect の認可コードフロー、PKCE 付き)。
 * ALLOWED_EMAILS のメールで、Google が確認済みとしているものだけを通す。
 * ログインした印はセッションのクッキー (DB には SHA-256 だけ) で、/oauth の下でだけ送られる。
 */

const GOOGLE_AUTHORIZE = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN = "https://oauth2.googleapis.com/token";
const GOOGLE_ISSUERS = ["https://accounts.google.com", "accounts.google.com"];

const LOGIN_COOKIE = "lmcp_login";
const SESSION_COOKIE = "lmcp_session";
const LOGIN_TTL_MS = 10 * 60 * 1000;
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const CLOCK_SKEW_MS = 60 * 1000;

export const CALLBACK_PATH = "/auth/google/callback";

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function random(): string {
  return randomBytes(32).toString("base64url");
}

/** ログインしている人のメール。ログインしていない、期限切れ、もう許可していないメールなら undefined */
export async function sessionEmail(
  deps: Deps,
  oauth: OAuthConfig,
  c: Context,
): Promise<string | undefined> {
  const session = getCookie(c, SESSION_COOKIE);
  if (session === undefined) return undefined;
  const row = await get<{ email: string }>(
    deps.db,
    "SELECT email FROM sessions WHERE hash = ? AND expires_at > ?",
    sha256(session),
    deps.now(),
  );
  return row !== undefined && oauth.allowedEmails.includes(row.email) ? row.email : undefined;
}

/** Google のログインへ送る。終わったら returnTo (このサーバーの /oauth/authorize?...) へ戻す */
export async function startLogin(deps: Deps, oauth: OAuthConfig, c: Context, returnTo: string) {
  const state = random();
  const nonce = random();
  const verifier = random();
  await run(
    deps.db,
    "INSERT INTO login_states (state, nonce, verifier, return_to, expires_at) VALUES (?, ?, ?, ?, ?)",
    state,
    nonce,
    verifier,
    returnTo,
    deps.now() + LOGIN_TTL_MS,
  );
  // 始めたブラウザと戻ってきたブラウザが同じかを、state をクッキーにも置いて確かめる
  setCookie(c, LOGIN_COOKIE, state, {
    path: CALLBACK_PATH,
    httpOnly: true,
    secure: true,
    sameSite: "Lax",
    maxAge: LOGIN_TTL_MS / 1000,
  });
  const url = new URL(GOOGLE_AUTHORIZE);
  url.search = new URLSearchParams({
    client_id: oauth.googleClientId,
    redirect_uri: new URL(CALLBACK_PATH, deps.config.publicUrl).href,
    response_type: "code",
    scope: "openid email",
    state,
    nonce,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    prompt: "select_account",
  }).toString();
  return c.redirect(url.href, 302);
}

const TokenResponseSchema = z.object({ id_token: z.string().min(1) });

const ClaimsSchema = z.object({
  iss: z.string(),
  aud: z.union([z.string(), z.array(z.string())]),
  exp: z.number(),
  nonce: z.string().optional(),
  email: z.string().optional(),
  email_verified: z.boolean().optional(),
});

class LoginError extends Error {}

/**
 * 認可コードを ID トークンに換え、ログインした人のメールを返す。
 * ID トークンは Google のトークンの入口から TLS で直接受け取るので、署名は確かめず中身だけを確かめる
 * (OpenID Connect Core の 3.1.3.7 の 6)。
 */
async function verifiedEmail(
  deps: Deps,
  oauth: OAuthConfig,
  input: { code: string; verifier: string; nonce: string },
): Promise<string> {
  const response = await deps.fetch(GOOGLE_TOKEN, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: input.code,
      redirect_uri: new URL(CALLBACK_PATH, deps.config.publicUrl).href,
      client_id: oauth.googleClientId,
      client_secret: oauth.googleClientSecret,
      code_verifier: input.verifier,
    }),
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new LoginError(`Google のトークンの入口が ${response.status} を返した`);
  const token = TokenResponseSchema.safeParse(await response.json());
  if (!token.success) throw new LoginError("Google の応答に id_token がない");
  const payload = token.data.id_token.split(".")[1];
  if (payload === undefined) throw new LoginError("id_token の形が違う");
  const parsed = ClaimsSchema.safeParse(JSON.parse(Buffer.from(payload, "base64url").toString()));
  if (!parsed.success) throw new LoginError("id_token の中身が違う");
  const claims = parsed.data;
  const audiences = typeof claims.aud === "string" ? [claims.aud] : claims.aud;
  if (
    !GOOGLE_ISSUERS.includes(claims.iss) ||
    !audiences.includes(oauth.googleClientId) ||
    claims.exp * 1000 + CLOCK_SKEW_MS <= deps.now() ||
    claims.nonce !== input.nonce
  ) {
    throw new LoginError("id_token を受けられない");
  }
  if (claims.email === undefined || claims.email_verified !== true) {
    throw new LoginError("Google がメールを確認済みとしていない");
  }
  return claims.email.toLowerCase();
}

export async function handleCallback(deps: Deps, oauth: OAuthConfig, c: Context) {
  const state = c.req.query("state");
  const cookie = getCookie(c, LOGIN_COOKIE);
  deleteCookie(c, LOGIN_COOKIE, { path: CALLBACK_PATH, secure: true });
  const login =
    state === undefined || state !== cookie
      ? undefined
      : await get<{ nonce: string; verifier: string; return_to: string; expires_at: number }>(
          deps.db,
          "SELECT nonce, verifier, return_to, expires_at FROM login_states WHERE state = ?",
          state,
        );
  if (state !== undefined) await run(deps.db, "DELETE FROM login_states WHERE state = ?", state);
  if (login === undefined || login.expires_at <= deps.now()) {
    return c.html(
      page(
        "ログインできない",
        "<p>時間がたったか、始めたブラウザと違う。最初からやり直してください。</p>",
      ),
      400,
    );
  }
  const code = c.req.query("code");
  if (code === undefined) {
    return c.html(page("ログインをやめた", "<p>Google のログインをやめました。</p>"), 400);
  }

  let email: string;
  try {
    email = await verifiedEmail(deps, oauth, {
      code,
      verifier: login.verifier,
      nonce: login.nonce,
    });
  } catch (error) {
    console.error("Google のログインに失敗した", error);
    return c.html(
      page("ログインできない", "<p>Google でのログインを確かめられなかった。</p>"),
      502,
    );
  }
  if (!oauth.allowedEmails.includes(email)) {
    return c.html(page("使えないアカウント", "<p>この Google アカウントでは使えません。</p>"), 403);
  }

  const session = random();
  await run(
    deps.db,
    "INSERT INTO sessions (hash, email, expires_at) VALUES (?, ?, ?)",
    sha256(session),
    email,
    deps.now() + SESSION_TTL_MS,
  );
  setCookie(c, SESSION_COOKIE, session, {
    path: "/oauth",
    httpOnly: true,
    secure: true,
    sameSite: "Lax",
    maxAge: SESSION_TTL_MS / 1000,
  });
  return c.redirect(login.return_to, 302);
}
