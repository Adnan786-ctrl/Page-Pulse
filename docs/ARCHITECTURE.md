# Page Pulse at Scale — Architecture for 10,000 audits/day, 500 concurrent burst, SLA-backed

**Task B — Digital Heroes SDE qualification kit**

Task A's service is correct but single-instance: one Node process, in-memory
cache, in-memory rate limiter, and audits handled inline on the request
thread. That's the right amount of engineering for a demo. It falls over
almost immediately at this scale, for three concrete reasons:

1. A single Node process has a small number of usable cores. 500 concurrent
   in-flight audits will queue behind `MAX_CONCURRENT_AUDITS`, and every
   queued request eats into the response-time SLA before the outbound
   fetch has even started.
2. In-memory cache and rate-limit state don't survive a restart and can't be
   shared across instances — so the moment we run more than one instance
   (which we have to, to handle the burst), two instances can't agree on
   "have we audited this URL recently" or "has this client hit their quota."
3. There's no backpressure mechanism between "requests arriving" and "audits
   being processed." Task A's `CapacityError` is a blunt instrument — it
   protects the process from falling over, but it doesn't smooth a burst
   into sustainable throughput.

The design below fixes all three by splitting the system into a stateless
API tier and a separately-scaled worker tier, connected by a durable queue,
with shared state moved into managed services instead of process memory.

## 1. Architecture overview

**Components:**

- **API tier** — stateless Node/Express instances (Task A's code, with the
  inline `auditUrl()` call replaced by "enqueue and wait"). Horizontally
  autoscaled. Owns request validation, SSRF checks, cache lookups, and
  rate limiting.
- **Shared cache + rate limiter — Redis (managed, e.g. ElastiCache/Memorystore)**.
  Replaces Task A's in-memory `Map`s so every API instance and every worker
  sees the same state.
- **Job queue — BullMQ on the same Redis cluster** (a separate logical DB/
  keyspace from the cache). Decouples "a request arrived" from "an audit
  ran."
- **Worker tier** — a separate fleet of Node processes that pull jobs off
  the queue, run `auditUrl()` under a bounded per-fleet concurrency limit,
  write the result to cache, and persist it to the datastore. Scaled
  independently of the API tier, based on queue depth.
- **Durable store — Postgres (managed, e.g. RDS/Cloud SQL)**. Every
  completed audit is written here, not just cached. This is what makes
  audit history and analytics ("which domains are failing," "p95 by hour")
  possible after cache entries expire.
- **Observability stack** — structured logs shipped to a log aggregator,
  metrics scraped/pushed to a metrics backend, traces via OpenTelemetry.
  Detailed in §4.

**Data flow for `POST /audit`:**

1. Request hits the load balancer, gets routed to any API instance (they're
   interchangeable — no session affinity needed).
2. API instance validates the URL (same SSRF checks as Task A) and checks
   Redis for a cached result. Cache hit → return immediately, done.
3. Cache miss → API instance checks a Redis lock key for that URL
   (`lock:audit:<url>`, `SET NX PX 10000`). If another request is already
   auditing this exact URL, this request skips straight to step 4 without
   creating a duplicate job (see cache-stampede mitigation in §3).
