import { createHash, randomBytes } from "node:crypto";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import { get, run } from "../src/db";
import { runJobs } from "../src/jobs";
import { ALLOWED_EMAIL, createTestDeps, GOOGLE_CLIENT_ID, GROUP } from "./helpers";

const ORIGIN = "https://line-mcp-worker.example.com";
const REDIRECT = "https://agent.example.com/oauth/callback";

function b64(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

/** Google のふり。トークンの入口に来たら、claims の ID トークンを返す */
function fakeGoogle() {
  const google = {
    claims: {} as Record<string, unknown>,
    requests: [] as URLSearchParams[],
    fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
      google.requests.push(new URLSearchParams(String(init?.body)));
      const idToken = `${b64({ alg: "RS256", kid: "k" })}.${b64(google.claims)}.sig`;
      return Response.json({ id_token: idToken, access_token: "x" });
    }) as typeof fetch,
  };
  return google;
}

/** Set-Cookie を覚えて、次のリクエストに付ける */
function cookieJar() {
  const cookies = new Map<string, string>();
  return {
    header: () => [...cookies].map(([k, v]) => `${k}=${v}`).join("; "),
    store(res: Response) {
      for (const line of res.headers.getSetCookie()) {
        const [pair] = line.split(";");
        const [name, value] = (pair as string).split("=");
        if (value === "") cookies.delete(name as string);
        else cookies.set(name as string, value as string);
      }
    },
  };
}

function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

async function setup(options: { email?: string } = {}) {
  const google = fakeGoogle();
  const t = createTestDeps({}, { fetch: google.fetch });
  await run(
    t.deps.db,
    "INSERT INTO conversations (id, kind, allowed, created_at) VALUES (?, 'group', 1, 0)",
    GROUP,
  );
  const jar = cookieJar();
  const request = async (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    if (jar.header() !== "") headers.set("cookie", jar.header());
    const res = await t.app.request(new URL(path, ORIGIN).href, { ...init, headers });
    jar.store(res);
    return res;
  };

  const registered = await request("/oauth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Test Agent", redirect_uris: [REDIRECT] }),
  });
  expect(registered.status).toBe(201);
  const clientId = ((await registered.json()) as { client_id: string }).client_id;

  /** 認可から許可の画面までを進め、許可のフォームを送って、戻る先の URL を返す */
  const authorize = async (input: { scope?: string; write?: boolean; deny?: boolean } = {}) => {
    const { verifier, challenge } = pkce();
    const query = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: REDIRECT,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: "st",
      resource: `${ORIGIN}/mcp`,
      ...(input.scope !== undefined && { scope: input.scope }),
    }).toString();
    let res = await request(`/oauth/authorize?${query}`);
    if (res.status === 302) {
      const login = new URL(res.headers.get("location") as string);
      expect(login.origin).toBe("https://accounts.google.com");
      google.claims = {
        iss: "https://accounts.google.com",
        aud: GOOGLE_CLIENT_ID,
        exp: Math.floor(t.deps.now() / 1000) + 3600,
        nonce: login.searchParams.get("nonce"),
        email: options.email ?? ALLOWED_EMAIL,
        email_verified: true,
      };
      const callback = await request(
        `/auth/google/callback?state=${login.searchParams.get("state")}&code=gcode`,
      );
      if (callback.status !== 302) {
        throw Object.assign(new Error("login failed"), { status: callback.status });
      }
      expect(callback.headers.get("location")).toBe(`/oauth/authorize?${query}`);
      res = await request(`/oauth/authorize?${query}`);
    }
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Test Agent");
    expect(res.headers.get("x-frame-options")).toBe("DENY");

    const form = new URLSearchParams({ query, decision: input.deny ? "deny" : "approve" });
    if (input.write) form.set("write", "1");
    const decided = await request("/oauth/authorize", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN },
      body: form.toString(),
    });
    expect(decided.status).toBe(303);
    return { redirect: new URL(decided.headers.get("location") as string), verifier, html };
  };

  const token = async (params: Record<string, string>) => {
    const res = await request("/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: clientId, ...params }).toString(),
    });
    return { status: res.status, body: (await res.json()) as Record<string, string> };
  };

  const exchange = (redirect: URL, verifier: string) =>
    token({
      grant_type: "authorization_code",
      code: redirect.searchParams.get("code") as string,
      redirect_uri: REDIRECT,
      code_verifier: verifier,
    });

  const mcp = async (accessToken: string) => {
    const client = new Client({ name: "test", version: "0.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), {
        fetch: async (input, init) =>
          t.app.request(input instanceof Request ? input : String(input), init),
        requestInit: { headers: { authorization: `Bearer ${accessToken}` } },
      }),
    );
    return client;
  };

  return { ...t, google, request, clientId, authorize, token, exchange, mcp };
}

