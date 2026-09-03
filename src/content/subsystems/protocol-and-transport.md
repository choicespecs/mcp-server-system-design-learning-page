---
navLabel: "Protocol & Transport"
title: The Protocol & Transport Layer — JSON-RPC over stdio and Streamable HTTP
teaser: A client and server need a shared envelope for requests, responses, and notifications, a way to open a session and agree on what each side can do, and a channel the server can push on — how does that work over a local pipe and over HTTP?
category: data-flow
order: 1
techChoices: ["JSON-RPC 2.0", "stdio transport", "Streamable HTTP transport", "Server-Sent Events (SSE)", "initialize / capability negotiation", "Mcp-Session-Id", "MCP-Protocol-Version header"]
---

## Overview

MCP is **JSON-RPC 2.0 with a lifecycle and a capability handshake on
top.** Every message is one of three shapes: a **request** (has an `id`,
expects a response), a **response** (carries the same `id`, holds `result`
or `error`), or a **notification** (no `id`, no reply). That is the entire
wire vocabulary. Everything else in the protocol — tools, resources,
prompts, progress, cancellation — is a set of agreed method names carried
inside that envelope.

Two things make it more than "JSON-RPC over a socket":

1. **A session lifecycle.** The first request must be `initialize`. The
   client offers a protocol version and its capabilities; the server
   answers with the version it will actually use and its own
   capabilities. Only after the client sends `notifications/initialized`
   is the session live.
2. **A bidirectional channel.** The server must be able to send
   notifications (a resource changed, progress on a long call) and even
   requests (ask the client to sample the model) *without* being polled.
   The transport has to provide a server-to-client path, not just
   request/response.

The interview signal is separating **the protocol** (message shapes,
lifecycle, method names — identical everywhere) from **the transport**
(how bytes move — stdio for a local subprocess, Streamable HTTP for a
remote service). A remote MCP server is a normal HTTP service whose body
format happens to be JSON-RPC.

## What "Speak the Protocol" Has To Do

Given a connected client, the transport + protocol layer must:

- **Frame messages** so both sides can find message boundaries in a byte
  stream.
- **Run the `initialize` handshake** — version negotiation, capability
  exchange, `serverInfo` — and reject any other request before it
  completes.
- **Correlate** responses to requests by `id`, allowing them to come back
  out of order and concurrently.
- **Carry server-initiated messages** — notifications and requests — on a
  channel the client is listening to.
- **Enforce the capability contract**: never send a message the other
  side didn't say it supports.
- **Handle teardown** cleanly (client disconnect, `close`, process exit)
  and, for HTTP, expose an explicit session end.

Naive framings to reject out loud:

- **"It's REST."** — There are no resource-oriented URLs or verbs; there's
  one endpoint and a method name in the body. Modeling `tools/call` as
  `POST /tools/{name}` throws away batching, notifications, and the shared
  `id` space.
- **"The server just answers requests."** — Then resource subscriptions
  and progress updates are impossible; the server *must* be able to
  initiate.
- **"Long-poll for server messages."** — Works, but SSE already
  standardizes this with event ids and reconnection semantics; reinventing
  it is wasted complexity.

```
initialize  ──▶  version + capability negotiation  ──▶  initialized (notification)
   then: requests/responses (by id)  +  server notifications & requests (any time)
```

## API Design

There is one logical endpoint. Over **Streamable HTTP** it's a single URL
that accepts `POST` (client→server messages) and `GET` (open the
server→client SSE stream):

```
POST /mcp
  Headers:
    Authorization: Bearer <access-token>
    MCP-Protocol-Version: 2025-06-18          # after initialize
    Mcp-Session-Id: 3f9c...                   # after initialize
  Body (a JSON-RPC request):
    { "jsonrpc": "2.0", "id": 1, "method": "initialize",
      "params": {
        "protocolVersion": "2025-06-18",
        "capabilities": { "roots": {"listChanged": true}, "sampling": {} },
        "clientInfo": { "name": "acme-ide", "version": "4.2.0" }
      } }
  Response (inline JSON, or SSE if the server streams this one):
    { "jsonrpc": "2.0", "id": 1, "result": {
        "protocolVersion": "2025-06-18",
        "capabilities": {
          "tools": {"listChanged": true},
          "resources": {"subscribe": true, "listChanged": true},
          "prompts": {"listChanged": true},
          "logging": {}
        },
        "serverInfo": { "name": "acme-mcp", "version": "1.7.0" }
    } }

POST /mcp   { "jsonrpc":"2.0", "method":"notifications/initialized" }   # no id, 202 Accepted
GET  /mcp   Accept: text/event-stream        # opens the server→client stream
DELETE /mcp Mcp-Session-Id: 3f9c...           # explicitly end the session
```

