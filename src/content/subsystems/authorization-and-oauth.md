---
navLabel: "Authorization"
title: Authorization — OAuth 2.1 & Multi-Tenancy
teaser: A remote MCP server is a confused-deputy waiting to happen — it acts on upstreams on a user's behalf. How does OAuth 2.1 establish who the caller is, what they consented to, and how does the server act as that user downstream without a shared god key?
category: auxiliary
order: 6
techChoices: ["OAuth 2.1 (authorization code + PKCE)", "Resource Server / Authorization Server split", "Protected Resource Metadata (RFC 9728)", "Token audience binding", "Scope-to-capability mapping", "Token exchange (RFC 8693)", "Dynamic Client Registration (RFC 7591)", "Consent ledger"]
---

## Overview

The moment an MCP server is remote and multi-user, authorization stops
being a checkbox and becomes the core of the design, because the server is
a **deputy**: it holds connections to upstreams and runs actions "on
behalf of" whoever is calling. Get this wrong and user A's `tools/call`
reads user B's data, or a token minted for a different service is replayed
against yours.

MCP's answer is **OAuth 2.1**, with the MCP server in a specific role:

- The MCP server is a **Resource Server (RS)**. It *validates* access
  tokens; it never issues them.
- A separate **Authorization Server (AS)** — frequently the customer's
  existing IdP (Okta, Entra, Auth0) — authenticates the user, runs
  consent, and issues tokens.
- Every access token is **audience-bound** (`aud` = this server's
  resource identifier), so it's usable *here* and nowhere else.
- The client **discovers** where to authenticate from the server's
  Protected Resource Metadata and the `WWW-Authenticate` header on a
  `401`.

Two hard problems sit on top: mapping **scopes → which tools are
callable**, and acting as the user on the **upstream** without a single
shared credential (token exchange). The interview signal is naming the
confused-deputy risk and the RS/AS split without being led there.

## What "Authorization" Has To Do

- **Discovery** — publish
  `/.well-known/oauth-protected-resource`; return `WWW-Authenticate: Bearer
  resource_metadata=…` on `401` so the client can find the AS.
- **Token validation** — signature via JWKS, `iss`, `exp`/`nbf`, and
  **`aud` == self**; reject anything minted for another audience.
- **Scope enforcement** — each tool/resource declares required scopes;
  `tools/list` hides what the token can't call, `tools/call` rejects
  out-of-scope invocations with a `403` + the scope needed.
- **Consent** — record which user granted which scopes to which client;
  re-prompt when a new scope is needed; support revocation.
- **Downstream identity** — obtain a credential that represents *this
  user* on *this upstream* for the duration of a call (token exchange),
  not a server-wide key.
- **Tenant isolation** — a token resolves to a tenant; caches, budgets,
  connections, and secrets are all partitioned by it.
- **Client registration** — let clients register with the AS, statically
  or via Dynamic Client Registration.

Naive framings to reject:

- **"Bearer token in an env var."** — One secret, one identity, no
  per-user permissions, no revocation, no audit; a leak is total.
- **"The MCP server issues its own tokens."** — Now it's an AS too,
  owning password reset, MFA, and session security — a huge surface it
  shouldn't want.
- **"Pass the user's token straight to the upstream."** — Token
  passthrough: the upstream token has the wrong audience, over-broad
  scope, and turns the MCP server into an open relay. Explicitly
  disallowed.

```
client ─request─▶ 401 + WWW-Authenticate ─▶ discover AS
client ─▶ AS: auth-code + PKCE + consent ─▶ access token (aud = mcp-server)
client ─Bearer─▶ MCP: verify sig/iss/exp/aud ─▶ scope-gate ─▶ token-exchange ─▶ upstream(as user)
```

## API Design

```
# discovery
GET /.well-known/oauth-protected-resource
  -> { "resource": "https://mcp.acme.com",
       "authorization_servers": ["https://login.acme.com"],
       "scopes_supported": ["issues:read","issues:write","deploys:read"],
       "bearer_methods_supported": ["header"] }

# unauthenticated call
POST /mcp   (no / bad token)
  -> 401
     WWW-Authenticate: Bearer resource_metadata="https://mcp.acme.com/.well-known/oauth-protected-resource"

# authenticated call
POST /mcp
  Authorization: Bearer eyJ…            # JWT: iss=login.acme.com, aud=https://mcp.acme.com,
                                        #      scope="issues:read issues:write", sub=user_123, exp=…

# scope failure on invoke
POST /mcp  tools/call name="create_issue"      # needs issues:write; token lacks it
  -> { "id": 4, "error": { "code": -32003, "message": "insufficient_scope",
                           "data": { "required_scope": "issues:write" } } }
```

