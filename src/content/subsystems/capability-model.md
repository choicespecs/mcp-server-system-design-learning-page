---
navLabel: "Capability Model"
title: Tools, Resources & Prompts — The Capability Model
teaser: An MCP server exposes exactly three kinds of thing — tools the model can call, resources it can read, and prompt templates it can fill. How are they described, discovered, versioned, and kept in sync with a client that caches them?
category: data-flow
order: 2
techChoices: ["JSON Schema (inputSchema / outputSchema)", "Tool annotations", "RFC 6570 URI templates", "Cursor pagination", "listChanged notifications", "resources/subscribe", "structuredContent + isError"]
---

## Overview

An MCP server's entire surface area is **three primitives**:

- **Tools** — named, typed *actions* the model can invoke. Each has an
  `inputSchema` (JSON Schema), an optional `outputSchema`, a description
  written for a model to read, and annotations (`readOnlyHint`,
  `destructiveHint`, `idempotentHint`). Model-controlled: the LLM decides
  when to call one.
- **Resources** — named, addressable *data* the client can read by URI
  (`file:///…`, `db://orders/8821`, `github://repo/issues`). Read-only
  from the protocol's view; may be listed directly or generated from
  **URI templates**. Application-controlled: the host decides what to pull
  into context.
- **Prompts** — parameterized *message templates* the user can invoke
  (slash commands, menu items). `prompts/get` returns a ready-to-send
  message list. User-controlled.

The design question is not "what are the three types" — it's how the
server **describes** them precisely enough that a model can use them
blind, how a client **discovers** them at scale (pagination, caching),
and how the two stay **consistent** when the set changes (`listChanged`,
subscriptions). Getting a candidate to say "the description and schema are
the API contract, and the consumer is an LLM" is the signal.

## What "The Capability Model" Has To Do

- **Describe** each capability: machine-checkable schema + human/model
  readable text + behavioral annotations.
- **List** capabilities with stable **cursor pagination**, since a large
  server may expose hundreds of tools and thousands of resource
  templates.
- **Validate** `tools/call` arguments against `inputSchema` *before* any
  handler runs, and return a **structured** result (`content` blocks,
  optional `structuredContent`, `isError`) rather than a bare string.
- **Resolve** resource URIs — both concrete (`resources/list` +
  `resources/read`) and templated (`resources/templates/list` with
  RFC 6570 expansion).
- **Notify** on change: emit `notifications/tools/list_changed` (and the
  resources/prompts equivalents) when the visible set changes, and
  `notifications/resources/updated` for a subscribed URI.
- **Scope** the visible set to the caller — a tenant and a token's scopes
  may hide or reveal tools.

Naive framings to reject:

- **"Just return a list of function names."** — A name with no schema
  forces the model to guess argument shapes; validation then happens
  inside the handler as ad-hoc `if` checks.
- **"The client can re-list every call."** — Wasteful; `tools/list` is
  the hot read path. It must be cacheable, which means it needs a version
  and a change signal.
- **"Errors are exceptions."** — A tool that throws returns a JSON-RPC
  *protocol* error, which tells the model "the call was malformed," not
  "the call ran and the record wasn't found." Those are different and the
  model must be able to tell them apart.

```
tools/list (paged) ──▶ client caches ──▶ tools/call(name,args)
   args ✔ inputSchema ──▶ handler ──▶ { content:[…], structuredContent:{…}, isError:false }
   set changes ──▶ notifications/tools/list_changed ──▶ client re-lists
```

## API Design

