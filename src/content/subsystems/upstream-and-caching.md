---
navLabel: "Upstream & Caching"
title: Upstream Data Sources & Caching
teaser: An MCP server is mostly a typed gateway in front of other people's APIs and databases. How do you pool connections, cache reads, respect upstream rate limits, and keep a subscribed resource fresh — per tenant, across a fleet?
category: scaling
order: 5
techChoices: ["Per-(tenant, upstream) connection pools", "Read-through cache keyed by URI + scope", "Distributed token-bucket budgets", "Single-flight request coalescing", "Change feeds (webhook / CDC / poll)", "Stale-while-revalidate", "Negative caching", "Per-tenant quota fairness"]
---

## Overview

Strip away the protocol and an MCP server is a **governed gateway**: it
turns `resources/read` and `tools/call` into calls against REST APIs,
databases, and SaaS products it doesn't own and can't speed up. The
value it adds over "let the model call the API directly" is exactly the
gateway concerns — pooled connections, caching, rate-limit budgeting,
retries, and freshness — applied consistently and per tenant.

The constraints that shape it:

- **Upstreams have hard rate limits** and will `429` a swarm of fresh
  connections. The server must present a *smooth, capped* load.
- **Reads dominate and repeat.** The model re-reads the same file, the
  same schema, the same issue list. A cache is the difference between
  usable and rate-limited.
- **Freshness matters for subscribed resources.** If a client
  `subscribe`d to a URI, a stale cache entry becomes wrong context in the
  model's window.
- **Everything is per tenant.** Tenant A's credentials, cache entries,
  and rate-limit budget must never serve tenant B.

The interview signal is naming this as a caching + rate-limiting proxy
problem with a multi-tenant twist, and knowing that the hard part isn't
the cache — it's *invalidation* driven by upstream change signals.

## What "Upstream & Caching" Has To Do

- **Pool** connections per `(tenant, upstream)` — warm, bounded, with
  per-call timeouts.
- **Cache** `resources/read` results (and cacheable tool outputs) keyed
  by upstream identity, URI, *and* caller scope, with a TTL per resource
  type.
- **Budget** outbound calls against each upstream's published rate limit,
  shared across all nodes, with per-tenant fairness.
- **Retry** transient failures with backoff and a retry budget; respect
  `Retry-After`.
- **Coalesce** concurrent identical misses into one upstream call.
- **Invalidate** cache entries when the upstream changes, and drive
  `notifications/resources/updated` for subscribers.
- **Isolate** failure per upstream (circuit breaker — shared with Tool
  Execution) so one dead dependency doesn't stall others.

Naive framings to reject:

- **"The handler just calls `fetch`."** — New TLS handshake per call, no
  shared rate awareness, no cache; the first busy minute earns a `429`
  storm.
- **"Cache with a 60-second TTL and move on."** — Fine for a dashboard,
  wrong for a subscribed resource; the client asked to be *told* when it
  changes, and a blind TTL neither tells it nor guarantees freshness.
- **"One API key for the server."** — Then every tenant shares one
  rate-limit bucket and one blast radius, and per-user permissions are
  gone (see Authorization).

```
resources/read(uri) ──▶ cache[(upstream,uri,scope)]?  hit ─▶ return
   miss ─▶ single-flight ─▶ budget token ─▶ pooled connector ─▶ upstream ─▶ fill cache
upstream change ──▶ change feed ──▶ evict + notifications/resources/updated
```

## API Design

Mostly internal, but the protocol-visible contract is:

```
resources/read   { uri: "github://acme/api/issues?state=open" }
  -> { contents: [ { uri, mimeType:"application/json", text:"[…]" } ],
       _meta: { cachedAt: "…", staleAfter: "…", source: "cache|upstream" } }

resources/subscribe   { uri: "github://acme/api/issues?state=open" }  -> {}
notifications/resources/updated   { uri: "github://acme/api/issues?state=open" }
```

Internal connector interface:

```
connector.call({
  tenant, upstream: "github",
  request: { method, path, query, body },
  credentials: <caller-scoped token>,      // injected per call, never ambient
  timeout_ms: 4000,
  cache: { key, ttl_ms, swr_ms },          // omitted for writes
  idempotent: true                         // eligible for retry + coalescing
})
  -> { status, body, from_cache, budget_remaining }
  -> throws BudgetExhausted (retryable) | UpstreamDown (breaker open)
```

## State / Storage

```
# cache entry — Redis L2 (+ per-node L1 for hot keys)
cache:{upstream}:{sha256(uri)}:{scope_hash} = {
  body, mime_type,
  stored_at, ttl_ms, swr_ms,               # fresh < ttl; serve-stale < ttl+swr
  etag,                                     # for conditional revalidation
}

# rate-limit budget — shared token bucket per (tenant, upstream)
budget:{tenant}:{upstream} = { tokens, refill_rate, capacity, updated_at }

# subscription index — which sessions care about a URI
subs:{upstream}:{sha256(uri)} = { session_ids: [ … ] }

# negative cache — short TTL
neg:{upstream}:{sha256(uri)} = { status: 404|403, until }
```

## Basic Approach — Fresh Connection per Call, No Cache

### How it works

Each handler constructs an HTTP/DB client on demand with a static
credential, makes the call, returns the body. No pooling, no cache, no
shared rate awareness. `resources/read` always hits the upstream.

```
resources/read ──▶ new client(API_KEY) ──▶ GET upstream ──▶ return body
```

### Tradeoffs

- **Pro**: Nothing to operate; correct for a low-traffic internal server.
- **Con**: TCP+TLS setup on every call adds latency and load.
- **Con**: N concurrent handlers = N concurrent upstream hits = `429`,
  with no coordinated backoff.
- **Con**: Re-reading the same resource ten times makes ten upstream
  calls.
- **Con**: One shared key means no per-tenant limits and no per-user
  permissions.

## Scaled Approach — Pools, a Read-Through Cache & Shared Rate Budgets

### How it works

**Connection pools.** One warm, size-bounded pool per `(tenant,
upstream)`, each connection with a per-call timeout. Handlers borrow and
return; the pool caps concurrency to that upstream naturally.