Token verification (per request, JWKS cached):

```
verify(token):
  assert sig valid against issuer JWKS
  assert iss ∈ trusted, exp > now, nbf <= now
  assert aud == "https://mcp.acme.com"        # <-- audience binding; the anti-passthrough check
  tenant  = resolve(iss | claim)
  scopes  = token.scope.split()
  return { sub, tenant, scopes }
```

## State / Storage

```
# trusted issuers / tenants
issuer:{iss} = { tenant_id, jwks_uri, allowed_audiences, default_scopes }

# consent ledger — one row per (user, client, scope-set)
consent:{tenant}:{sub}:{client_id} = {
  scopes_granted: ["issues:read","issues:write"],
  granted_at, last_used_at, revoked_at?
}

# downstream credential cache — short-lived, per (user, upstream)
dscred:{tenant}:{sub}:{upstream} = { access_token, expires_at, scope }

# registered clients (if the server proxies DCR)
client:{client_id} = { redirect_uris, token_endpoint_auth_method, created_at }
```

Nothing here is a long-lived upstream secret per user — downstream
credentials are minted on demand and expire fast.

## Basic Approach — A Shared Bearer Secret

### How it works

Operator generates a secret, puts it in the client config and the
server's environment. The server string-compares the `Authorization`
header to the env var. Pass → every tool runs using the server's own
upstream API keys.

```
Authorization: Bearer <shared> ──▶ header == env ? allow all : 401
```

### Tradeoffs

- **Pro**: Trivial; acceptable for a single-user server or a locked-down
  internal one.
- **Con**: One identity for everyone — no per-user data boundaries.
- **Con**: No scoping: any caller can invoke every tool, including
  destructive ones.
- **Con**: No revocation short of rotating the secret everywhere; no
  audit of *who* did what.
- **Con**: The server's upstream keys are the blast radius of any leak.

## Scaled Approach — OAuth 2.1 with Audience-Bound Tokens and Scope Gates

### How it works

The client runs **OAuth 2.1 authorization-code + PKCE** against the AS:
user authenticates, sees a **consent screen** for the requested scopes,
and the client receives a **short-lived access token** whose `aud` is the
MCP server's resource identifier, plus a refresh token.

Every request carries that token as a `Bearer`. The server validates it
per request — signature against the issuer's cached **JWKS**, `iss`,
`exp`, and crucially **`aud == self`**. A token minted for
`https://other-service` is rejected outright.

Each tool and resource template declares **required scopes**.
`tools/list` filters to what the token's scopes allow (feeding the
per-caller capability digest — see Capability Model). `tools/call` for a
tool whose scopes aren't held returns `insufficient_scope` with the
missing scope named, so the client can trigger an incremental consent.

Upstream calls in this stage still use the *server's* shared credentials —
identity is authenticated and gated, but not yet propagated downstream.

```
client ──▶ AS (code+PKCE+consent) ──▶ token{aud=mcp, scope=…}
every request ──▶ verify sig/iss/exp/aud ──▶ {sub,tenant,scopes}
tools/list ──▶ filter by scopes        tools/call ──▶ scope ok? run : 403 insufficient_scope
```

### Tradeoffs

- **Pro**: Real users, real consent, short-lived tokens, standard
  revocation and refresh.
- **Pro**: Scope gating makes "which tools can this caller even see"
  enforceable and auditable.
- **Pro**: Audience binding kills cross-service token replay.
- **Con**: Downstream is still one shared key — the confused-deputy
  problem on the *upstream* side is unsolved; user A's call can still
  touch data user A shouldn't see if the upstream key is broad.
- **Con**: The client now needs a full OAuth implementation (PKCE,
  refresh, incremental consent).
- **Con**: JWKS fetch/caching and clock-skew handling are new failure
  modes on the hot path.

## Advanced Approach — RS/AS Split, Token Exchange & a Consent Ledger

### How it works