Notes that carry weight: the response to a `POST` can be **either** a
single JSON object **or** an SSE stream — the server decides per request
whether it needs to stream progress. Notifications `POST`ed by the client
get `202 Accepted` with no body. A request `id` is unique within the
session and never reused.

## State / Storage

stdio needs no storage. Remote needs a small **session record**, created
on `initialize`:

```
session:{id} = {
  id:                "3f9c...",            // also the Mcp-Session-Id header
  protocol_version:  "2025-06-18",
  client_info:       { name, version },
  client_caps:       { roots, sampling, elicitation },
  server_caps:       { tools, resources, prompts, logging },
  created_at, last_seen_at,
  owner_node:        "node-7",             // who currently holds the SSE stream
  event_seq:         1421,                 // last SSE event id issued (see Sessions & Scaling)
}
TTL: idle timeout (e.g. 30 min) refreshed on every request
```

It's a few hundred bytes. The point isn't the size — it's that a remote
server has *per-connection* state (negotiated version, capabilities,
subscriptions) that has to live somewhere both reachable and
node-independent.

## Basic Approach — One stdio Process, One Read Loop

### How it works

The client spawns the server as a child process. Messages are
**newline-delimited JSON** on stdin/stdout; stderr is for logs. The server
runs a loop: read a line, parse it, look up the method, call the handler,
write one response line. `initialize` is just the first method the loop
sees.

```
client.stdin  ──▶  read line ──▶ parse JSON-RPC ──▶ handler ──▶ write line ──▶ client.stdout
```

### Tradeoffs

- **Pro**: Almost no infrastructure — no ports, no auth, no session
  store. The OS process boundary *is* the session and the isolation.
- **Pro**: One client, one server, one lifetime; teardown is "the process
  exits."
- **Con**: Local only. There's no story for "a hosted server many users
  connect to."
- **Con**: A synchronous loop serializes requests; one slow handler
  blocks the pipe unless you add your own concurrency.
- **Con**: No standard auth, no multiplexing, no resumability — all of
  which you need the moment it's remote.

## Scaled Approach — Streamable HTTP with a Session Id and an SSE Stream

### How it works

Expose one HTTPS endpoint. The client `POST`s each JSON-RPC message; the
server replies inline for cheap calls or upgrades that response to an
**SSE stream** when it wants to send progress then the result. Separately,
the client holds a `GET /mcp` open as a **server→client SSE stream** for
notifications and server-initiated requests.

`initialize` mints an **`Mcp-Session-Id`**, returned as a response header
and echoed by the client on every subsequent request. That id is what lets
a fleet of stateless nodes route a session's traffic to the node holding
its stream (see Sessions & Scaling). Each SSE event gets a monotonic
`id:` so a dropped stream can be resumed.

Concurrency is natural here: each `POST` is an independent HTTP request
handled on its own worker; responses carry their JSON-RPC `id`, so the
client demultiplexes replies that arrive in any order.

```
POST /mcp (msg) ──▶ node ──▶ inline JSON  |  SSE: progress… → result
GET  /mcp ───────▶ node ──▶ SSE: notifications/*, server→client requests
initialize ──▶ Set Mcp-Session-Id ──▶ client echoes it on every later call
```

### Tradeoffs

- **Pro**: It's ordinary HTTP — load balancers, TLS, `Authorization`
  headers, WAFs, and observability all work unmodified.
- **Pro**: One endpoint, two directions; SSE gives event ids and browser
  auto-reconnect for free.
- **Pro**: Per-request workers give real concurrency without the server
  writing its own scheduler.