```
tools/list        params: { cursor?: string }
  -> { tools: [ {
         name: "create_issue",
         title: "Create a GitHub issue",
         description: "Opens a new issue in the given repo. Use when the user asks to file a bug or task.",
         inputSchema:  { type:"object", required:["repo","title"],
                         properties:{ repo:{type:"string"}, title:{type:"string"}, body:{type:"string"} } },
         outputSchema: { type:"object", properties:{ number:{type:"integer"}, url:{type:"string"} } },
         annotations:  { readOnlyHint:false, destructiveHint:false, idempotentHint:false }
       } ],
       nextCursor?: "eyJ2IjoiMTciLCJvIjo1MH0" }

tools/call        params: { name:"create_issue", arguments:{ repo:"acme/api", title:"Timeouts on /orders" } }
  -> { content: [ { type:"text", text:"Created issue #4127" } ],
       structuredContent: { number:4127, url:"https://github.com/acme/api/issues/4127" },
       isError: false }
  -> { content: [ { type:"text", text:"repo 'acme/api' not found or not visible to this token" } ],
       isError: true }                       // the call ran; the outcome was an error

resources/list             -> { resources:[ {uri, name, mimeType, size?} ], nextCursor? }
resources/templates/list   -> { resourceTemplates:[ {uriTemplate:"db://orders/{orderId}", name, mimeType} ] }
resources/read   { uri:"db://orders/8821" } -> { contents:[ {uri, mimeType, text | blob(base64)} ] }
resources/subscribe   { uri:"db://orders/8821" }      -> {}
prompts/list                -> { prompts:[ {name, description, arguments:[{name,required}]} ], nextCursor? }
prompts/get   { name:"triage", arguments:{ severity:"high" } }
  -> { messages:[ {role:"user", content:{type:"text", text:"Triage the following high-severity report…"}} ] }

notifications/tools/list_changed          (server -> client, no id)
notifications/resources/updated  { uri:"db://orders/8821" }
```

The `isError` boolean is the load-bearing detail: **tool execution errors
are returned as normal results with `isError: true`**, so the model sees
them and can react. Only malformed calls (unknown tool, schema violation
the server chooses to reject at the protocol layer) become JSON-RPC
errors.

## State / Storage

The **capability registry** — the source of truth for the surface:

```
capability {
  kind:          "tool" | "resource_template" | "prompt",
  name:          "create_issue",
  version:       "1.7.0",
  input_schema:  { ... },          // JSON Schema, validated at registration
  output_schema: { ... },
  annotations:   { readOnlyHint, destructiveHint, idempotentHint, openWorldHint },
  handler_ref:   "github.createIssue",
  visibility:    { tenants: ["*"], required_scopes: ["issues:write"] },
}

registry_snapshot {
  digest:        "sha256:…",       // hash of the full visible set for a (tenant, scopes) tuple
  built_at, release,
}
```

`digest` is the version token: it's the `ETag` for `tools/list`, the seed
for the pagination cursor, and what a `list_changed` notification tells
the client has moved.

## Basic Approach — A Hardcoded List and a Name Switch

### How it works

`tools/list` returns an array literal. `tools/call` is a `switch` on
`params.name` that calls a function and returns its string. No schema
validation; the handler inspects `arguments` itself. Resources, if any,
are a second hardcoded list.

```
tools/list ──▶ return [ {name:"a",...}, {name:"b",...} ]
tools/call ──▶ switch(name){ case "a": return doA(args); }
```

### Tradeoffs

- **Pro**: Trivial for a server with five tools and one consumer. The
  code *is* the spec.
- **Con**: No schema means the model guesses argument shapes and the
  handler is littered with `if (!args.repo) …`.
- **Con**: No version, so the client can't safely cache `tools/list`; it
  re-fetches or goes stale.
- **Con**: No pagination — fine at 5 tools, broken at 500.
- **Con**: Errors thrown from handlers surface as protocol errors, so the
  model can't distinguish "bad call" from "ran, and failed."

## Scaled Approach — A Typed Registry with Validation and Structured Results

### How it works

Every capability is **registered** as data: name, `inputSchema`,
`outputSchema`, annotations, handler reference. At registration the
schemas themselves are validated, so a malformed tool never ships.

`tools/list` walks the registry with a **cursor**; each page is
`{ tools, nextCursor }`. `tools/call` runs the arguments through a JSON
Schema validator; a violation returns `{ isError: true, content:[…] }`
with a message naming the offending field, and no handler runs. On
success the handler's return is normalized into `content` blocks plus
`structuredContent` matching `outputSchema`.

Resources get a provider interface: `resources/list` for concrete URIs,
`resources/templates/list` for **RFC 6570** templates like
`db://orders/{orderId}`, and `resources/read` resolving a URI to `text`
or base64 `blob` contents.

```
register(tool) ──▶ validate schema ──▶ registry[name] = entry
tools/list(cursor) ──▶ page of entries + nextCursor
tools/call(name,args) ──▶ validate(args, entry.inputSchema)
   ok  ──▶ handler ──▶ { content, structuredContent, isError:false }
   bad ──▶ { content:[{type:"text",text:"arguments.repo is required"}], isError:true }
```

### Tradeoffs

- **Pro**: The schema is a real contract — the model gets exact argument
  shapes, and validation is one place, not every handler.
