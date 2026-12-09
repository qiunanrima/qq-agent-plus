# Memory-v2 asynchronous maintenance and accounting

Local implementation of design sections 5 and 11. Tests use independent empty
databases, synthetic identities, a synthetic model transport and local HTTP.
No production access, live-model probe, push, deployment or release is needed.

The implementation lives in `src/memory-v2/maintenance*.js`. Shared-file changes
are limited to lifecycle/status integration in `memory-v2/index.js`, maintenance
config validation, host adapter registration in `console/app.js`, the optional
LLM admission hook, executor workload labeling and the status projection. Topic
routing, the P1 privacy path and P3 evolution remain owned by their modules.

## Queue and lifecycle

TopicRouter's existing outbox is consumed by the composed host. The maintenance
timer is owned by memory-v2, starts only while enabled, and stops on disable or
shutdown. The host defers work while paused, outside the active time window,
in observation mode, or while foreground chats are running. An idle-topic scan
is bounded to 64 scopes with unqueued sources per tick. Extract jobs run before
consolidation; each tick selects at most `maxJobsPerTick` jobs and makes at most
one extraction or consolidation model call per selected job, plus an optional
semantic deduplication call. No transactions await network calls.
The live host account, chat access list, actor blocklist, runtime permission and
active time window are checked before inference and again before commit. Access
revocation preserves pending work and sources but blocks new model dispatch and
rejects already-computed output.

Each actual model attempt consumes an attempt before dispatch, uses a bounded
lease and has a lease timeout even if an adapter ignores cancellation. Failed
attempts use bounded exponential backoff and enter `review` after the limit.
Oversized source batches enter review without calling the model. Budget denial
defers work without consuming attempts. Errors expose fixed codes only.
Neither failure nor budget denial advances the successful extraction watermark.

Output must be a bounded JSON candidate list with only allowed fields. All
evidence IDs must belong to the job, actor and source scope, still exist, pass
current retention rules and match the evidence kind. Assistant claims cannot
prove facts. Evidence behind a disclosure or proactive-mention restriction is
held for review before inference, so a new key cannot bypass that restriction.
The host supplies identity, current revisions, original source
order and disclosure scope. Event summaries retain direct original-event
lineage. Consolidation reads original events again, groups event fragments into
one cluster, and cannot strengthen stability through repeated processing.

Commits recheck lifecycle generation/cancellation, scope epoch, lease epoch and
expiry, source existence, current policy and fact chronology in one write
transaction. Older source time or sequence cannot replace a newer fact. Pinned,
locked or mention-restricted facts are not rewritten by maintenance. Successful
multi-candidate commits, evidence deduplication, the completion watermark and
the consolidation outbox commit together. Pending jobs may be rebased to a new
epoch only before inference, after validating every original source; a result
computed under an old epoch is never rebased.

Disable preserves events, jobs, accounting and configuration. In-flight output
is rejected; remaining work stays durable. A never-enabled runtime creates no
database or worker. Deletion keeps the existing store/journal as authority:
root lineage cancels and scrubs dependent jobs, invalidates leases and fences
late output. Accounting for already-incurred work may still settle after
disable or deletion; it contains no source text or actor IDs.

## Budget and status

`ResourceLedger` is reused for all six workloads: `chat`, `recall`, `direct`,
`executor`, `extract`, `consolidate`. The host admission hook includes main chat
and auxiliary model attempts; restricted research is labeled `executor`.
HTTP accounting surrounds each actual attempt, including the LLM client's
thinking-parameter compatibility retry, and uses the final request body for
admission. The maintenance adapter disables that hidden retry so its own
durable attempt limit remains authoritative.
Memory recall, the direct mail adapter and deterministic reminder deliveries
record local operations with zero model tokens. Existing reminders, privacy
commands and deletion never depend on background model quota. Vector calls
remain zero because this runtime has no vector adapter.