4. API instance enqueues a job (or, if it lost the lock race, subscribes to
   the same job's completion) and waits on a Redis pub/sub channel for that
   job ID, up to a bounded budget (e.g. 2.5s, leaving headroom inside a 3s
   SLA).
5. **If the worker finishes within the budget:** API instance receives the
   result via pub/sub, returns `200` synchronously — this is indistinguishable
   from Task A's behavior to the client.
6. **If the budget expires first:** API instance returns `202 Accepted`
   with a `{ "jobId": "...", "statusUrl": "/audit/jobs/<id>" }` body. The
   client polls (or we add a webhook later) until the worker finishes. This
   is what actually absorbs the burst: slow targets or a queue backlog
   degrade to "slightly slower, still correct" instead of timing out or
   piling up behind the concurrency limit.
7. Workers, independently, pull jobs off the queue at whatever concurrency
   they're provisioned for, run the audit, write to Postgres + Redis cache,
   publish completion on pub/sub, and ack the job.

**Where state lives:** nowhere in the API or worker processes themselves.
Redis holds ephemeral shared state (cache, rate-limit counters, queue,
locks); Postgres holds the durable record. Both tiers are stateless and can
be killed, restarted, or scaled up/down at any time without losing
in-flight correctness (BullMQ jobs have visibility timeouts and requeue on
worker death).

```mermaid
flowchart TB
    Client[Client] --> LB[Load Balancer]
    LB --> API1[API instance]
    LB --> API2[API instance]
    LB --> API3[API instance N]

    API1 -- cache lookup / lock / enqueue --> Redis[(Redis<br/>cache + queue + rate limits)]
    API2 --> Redis
    API3 --> Redis

    Redis -- job --> W1[Worker]
    Redis -- job --> W2[Worker]
    Redis -- job --> W3[Worker N]

    W1 -- fetch --> Target[Target websites]
    W2 -- fetch --> Target
    W3 -- fetch --> Target

    W1 -- write result --> PG[(Postgres<br/>audit history)]
    W1 -- write result + publish --> Redis
    W2 -- write result + publish --> Redis
    W3 -- write result + publish --> Redis

    API1 -- subscribe for result --> Redis
    API1 -- return 200 or 202 --> Client

    W1 -.metrics/logs.-> Obs[Observability stack]
    API1 -.metrics/logs.-> Obs
```

**Queueing strategy, explicitly:** the queue is what turns a burst into a
backlog instead of a cascading failure. 500 concurrent requests arriving
doesn't mean 500 concurrent outbound fetches — it means 500 fast enqueue
operations (milliseconds each) against a worker fleet sized for sustainable
outbound concurrency (see capacity math below). The API tier's job is to
accept load quickly and durably; the worker tier's job is to process it at
a safe, controlled rate.

**Capacity math:** 10,000/day averages ~7/minute, trivial. The real
constraint is the 500-concurrent burst. If we provision workers for 100
concurrent outbound fetches (5 workers × 20 concurrent each, matching Task
A's `MAX_CONCURRENT_AUDITS`) and the average audit takes ~1–2s, the fleet
drains 50–100 jobs/sec — so a 500-job burst clears in 5–10 seconds. Requests
that would've waited past the SLA budget get the `202` treatment instead of
blowing the SLA outright.

## 2. Technology decision record

| Decision | Chosen | Rejected alternative | Why |
|---|---|---|---|
| Job queue | **BullMQ on Redis** | AWS SQS | SQS is a fine managed queue, but we already need Redis for cache and rate limiting — adding it as the queue backend too means one fewer service to operate and pay for, and BullMQ gives job-status tracking (needed for the `202`/poll flow) essentially for free, where SQS would need a separate DynamoDB table for the same thing. |
| Job queue (rejected #2) | — | Kafka | Kafka is a log/streaming platform, not a job queue — we don't need replay, multiple independent consumer groups, or ordering guarantees across partitions. At 10k/day it's meaningfully more operational surface for no corresponding benefit. |
| Shared cache/state | **Redis (managed)** | Memcached | Memcached is simpler but gives us no atomic `SET NX` (needed for the single-flight lock in §3), no pub/sub (needed for the synchronous-wait path), and no persistence option if we want the cache to survive a restart. Redis costs a little more operationally but directly enables two of the mechanisms this design depends on. |
| Durable audit store | **Postgres (managed)** | DynamoDB | Our access pattern isn't purely "read by key" — the brief explicitly wants delivery/health-style reporting (which domains fail most, response-time trends). That's a natural SQL query in Postgres and an awkward, expensive one in DynamoDB (scans or extra GSIs for every new question). At this data volume (≤10k rows/day) Postgres's throughput ceiling isn't a real constraint. |
| Compute platform | **Managed containers (ECS Fargate / Cloud Run), autoscaled by CPU + queue depth** | Self-managed Kubernetes | K8s gives more control we don't need yet — no multi-cluster, no complex scheduling constraints, no need for a service mesh. A managed container platform gets us horizontal autoscaling for both tiers with a fraction of the operational burden, and is a straightforward migration path to K8s later if we ever actually need it. |
| Observability backend | **Hosted (Grafana Cloud / Datadog)** | Self-hosted ELK/Prometheus stack | Running Elasticsearch or a Prometheus+Alertmanager stack reliably is itself a small ops project. At this scale, the cost of a hosted plan is far smaller than the engineering time of running observability infrastructure ourselves. |

## 3. Failure mode analysis

**1. Cache-stampede on a popular URL.** If a cached entry expires and
several requests for the same URL land in the same moment (a real scenario
— e.g., a client re-checking the same page repeatedly, or several clients
sharing a target), naively they'd each enqueue their own job, multiplying
outbound load for zero benefit.
*Mitigation:* the Redis lock described in step 3 of the data flow —
whichever request arrives first sets a short-lived lock and enqueues the
real job; every other request for the same URL in that window subscribes to
the same job's result instead of creating a duplicate. This is a standard
single-flight pattern and is the single highest-leverage addition versus
Task A's design.

**2. Slow or hanging target sites exhausting worker concurrency.** If
several jobs target slow-to-respond sites at once, they can occupy a
disproportionate share of worker concurrency slots for the full timeout
duration, starving jobs targeting fast, healthy sites and pushing everyone's
latency toward the SLA ceiling or past it.
*Mitigation:* keep Task A's per-request hard timeout (already in place),
and add a per-target-domain concurrency cap (e.g., no more than 5 in-flight
audits against the same domain at once) plus a lightweight circuit breaker
that temporarily deprioritizes a domain after repeated timeouts, so one
slow site can't dominate the worker pool.

**3. Redis outage or saturation.** Redis is now load-bearing for cache,
locking, rate limiting, *and* the job queue — a single point of failure
that Task A didn't have (its in-memory state just meant "no shared state,"
not "total outage"). If Redis is unreachable, the API tier can't enqueue,
can't check rate limits, and can't serve cached results.
*Mitigation:* run Redis with multi-AZ replication and automatic failover
(a checkbox on managed Redis offerings, not custom engineering); separate
the cache/rate-limit keyspace from the queue keyspace (logical DBs or
separate clusters) so a queue backlog doesn't evict hot cache entries and
vice versa; and define an explicit degraded mode — if Redis is unreachable,
rate limiting fails *closed* (reject with 503 rather than silently allowing
unlimited traffic through), while validation and error handling continue to
work normally.

## 4. Observability and rollback

**What we monitor, and the threshold that triggers action:**

| Metric | Alert threshold | Why it matters |
|---|---|---|
| API p95/p99 response time | p95 > SLA target for 5 consecutive minutes | Direct SLA signal — the metric the business actually cares about. |
| Queue depth + oldest job age | Oldest job age > 30s, or depth growing for 5+ minutes | Tells us the worker fleet is falling behind the burst — the earliest signal that we're about to miss SLA at scale, before individual requests start timing out. |
| Worker error rate (`UPSTREAM_TIMEOUT` + `UPSTREAM_UNREACHABLE` as % of jobs) | >10% over 5 minutes | A spike usually means either a bad deploy (broken fetch logic) or a broad network issue, not "some sites are just slow" — worth distinguishing from steady-state noise. |
| Redis memory usage / connection count | >80% of provisioned memory or connection limit | Redis is the load-bearing single point of failure identified in §3 — this is the leading indicator before an outage, not a lagging one. |
| API 5xx rate | >1% over 5 minutes | Catches problems the other metrics wouldn't (e.g. a bad deploy that throws on a valid request). |
| Cache hit rate | Dashboard only, no alert | Capacity-planning signal, not an incident signal — a dip is worth investigating but isn't itself an outage. |

**Rollback plan:**

- Deploys are canaried: a new container image goes to a small percentage
  of API and worker instances first, with the metrics above evaluated
  automatically against the current baseline for a fixed window before the
  rest of the fleet is updated.
- If p95 latency or 5xx rate regresses past threshold during the canary
  window, the deploy auto-rolls-back to the previous image tag — no human
  needs to be paged for a bad canary to be caught.
- Because images are immutable and versioned, a manual rollback (if
  something slips past canary) is "redeploy the previous tag," not a
  rebuild — this is a sub-two-minute operation on a managed container
  platform.
- Database migrations follow an expand-contract pattern (add new
  columns/tables additively, backfill, only remove old ones in a later
  deploy) specifically so that rolling back the application code never
  requires also rolling back a schema change.
- Feature flags gate riskier changes (e.g., a change to the HTML parsing
  logic) so they can be disabled instantly without a redeploy at all if
  they misbehave only on certain real-world pages.

## Where I used AI, and what I changed

I used Claude to draft the initial component list and the first pass of the
Mermaid diagram. I changed the synchronous/async split in the data flow —
the first draft had the API tier either blocking indefinitely or failing
outright past the concurrency limit, which doesn't actually solve the burst
problem; I reworked it into the bounded-wait-then-202 pattern so a burst
degrades gracefully instead of failing. I also added the per-target-domain
concurrency cap in the failure-mode analysis after realizing the original
draft's mitigations covered total concurrency but not the "one slow domain
monopolizes the pool" case specifically, and rewrote the technology
decision table so every rejected alternative names a concrete mechanism it
lacks, rather than a generic "it's less popular" reasoning.