**Clean RS/AS split.** The MCP server is *only* a resource server. It
trusts one or more external Authorization Servers (typically the tenant's
IdP), publishes **Protected Resource Metadata (RFC 9728)** listing them,
and drives discovery through `WWW-Authenticate` on `401`. It owns no
passwords, no MFA, no login UI.

**Dynamic Client Registration.** Rather than pre-provisioning every
client, clients register with the AS at runtime (RFC 7591); the server
may proxy or gate this. New MCP clients onboard without an admin ticket.

**Token exchange for downstream identity.** This is the key move. When a
handler needs to call an upstream, the server exchanges the user's access
token for a **downstream token scoped to that user on that upstream**
(RFC 8693 token exchange, or the IdP's on-behalf-of flow). The upstream
then enforces *its own* permissions for the real user. No shared god key;
user A literally cannot read what A can't read upstream. Downstream tokens
are cached per `(user, upstream)` for their short lifetime.

**Consent ledger.** Every grant — user, client, scopes, timestamp — is
recorded, queryable, and revocable. A tool that needs a scope the user
hasn't granted triggers a step-up consent rather than a hard failure.

**Audience binding, enforced end to end.** Each hop's token has an `aud`
for exactly the next hop. A token leaked from the MCP server can't be
replayed against another RS, and can't be passed through to an upstream
because its audience is wrong there.

```
401 ──▶ WWW-Authenticate ──▶ client finds AS via RFC 9728 metadata
handler needs upstream ──▶ exchange(user_token, upstream) ──▶ downstream token (aud=upstream, sub=user)
upstream enforces the real user's permissions
every grant ──▶ consent ledger (auditable, revocable, step-up-able)
```

### Tradeoffs

- **Pro**: The confused-deputy problem is actually closed — the server
  can only ever do, on any upstream, what the calling user could do
  themselves.
- **Pro**: Enterprises plug in their own IdP; the server inherits their
  MFA, lifecycle, and audit.
- **Pro**: Per-hop audiences make stolen tokens narrow and short-lived.
- **Con**: Token exchange adds an AS round-trip on the call path (cached,
  but a new dependency and latency source).
- **Con**: Not every upstream supports per-user federated tokens; some
  still force a shared credential or per-user stored OAuth grants you
  have to manage.
- **Con**: Significant moving parts — metadata endpoints, DCR, exchange,
  consent UI, revocation propagation — all of which must be right for the
  security story to hold.

## Tech Choices

- **OAuth 2.1 (authorization code + PKCE)** — the mandated client flow;
  PKCE is required, implicit flow is gone, tokens are short-lived with
  refresh.
- **Resource Server / Authorization Server split** — the MCP server
  validates tokens only; a dedicated AS (usually the tenant IdP) issues
  them.
- **Protected Resource Metadata (RFC 9728)** —
  `/.well-known/oauth-protected-resource` + `WWW-Authenticate` so clients
  discover the AS without configuration.
- **Token audience binding** — `aud` pins a token to one resource server;
  the check that stops cross-service replay and token passthrough.
- **Scope-to-capability mapping** — tools/resources declare required
  scopes; listing filters and invocation enforces them.
- **Token exchange (RFC 8693)** — swap the user's token for a
  short-lived, user-scoped downstream token so the upstream enforces the
  real user's permissions.
- **Dynamic Client Registration (RFC 7591)** — runtime client onboarding
  with the AS instead of manual provisioning.
- **Consent ledger** — durable record of user→client→scope grants;
  auditable, revocable, and the basis for incremental consent.

## How to Vocalize This in an Interview

Lead with the risk: "a remote MCP server is a confused deputy — it acts on
upstreams on the user's behalf — so authorization is the design, not a
footnote." State the roles: "the MCP server is an OAuth 2.1 *resource
server*; it validates tokens and never issues them; a separate
authorization server, usually the customer's IdP, handles login and
consent." Walk the escalation: a shared bearer secret gives one identity
and no scoping; OAuth 2.1 with audience-bound tokens plus per-tool scope
gates gives real users, consent, and revocation; and the production design
splits RS from AS cleanly, uses token exchange so every upstream call runs
as the actual user with that user's permissions, and records grants in a
consent ledger. Call out two things unprompted: `aud` binding is what
prevents token passthrough, and token exchange is what actually closes the
confused-deputy hole on the upstream side.