- **Pro**: `outputSchema` + `structuredContent` lets the client parse
  results instead of scraping text.
- **Pro**: Cursor pagination scales to a large surface.
- **Con**: Schemas are now an artifact to author, review, and keep
  aligned with the handler's real behavior — drift is a live bug class.
- **Con**: Still one static set for everyone; per-tenant or per-scope
  visibility isn't modeled yet.

## Advanced Approach — Per-Caller Sets, Change Notifications & Subscriptions

### How it works

**Per-caller visibility.** The registry is filtered by tenant and by the
access token's scopes before it's served, so `tools/list` returns
`issues:write` tools only to a token that holds that scope. The visible
set for a `(tenant, scopes, release)` tuple is hashed into a **`digest`**.

**Cacheable lists.** `tools/list` responses are cached keyed by `digest`.
The pagination **cursor is an opaque signed token** encoding `digest +
offset`, so a client paging through the list gets a consistent walk even
if a deploy changes the registry mid-walk (the old digest's pages are
still served until the walk ends).

**Change notifications.** A deploy, or a per-tenant feature toggle, that
changes the visible set bumps the `digest` and emits
`notifications/tools/list_changed`. The client drops its cache and
re-lists. Same pattern for resources and prompts.

**Resource subscriptions.** `resources/subscribe` records interest in a
URI in the session. An upstream **change feed** (a webhook, a DB logical
replication stream, a poll) maps a change to the affected URIs, emits
`notifications/resources/updated`, and invalidates the cached
`resources/read` (see Upstream & Caching).

```
tools/list ──▶ filter by (tenant, scopes) ──▶ digest ──▶ cache[digest]
cursor = sign({digest, offset})
registry change ──▶ new digest ──▶ notifications/tools/list_changed ──▶ client re-lists
upstream change ──▶ affected URIs ──▶ notifications/resources/updated + cache bust
```

### Tradeoffs

- **Pro**: One deployment serves many tenants with different surfaces;
  the model only ever sees tools the caller may actually use.
- **Pro**: `digest`-keyed caching makes `tools/list` effectively free on
  the steady state.
- **Pro**: Subscriptions turn the client from a poller into a
  push-consumer for data that changes.
- **Con**: `list_changed` plus client re-list is a thundering-herd risk
  on a big deploy — needs jitter and per-tenant staggering.
- **Con**: A subscription is a promise the server now has to keep;
  building a reliable change feed for every upstream is the hard part,
  and a missed event shows up as stale context in the model.
- **Con**: Opaque signed cursors need a key and a rotation story.

## Tech Choices

- **JSON Schema** — `inputSchema` and `outputSchema` for every tool; the
  argument contract the model codes against and the server validates.
- **Tool annotations** — `readOnlyHint`, `destructiveHint`,
  `idempotentHint`, `openWorldHint`: advisory metadata the host uses to
  decide whether to auto-run a tool or ask the user first.
- **RFC 6570 URI templates** — `db://orders/{orderId}` style templates
  from `resources/templates/list`, expanded by the client to concrete
  URIs for `resources/read`.
- **Cursor pagination** — `{ items, nextCursor }` with an opaque cursor;
  the only listing contract, so a large capability surface streams to the
  client in bounded pages.
- **`listChanged` notifications** — per-primitive change signals
  (`notifications/tools/list_changed`, …) that let the client cache the
  list and refresh only when told.
- **`resources/subscribe` + `notifications/resources/updated`** — a
  per-URI push channel so subscribed context stays fresh without polling.
- **`structuredContent` + `isError`** — results are typed content blocks
  plus optional structured data, and tool-level failures ride back as
  `isError: true` results the model can see, distinct from protocol
  errors.

## How to Vocalize This in an Interview

Open with the three primitives and *who controls each*: "tools are
model-controlled actions, resources are app-controlled data addressed by
URI, prompts are user-controlled templates." Stress that the description
and JSON Schema are the API contract and the consumer is an LLM, so they
have to be precise. Walk the escalation: a hardcoded list and a name
`switch` is fine for five tools; the real design is a typed registry that
validates arguments against `inputSchema` before dispatch and returns
structured content with an explicit `isError`; and at scale the set is
filtered per tenant and per token scope, hashed into a digest that keys a
cache and seeds an opaque pagination cursor, with `list_changed`
notifications and resource subscriptions keeping a caching client in
sync. Call out the `isError`-vs-protocol-error distinction unprompted —
it's the detail that shows you've thought about the model as the caller.