describe("oauth", () => {
  it("メタデータを配る。OAuth を設定していなければ 404", async () => {
    const { app } = createTestDeps();
    const resource = await app.request(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`);
    expect(resource.status).toBe(200);
    expect(await resource.json()).toMatchObject({
      resource: `${ORIGIN}/mcp`,
      authorization_servers: [ORIGIN],
    });
    const server = await app.request(`${ORIGIN}/.well-known/oauth-authorization-server`);
    expect(await server.json()).toMatchObject({
      issuer: ORIGIN,
      authorization_endpoint: `${ORIGIN}/oauth/authorize`,
      registration_endpoint: `${ORIGIN}/oauth/register`,
      code_challenge_methods_supported: ["S256"],
    });

    const off = createTestDeps({}, { oauth: false });
    expect((await off.app.request(`${ORIGIN}/.well-known/oauth-authorization-server`)).status).toBe(
      404,
    );
    const unauthorized = await off.app.request(`${ORIGIN}/mcp`, { method: "POST", body: "{}" });
    expect(unauthorized.headers.get("www-authenticate")).not.toContain("resource_metadata");
  });

  it("401 に保護されたリソースのメタデータの場所を付ける", async () => {
    const { app } = createTestDeps();
    const res = await app.request(`${ORIGIN}/mcp`, { method: "POST", body: "{}" });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain(
      `resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`,
    );
  });

  it("Google でログインして許可し、トークンで MCP を使い、作り直す", async () => {
    const { authorize, exchange, token, mcp, google } = await setup();
    const { redirect, verifier } = await authorize({ write: true });
    expect(redirect.origin + redirect.pathname).toBe(REDIRECT);
    expect(redirect.searchParams.get("state")).toBe("st");
    expect(redirect.searchParams.get("iss")).toBe(ORIGIN);
    expect(google.requests[0]?.get("client_secret")).toBe("google-secret");
    expect(google.requests[0]?.get("code_verifier")).toMatch(/^[\w-]{43}$/);

    const issued = await exchange(redirect, verifier);
    expect(issued.status).toBe(200);
    expect(issued.body).toMatchObject({
      token_type: "Bearer",
      expires_in: 3600,
      scope: "read write",
    });
    const accessToken = issued.body.access_token as string;
    expect(accessToken).toMatch(/^lmcpa_/);

    const client = await mcp(accessToken);
    const listed = (await client.callTool({ name: "list_conversations", arguments: {} })) as {
      isError?: boolean;
    };
    expect(listed.isError).toBeFalsy();

    const refreshed = await token({
      grant_type: "refresh_token",
      refresh_token: issued.body.refresh_token as string,
    });
    expect(refreshed.status).toBe(200);
    expect(refreshed.body.refresh_token).not.toBe(issued.body.refresh_token);

    // 作り直した古いリフレッシュトークンが来たら、許可ごと消す
    const reused = await token({
      grant_type: "refresh_token",
      refresh_token: issued.body.refresh_token as string,
    });
    expect(reused.body.error).toBe("invalid_grant");
    await expect(mcp(refreshed.body.access_token as string)).rejects.toThrow();
  });

  it("送るのを許さなければ read だけ。送る道具は 403", async () => {
    const { authorize, exchange, app } = await setup();
    const { redirect, verifier, html } = await authorize({ scope: "read write", write: false });
    expect(html).toContain('value="1" checked');
    const issued = await exchange(redirect, verifier);
    expect(issued.body.scope).toBe("read");

    const res = await app.request(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${issued.body.access_token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-06-18",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "send_message",
          arguments: {
            conversationId: GROUP,
            text: "x",
            clientMessageId: "00000000-0000-4000-8000-000000000000",
          },
        },
      }),
    });
    expect(res.status).toBe(403);
    expect(res.headers.get("www-authenticate")).toContain("insufficient_scope");
  });

  it("認可コードは 1 度だけ。2 度目は許可ごと消す", async () => {
    const { authorize, exchange, deps } = await setup();
    const { redirect, verifier } = await authorize();
    expect((await exchange(redirect, verifier)).status).toBe(200);
    const again = await exchange(redirect, verifier);
    expect(again.body.error).toBe("invalid_grant");
    expect(await get(deps.db, "SELECT 1 FROM oauth_grants")).toBeUndefined();
  });

  it("code_verifier が合わなければ断る", async () => {
    const { authorize, exchange } = await setup();
    const { redirect } = await authorize();
    const res = await exchange(redirect, pkce().verifier);
    expect(res.body.error).toBe("invalid_grant");
  });

  it("拒否したら access_denied で戻す", async () => {
    const { authorize } = await setup();
    const { redirect } = await authorize({ deny: true });
    expect(redirect.searchParams.get("error")).toBe("access_denied");
    expect(redirect.searchParams.get("code")).toBeNull();
  });

  it("許可していないメールではログインできない", async () => {
    const { authorize } = await setup({ email: "someone@example.com" });
    await expect(authorize()).rejects.toMatchObject({ status: 403 });
  });

  it("登録していない戻る先には戻さない", async () => {
    const { request, clientId } = await setup();
    const res = await request(
      `/oauth/authorize?response_type=code&client_id=${clientId}&redirect_uri=${encodeURIComponent("https://evil.example.com/cb")}`,
    );
    expect(res.status).toBe(400);
    expect(res.headers.get("location")).toBeNull();
  });

  it("ほかのオリジンからの許可のフォームは断る", async () => {
    const { authorize, request } = await setup();
    await authorize();
    const res = await request("/oauth/authorize", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: "https://evil.example.com",
      },
      body: "query=&decision=approve",
    });
    expect(res.status).toBe(403);
  });

  it("期限の切れたものと、許可されないままの登録を片付ける", async () => {
    const { authorize, exchange, deps, advance } = await setup();
    const { redirect, verifier } = await authorize();
    await exchange(redirect, verifier);
    advance(31 * 24 * 60 * 60 * 1000);
    await runJobs(deps);
    expect(await get(deps.db, "SELECT 1 FROM oauth_tokens")).toBeUndefined();
    expect(await get(deps.db, "SELECT 1 FROM oauth_grants")).toBeUndefined();
    expect(await get(deps.db, "SELECT 1 FROM sessions")).toBeUndefined();
    // 許可したことのあるクライアントは残す
    expect(await get(deps.db, "SELECT 1 FROM oauth_clients")).toBeDefined();
  });
});