- **Con**: The `GET` SSE stream is a long-lived connection pinned to one
  node — now you have sticky routing and a resumable-stream problem.
- **Con**: Per-connection state (caps, subscriptions) must move to a
  shared store so any node can serve the session.
- **Con**: SSE is one-way; the client→server direction is still separate
  `POST`s, so you're running two channels, not one socket.

## Advanced Approach — Version Negotiation, Capability Gating & Legacy Transport

### How it works

**Version negotiation.** The client sends its best `protocolVersion` in
`initialize`. If the server knows it, it echoes it; if not, it replies
with the newest version *it* supports, and the client either continues on
that or disconnects. After `initialize`, every HTTP request carries
`MCP-Protocol-Version:` so a node that didn't see the handshake still
knows how to parse.

**Capability gating.** The negotiated capability sets are a contract
enforced on both directions. The server rejects `sampling/createMessage`
toward a client that didn't advertise `sampling`; the client won't call
`resources/subscribe` unless the server advertised `resources.subscribe`.
Sub-capabilities like `listChanged` are negotiated the same way, so a
server never emits a `list_changed` notification nobody is listening for.

**Legacy transport.** Older clients speak the previous **HTTP+SSE**
transport (a separate SSE endpoint plus a POST-back URL). A thin shim
terminates that shape and adapts it onto the same internal handlers, so a
single deployment serves both old and new clients during the migration
window.

```
initialize(pv=X) ──▶ server supports X?  yes → use X   no → offer newest Y
every later HTTP request ──▶ MCP-Protocol-Version: <negotiated>
outbound message ──▶ assert peer advertised this capability ──▶ send | drop
legacy client ──▶ HTTP+SSE shim ──▶ same handlers
```

### Tradeoffs

- **Pro**: New protocol revisions ship without breaking existing clients;
  the handshake is the compatibility seam.
- **Pro**: Capability gating turns "unsupported message" from a runtime
  surprise into an impossible state.
- **Con**: Every node must carry a table of supported versions and the
  per-version quirks — real code, indefinitely.
- **Con**: The legacy shim is a second transport implementation with its
  own bugs and its own end-of-life to manage.

## Tech Choices

- **JSON-RPC 2.0** — the message envelope: `id`-correlated
  request/response plus id-less notifications, with a standard `error`
  object (`code`, `message`, `data`). Chosen because it's minimal,
  bidirectional, and language-agnostic.
- **stdio transport** — newline-delimited JSON on a child process's
  stdin/stdout; the default for local, single-user servers where the OS
  process is the trust and lifetime boundary.
- **Streamable HTTP transport** — one endpoint, `POST` for client→server,
  optional SSE upgrade on the response, and a `GET` SSE stream for
  server→client; the transport for remote servers.
- **Server-Sent Events** — the server→client channel: text stream of
  `id:` / `data:` events with built-in reconnection and a
  `Last-Event-ID` request header for resume.
- **`initialize` / capability negotiation** — the mandatory first
  exchange that pins the protocol version and the mutually supported
  feature set for the session.
- **`Mcp-Session-Id`** — opaque server-issued session handle in a header;
  the routing key for a multi-node deployment and the id of the session
  record.
- **`MCP-Protocol-Version` header** — sent on every post-handshake HTTP
  request so any node can parse the message with the right version rules.

## How to Vocalize This in an Interview

Lead with the shape: "MCP is JSON-RPC 2.0 — requests with an id,
responses with the same id, id-less notifications — plus a mandatory
`initialize` handshake that negotiates protocol version and capabilities."
Then separate protocol from transport: "the messages are identical
everywhere; the transport is stdio for a local subprocess or Streamable
HTTP for a remote service." Walk the escalation: a stdio read loop is
perfect locally and useless remotely; the remote design is one HTTPS
endpoint with `POST` for inbound, an SSE upgrade for streamed results, and
a long-lived `GET` SSE stream for server-initiated messages, all keyed by
an `Mcp-Session-Id`. The failure-mode detail worth volunteering is that
the SSE stream is pinned to a node and must be resumable from
`Last-Event-ID` — which is the hand-off into session management and
scaling.
