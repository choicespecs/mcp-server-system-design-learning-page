---
navLabel: "Sessions & Scaling"
title: Sessions & Scaling — Resumable Streams Across a Fleet
teaser: A remote MCP session is a long-lived SSE stream plus a little state, pinned to one node. How do you run thousands of them across an autoscaling fleet so a deploy, a crash, or a flaky network doesn't lose notifications?
category: scaling
order: 4
techChoices: ["Mcp-Session-Id routing", "Shared session store (Redis)", "Pub/sub notification bus", "SSE event ids + Last-Event-ID", "Capped per-stream event log (Redis Streams)", "Owner-node failover", "Slow-consumer backpressure"]
---

## Overview

A remote MCP session is small in data but awkward in shape: a few hundred
bytes of negotiated state (protocol version, capabilities, resource
subscriptions, a progress-token map) plus **one long-lived SSE
connection** the server pushes notifications down. The SSE socket is
physically held by exactly one process. That single fact drives the whole
subsystem:

- The state can't live only in that process's memory, or no other node
  can serve the session and a restart drops it.
- A notification generated on *any* node (a resource changed, a tool on
  another node finished) has to reach *the* node holding that session's
  socket.
- The socket *will* break — proxy idle timeouts, deploys, laptop sleep,
  mobile network flaps — and reconnecting must not lose or duplicate the
  events that happened while it was down.

So the design is: **stateless request handling + externalized session
state + a routing/fan-out path for server-initiated messages + a resumable
event log per stream.** The interview signal is recognizing that "scale
the MCP server" is really "scale a lot of resumable server-push
connections," a problem shaped like a chat backend, not like a REST API.

## What "Sessions & Scaling" Has To Do

- **Create / resume / end** sessions: `initialize` mints an
  `Mcp-Session-Id`; `DELETE /mcp` (or TTL expiry) ends one.
- **Route** each request to a node that can serve it — any node for a
  stateless `POST`, the *owner* node for anything touching the live
  stream.
- **Externalize** session state so any node can rehydrate it.
- **Fan out** server-initiated notifications and requests to the owner
  node regardless of where they originated.
- **Persist** a short, capped history of each stream's events so a
  reconnect can replay the gap.
- **Survive** node loss: when an owner dies, clients reconnect elsewhere
  and resume with no lost events.
- **Protect** the server from a client that can't drain its stream.

Naive framings to reject:

- **"Sticky sessions and we're done."** — Stickiness pins the *stream*,
  but a deploy still kills every session on a node unless the state is
  external and the stream is resumable.
- **"Broadcast notifications to all nodes."** — Works at ten nodes, melts
  at a thousand; you want a targeted channel per session.
- **"SSE reconnect handles it."** — Reconnect re-opens the socket;
  without a server-side event log there's nothing to replay, so every
  notification sent during the outage is simply gone.

```
initialize ──▶ Mcp-Session-Id + session:{id} in store
POST (stateless) ──▶ any node          stream/notify ──▶ owner node (via store + bus)
socket drops ──▶ reconnect w/ Last-Event-ID ──▶ replay event log ──▶ attach live tail
```

## API Design

The protocol surface is thin; the mechanism is in the headers.

```
# create
POST /mcp   { … "method":"initialize" … }
  <- 200, Mcp-Session-Id: 3f9c-…            # client stores and echoes this

# every subsequent request
POST /mcp
  Mcp-Session-Id: 3f9c-…
  MCP-Protocol-Version: 2025-06-18

# open the server->client stream
GET /mcp
  Mcp-Session-Id: 3f9c-…
  Accept: text/event-stream
  <- stream of:  id: 1487\n data: {"jsonrpc":"2.0","method":"notifications/progress",…}\n\n

# resume after a drop
GET /mcp
  Mcp-Session-Id: 3f9c-…
  Last-Event-ID: 1487                       # "I have through 1487, send 1488+"

# end
DELETE /mcp   Mcp-Session-Id: 3f9c-…       # server tears down state + event log
```

If the server can't resume a session (event log expired, unknown id), it
replies `404`; the client must start over with a fresh `initialize`. That
"resume may fail, then re-init" path is part of the contract, not an edge
case.