Admission reserves estimated input bytes plus the requested output ceiling;
these estimates are never reported as provider token use. Completion settles
once with the provider's actual reported input/output/cached counts and actual
reported model/endpoint. Cached input is a subset of total input. Provider
aliases cannot reset their original admission bucket. Missing or invalid usage,
errors and interrupted requests retain an explicitly unsettled reservation,
including across restart. The system does not invent zero usage or release
unknown spending automatically.
If settlement fails after a paid response, the response is returned once and
the reservation remains outstanding with `ACCOUNTING_UNAVAILABLE`; an accounting
failure never triggers another model request. Admission fails closed before
dispatch, while local deterministic work continues if its accounting fails.

Both authenticated `/api/memory-v2/status` and `/api/status` expose the six
workloads, per-provider/model buckets, measured tokens, cached input, embedding
counts, call counts, outstanding reservations and unsettled-call counts. The
memory status also exposes queue states and fixed error codes, without source
or candidate bodies. Disabled inspection remains available.

Optional `memoryV2.maintenance` settings are validated by the owning module:

| Setting | Default | Bound |
| --- | ---: | --- |
| `intervalMs` | 30000 | 1000–300000 |
| `idleMs` | 300000 | 0–86400000 |
| `leaseMs` | 30000 | 100–60000 |
| `maxAttempts` | 3 | 1–3 |
| `maxJobsPerTick` | 2 | 1–8 |
| `retryBaseMs` | 30000 | 1–3600000 |
| `maxSourceChars` | 24000 | 256–100000 |
| `maxOutputTokens` | 2048 | 128–8192 |
| `semanticDeduplication` | false | Boolean opt-in |
| `semanticDedupBackend` | api | `api`, `codex`, or `agy` |

In the memory management page, enable semantic deduplication only if you want
the selected backend to compare eligible memory text. It uses that backend's
configured model, independently of extraction and chat routing, and adds a
model call when there is an eligible comparison. Restricted and mail-only
records are excluded. Deduplication never appends evidence to an existing
record; the raw source keeps its own retention and deletion scope.
Local exact deduplication does not need an extra model call and remains enabled
when semantic deduplication is off.

`dailyCaps` sets local token admission limits for API text and all embeddings
per UTC day, workload, provider and model.
Defaults are chat 2000000, recall/direct 100000 each, executor 250000,
extract/consolidate 50000 each. Setting a background cap to zero pauses API
inference and embeddings in that workload. AGY / Codex CLI token quotas are
controlled by their upstream services, regardless of whether usage is reported.
Local CLI rows still record calls, actual usage when available, and outstanding
estimates when usage is unknown; neither new nor historical CLI reservations
block CLI inference. They are never cleared or treated as measured zero usage.
API and embedding caps remain enforced even while CLI text is selected. Timeout,
concurrency, permissions and lifecycle controls remain in effect. Use module
enablement to pause CLI maintenance; a zero local token cap does not pause it.
Status exposes this policy in `resources.textBudgetAuthority`, and the memory
page explains it alongside the six workload counters. Lifecycle defaults remain
`enabled: false, graduated: false`.

## Migration, rollback and verification

Additive module-owned tables store retry scheduling/error codes and evidence
fingerprints. Their references cascade with job/memory deletion. ResourceLedger
adds admission provenance columns to its existing table while preserving rows
and reservations. There is no import from legacy memory or chat archives.

Rollback is disabling memory-v2, which aborts inference and keeps its data and
deletion fences. Do not replace the database with an older backup or erase
unknown reservations. Re-enable to resume validated pending work. Review jobs
are retained for operator inspection; this slice does not automatically split
oversized batches or add an admin retry action. Semantic quality is still
model-dependent; reference/schema validation does not establish the truth of
arbitrary natural-language claims. All default thresholds remain provisional.

Targeted offline checks:

```powershell
node --test test/memory-v2-maintenance.test.mjs test/memory-v2-maintenance-host.test.mjs test/memory-v2-maintenance-llm.test.mjs test/memory-v2-resource-ledger.test.mjs
```

The composed-host test traverses OneBot ingress, TopicRouter's durable outbox,
the worker, the real LLM adapter with a synthetic HTTP response, SQLite writes,
restricted-executor accounting, recall/direct adapters and authenticated admin
status. It also verifies zero-budget deferral, deterministic reminders without
a model call, deletion during inference and disabled/restarted preservation.