**Read-through cache.** `resources/read` checks
`cache:{upstream}:{uri}:{scope}` first. Hit → return, no upstream call.
Miss → fetch, store with a per-resource-type TTL (a repo file might be
30 s; an org's list of repos, 5 min). The **scope in the key** matters:
two users with different permissions may get different results for the
same URI, so their cache entries must be separate.

**Shared rate budget.** Before any upstream call, take a token from a
**distributed token bucket** sized to the upstream's published limit
(e.g. 5000 req/hr → refill ~1.4/s). Bucket empty → wait a short bounded
time, then return a retryable *busy* result. Because it's shared across
nodes, the fleet as a whole stays under the limit.

**Retries.** Idempotent calls retry on `5xx`/timeout with exponential
backoff + jitter, bounded by a retry budget, honoring `Retry-After`.

```
read ──▶ cache hit? ─▶ return
     ──▶ miss ─▶ take budget token ─▶ pool.borrow() ─▶ upstream ─▶ store+return
     429/5xx ─▶ backoff+retry (bounded) | busy (retryable)
```

### Tradeoffs

- **Pro**: Upstream sees a smooth, capped rate from warm connections;
  `429`s largely disappear.
- **Pro**: Repeated reads are essentially free; p50 latency drops hard.
- **Pro**: Per-tenant pools and keys restore isolation and per-user
  permissions.
- **Con**: TTL caching gives *bounded staleness*, not freshness — a
  subscribed resource can be wrong for up to a TTL.
- **Con**: On a popular key's expiry, many misses stampede the upstream
  at once.
- **Con**: One noisy tenant can still drain a shared upstream budget if
  it isn't partitioned.

## Advanced Approach — Change-Feed Invalidation, Coalescing & Fairness

### How it works

**Change-feed invalidation.** For each upstream, run a **change feed**:
an inbound webhook where the API offers one, database **CDC** (logical
replication) for DB-backed resources, or a targeted poller as a fallback.
A change event is mapped to the affected resource URIs; the server evicts
`cache:{upstream}:{uri}:*` and, using `subs:{upstream}:{uri}`, emits
`notifications/resources/updated` to every subscribed session. Now a
subscription is a real freshness guarantee, not a TTL guess.

**Single-flight coalescing.** Concurrent misses for the same cache key
don't each call upstream — the first acquires an in-flight marker, the
rest wait on it and share the one result. Kills the expiry stampede.

**Tiered cache + stale-while-revalidate.** A small per-node L1 fronts the
shared Redis L2. Within a bounded `swr` window past the TTL, the server
serves the stale entry *immediately* and revalidates in the background
(conditional `GET` with the stored `ETag`), so a cold-ish key never
blocks a call.

**Per-tenant quota fairness.** The upstream budget is partitioned (or
weighted-fair-queued) per tenant, so tenant A running a 10k-call job
can't starve tenant B's interactive session; A just backs off against its
own slice.

**Negative caching.** `404`s and `403`s are cached for a few seconds so a
model looping on a wrong URI doesn't hammer the upstream.

```
webhook/CDC/poll ──▶ affected URIs ──▶ evict cache + notifications/resources/updated
miss ──▶ single-flight ──▶ (L1→L2→upstream)   stale<swr ──▶ serve + revalidate bg
budget per tenant slice ──▶ fair backoff       404/403 ──▶ negative-cache briefly
```

### Tradeoffs

- **Pro**: Subscribed resources are actually fresh; the model's context
  tracks reality within seconds.
- **Pro**: No stampedes, no cold-key latency cliffs, no single tenant
  monopolizing an upstream.
- **Pro**: Negative caching + coalescing blunt the worst model-loop
  behaviors.
- **Con**: A reliable change feed per upstream is real, ongoing
  integration work; webhooks get dropped, CDC pipelines lag, pollers
  cost calls — a missed event is silent stale context.
- **Con**: Tiered caching adds an L1 coherence concern (an evict must
  fan out to every node's L1).
- **Con**: Fair queuing per tenant is another sizing/tuning surface.

## Tech Choices

- **Per-`(tenant, upstream)` connection pools** — warm, bounded pools
  with per-call timeouts; caps concurrency to each upstream and removes
  handshake latency.
- **Read-through cache keyed by URI + scope** — TTL per resource type;
  the scope component keeps permission-divergent results from leaking
  across users.
- **Distributed token-bucket budgets** — one bucket per `(tenant,
  upstream)` sized to the published limit, enforced fleet-wide.
- **Single-flight coalescing** — concurrent misses share one upstream
  call; the standard stampede defense.
- **Change feeds (webhook / CDC / poll)** — the invalidation source that
  turns a subscription into a freshness guarantee instead of a TTL.
- **Stale-while-revalidate** — serve a slightly-stale entry now,
  refresh behind it, so expiry never adds latency to a call.
- **Negative caching** — brief caching of `404`/`403` so a wrong URI in a
  loop doesn't become an upstream DoS.
- **Per-tenant quota fairness** — partition the shared upstream budget so
  one tenant's batch job can't starve another's interactive use.

## How to Vocalize This in an Interview

Name what the server actually is: "a typed, multi-tenant gateway in front
of APIs and databases it can't make faster — so this is a connection
pooling, caching, and rate-limiting problem, per tenant." Walk the
escalation: a handler calling `fetch` with a shared key earns a `429`
storm and has no isolation; the scaled design adds per-`(tenant,
upstream)` pools, a read-through cache keyed by URI *and* caller scope,
and a distributed token bucket sized to each upstream's limit; the
production design closes the freshness gap with a change feed — webhook,
CDC, or poller — that invalidates the cache and fires
`notifications/resources/updated` to subscribers, plus single-flight
coalescing, stale-while-revalidate, negative caching, and per-tenant
budget fairness. Say the quiet part: the cache is easy, invalidation is
the system, and a dropped change event shows up as stale context inside
the model.