## State / Storage

```
# session record — Redis, TTL ~30 min refreshed per request
session:{id} = {
  protocol_version, client_caps, server_caps,
  subscriptions: [ "db://orders/8821", … ],
  progress_tokens: { "p-91f2": {request_id:7} },
  owner_node:  "node-7",        # who holds the live SSE socket right now
  event_seq:   1487,            # last event id issued for this stream
  last_seen_at, created_at
}

# per-stream event log — capped Redis Stream, retention ~15 min or ~10k entries
stream:{id} = [ {id:1486, data:"{…}"}, {id:1487, data:"{…}"} , … ]

# fan-out — pub/sub channel per session
channel "notify:{id}"   # owner node subscribes; publishers post serialized events
```

Sizing: sessions are hundreds of bytes; event logs are the memory cost,
which is why they're capped by both count and age. A million idle sessions
is a few GB of Redis, not a scaling wall — the connections are the
constraint, and those are spread across the node fleet.

## Basic Approach — One Node, In-Memory Session Map

### How it works

A single server process keeps `Map<sessionId, { caps, subscriptions,
sseResponse }>`. The `sseResponse` is the actual HTTP response object, so
pushing a notification is `map.get(id).sseResponse.write(event)`.
Everything is local and synchronous.

```
initialize ──▶ map.set(id, {…, sseResponse})
notify ──▶ map.get(id).sseResponse.write("id: n\ndata: …\n\n")
```

### Tradeoffs

- **Pro**: Zero coordination; the simplest thing that supports remote
  clients at all.
- **Pro**: Notifications are a direct in-process write — no bus, no
  lookup.
- **Con**: One node = one failure domain. A restart or deploy drops
  *every* session with no resume.
- **Con**: Can't scale past one box; the SSE connection ceiling is the
  product ceiling.
- **Con**: No event history, so even a brief network blip loses
  notifications.

## Scaled Approach — Externalized State, Session Routing & a Notification Bus

### How it works

**State goes to Redis.** `session:{id}` holds the negotiated caps,
subscriptions, and `owner_node`. Nodes are now interchangeable: a
stateless `POST` (a `tools/call`, a `resources/read`) can be handled by
any node, which loads the session record, does the work, and replies.

**The stream picks an owner.** When a client opens `GET /mcp`, the node
that accepts it writes itself as `owner_node` and registers on a pub/sub
channel `notify:{id}`. That node now holds the socket.

**Notifications fan out through the bus.** A `notifications/progress` from
a tool running on node 3, or a `resources/updated` computed on node 5, is
serialized and `PUBLISH`ed to `notify:{id}`. The owner node — wherever it
is — receives it and writes it to the SSE socket. No broadcast; each
session has its own channel.

**Routing.** An edge/session-router uses `Mcp-Session-Id` to send
stream-affecting traffic to `owner_node`; a short-lived local cache of
`id → owner_node` keeps the store lookup off the hot path.

```
POST tools/call ──▶ any node ──▶ load session:{id} ──▶ run ──▶ reply
GET /mcp ──▶ node-7 claims owner_node=node-7, subscribes notify:{id}
progress on node-3 ──▶ PUBLISH notify:{id} ──▶ node-7 ──▶ SSE write
```

### Tradeoffs

- **Pro**: Request capacity scales horizontally; sessions survive any
  single node handling a `POST`.
- **Pro**: Per-session channels keep fan-out cheap at fleet scale.
- **Pro**: A node can be drained of `POST` traffic instantly (it holds no
  authoritative state).
- **Con**: The live SSE socket is still pinned to `owner_node`; losing
  that node still breaks those streams.
- **Con**: Still no event log — a reconnect after the socket drops can't
  fill the gap.
- **Con**: Two more dependencies on the hot path (store + bus) and their
  failure modes.

## Advanced Approach — Resumable Streams, Owner Failover & Backpressure

### How it works

**Per-stream event log.** Every event written to a session's SSE stream is
*first* appended to `stream:{id}` (a capped Redis Stream) with `id =`
monotonic sequence from `session.event_seq`, *then* written to the socket.
The log is retained for a short window (minutes / ~10k events).

**Resume.** On reconnect the client sends `Last-Event-ID: 1487`. The
resume handler reads `stream:{id}` for entries `> 1487`, writes them to
the new socket in order, then attaches the live tail. The client dedupes
on `id` for the one event that might straddle the cut. Gap filled, no
duplicates that matter.

**Owner failover.** When `owner_node` dies, its sockets drop; every
affected client reconnects (SSE auto-reconnects) to some other node via
the load balancer. The new node claims `owner_node`, subscribes
`notify:{id}`, and runs the same resume-from-`Last-Event-ID` path. A node
loss becomes a few seconds of reconnection, not lost sessions — provided
the event log outlives the outage.

**Backpressure.** The server tracks how much unflushed data is queued for
each socket. If a client stops draining (dead tab, wedged proxy) and its
backlog crosses a limit, the server closes that stream. The client will
reconnect and resume from the log when it recovers; meanwhile the node
reclaims the memory. Deploys stagger stream termination (and clients add
reconnect jitter) so a rollout doesn't produce a synchronized reconnect
storm.

```
event ──▶ XADD stream:{id} (id=seq++) ──▶ SSE write
reconnect Last-Event-ID=1487 ──▶ replay stream:{id} > 1487 ──▶ attach tail
owner dies ──▶ clients reconnect ──▶ new owner ──▶ resume each from log
socket backlog > limit ──▶ drop stream ──▶ client resumes later
```

### Tradeoffs

- **Pro**: Deploys, autoscaling, and node crashes are non-events for the
  client — worst case a sub-second gap it replays through.
- **Pro**: Slow/dead clients are shed without leaking node memory, and
  can still come back cleanly.
- **Pro**: The event log doubles as an audit trail of what the client was
  actually sent.
- **Con**: Every outbound event now costs a durable append before the
  write — latency and Redis throughput both go up.
- **Con**: Retention is a real tradeoff: too short and a laptop that
  slept through lunch can't resume; too long and the memory adds up
  across a million sessions.
- **Con**: Exactly-once feels within reach but isn't — the client still
  must dedupe on event id, and callers must not treat "no notification
  yet" as "it didn't happen."

## Tech Choices

- **`Mcp-Session-Id` routing** — the opaque session handle doubles as the
  fleet routing key; stream traffic goes to `owner_node`, stateless
  `POST`s go anywhere.
- **Shared session store (Redis)** — authoritative session state
  (caps, subscriptions, owner, `event_seq`) with a refreshed TTL, so
  nodes hold no durable state.
- **Pub/sub notification bus** — one channel per session; a notification
  from any node reaches the owner without broadcasting.
- **SSE event ids + `Last-Event-ID`** — standard SSE resumption: every
  event carries a monotonic id, the client replays from the last it saw.
- **Capped per-stream event log (Redis Streams)** — bounded by count and
  age; the thing that makes reconnect a *gap replay* instead of a data
  loss.
- **Owner-node failover** — SSE auto-reconnect + a new node claiming
  ownership + resume-from-log turns node loss into a brief reconnect.
- **Slow-consumer backpressure** — per-socket backlog limits; a client
  that won't drain is dropped and resumes later from the log.

## How to Vocalize This in an Interview

Say what a session physically is: "a few hundred bytes of negotiated
state plus one long-lived SSE socket held by exactly one process — so
scaling this is scaling resumable server-push connections, closer to a
chat backend than a REST service." Walk the escalation: one node with an
in-memory map supports remote clients but drops every session on a deploy;
the scaled version externalizes state to Redis, lets any node serve a
stateless `POST`, elects an owner node per stream, and fans notifications
out on a per-session pub/sub channel; the production version adds a capped
per-stream event log so `Last-Event-ID` reconnects replay the gap, which
in turn makes owner-node failover a few seconds of reconnection rather
than lost sessions. Volunteer the two hard parts: event-log retention
sizing, and that this is still at-least-once — the client dedupes on event
id and must never read "no notification yet" as "didn't happen."
