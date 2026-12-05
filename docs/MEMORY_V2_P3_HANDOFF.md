# Memory v2 P3: growth and procedural learning

This local integration implements the growth and procedure domain in
`MEMORY_V2_DESIGN.md` sections 6, 7.3, 9 and 10. Project state has a separate
owner. No push, deployment, production data or real provider calls are part of
this handoff.

## Ownership and integration

- `src/memory-v2/evolution.js` owns `evo_*` growth, procedure, provenance,
  review, version, ticket and deletion state. Its tables have their own schema
  version (2) and use the parent SQLite transaction/backup boundary.
- `src/memory-v2/evolution-host.js` supplies trusted identity, retained ingress
  events, actual tool results and an independently retained deletion journal.
  Host tables and their retained binding are versioned independently.
- `src/memory-v2/index.js` initializes/replays before consumers, compiles each
  turn, adds bounded guidance through the existing dynamic topic-context hook,
  checks tickets before tools/results/sends, and coordinates P1/P3 deletion.
- `src/console/app.js` supplies the real console authentication adapter.
  `routes.js` owns authenticated operations; `ui/pages/memory-v2.js` provides
  settings, source inspection, publication review, compensating rollback,
  procedure editing/Skill promotion and recoverable deletion controls.

Core identity and baseline administration never enter generated guidance.
Growth needs at least three independent evidence days spanning fourteen days
for each exact behavior. Same-day repetition does not provide extra days.
Tendency changes are bounded. Rollback appends a compensation version; ordinary
decay does not remove established growth. Source removal redacts historical
bodies and deterministically rebuilds from eligible surviving observations.

## Configuration and operating limits

```json
{
  "memoryV2": {
    "enabled": true,
    "graduated": false,
    "evolution": {
      "enabled": false,
      "crossScopeEnabled": false,
      "proceduresEnabled": false,
      "maxContextChars": 800
    }
  }
}
```

All three P3 runtime switches default off. `maxContextChars` accepts an integer
from 0 through 1600. Unknown properties and malformed values are rejected.
Parent enablement is required for learning/use; graduation is independent.
Disabling preserves inspection and data. A never-enabled P3 creates no tables
or journal. Privacy replay and already-requested cleanup remain available while
disabled.

The proof-bearing domain schema is version 2; the new host binding is version 1.
The earlier standalone domain schema 1 lacks the required source proofs and
deletion states. It is rejected before evidence is read or mutated, including
while disabled. There is no automatic migration of standalone P3 schema 1 data;
an installation with that schema needs an explicit migration before using this
host. Existing P1 databases without P3 tables initialize lazily and are covered
by the host tests. Unknown future schema versions are also rejected.

Suggestions currently come from explicit administrator console operations; this
integration does not add a model-driven growth extractor. Ordinary live user
ingress proves that communication occurred. Statements inside it remain user
reports, not verified purchases, tool actions or other real-world facts.
Temporary content, catch-up commands, expanded quotes/forwards, model claims,
external mail bodies and no-store content cannot become trusted P3 sources.

The supported inferred host recipe is one read-only `mail.read` step with no
preconditions and only read effects. It can collect receipts during an already
authorized mail-summary call. Candidate wording stays out of model guidance
until two independent source requests have actual successful adapter results.
Those results prove successful reads, not user acceptance of a generated
summary. Repeated use of one request cannot supply independent successes.
Exceptions/unknown results pause learning; malformed results count as failures;
two consecutive failures pause a procedure. There is no automatic external
retry. Tool-version changes also pause affected procedures.

An authentic standalone `以后回复格式：<format>` source can establish an explicit
chat or mail-summary format directly. `返工执行 <execution UUID>` provides a
scoped rework directive; the administrator associates it with the real run using
`recordProcedureRework`. Verified procedures can become editable personal Skills;
editing creates a new specification and does not inherit the old successes.
Procedures never authorize external sending, deletion or permission changes.

Cross-scope guidance requires the cross-scope switch, an eligible active growth
version, and a separate administrator approval of the exact proposed text hash.
The reviewer attests to privacy, generality and absence of identifying narrative.
Private facts or distinctive event wording must not be approved. Selecting a
different user in the console does not change the reviewer identity. The current
console uses a single `console-administrator` principal backed by its actual
token/session authentication; it does not identify separate human reviewers.
An application with individual administrator accounts can inject their stable
authenticated principal IDs through `authorizeConsole`.

## Authenticated console contract

Every route is registered behind the existing console authentication layer and
the host independently checks the authenticated request. Model tools expose
only existing scoped read operations and cannot submit P3 evidence or reviewer
identities.

All POST bodies select `{ "scopeId": "...", "actorId": "..." }`.

| Suffix under `/api/memory-v2/evolution/` | Additional body | Purpose |
| --- | --- | --- |
| `records` | none | Scoped families/history, baseline IDs, source metadata and pending deletion IDs |
| `source` | `source: {type,id}` | Original retained event or verified execution metadata |
| `operate` | `action`, `input`, `confirm:true` | Validated operation with exact expected version where applicable |
| `forget/plan` | `sources:[{type,id}]`, `confirm:true` | Quarantine before source-only deletion |
| `forget/commit` | `planId`, `confirm:true` | Complete deletion or recover linked cleanup after P1 journal replay |
| `forget/cancel` | `planId`, `confirm:true` | Cancel a preview before journal append has been attempted |

Allowed operations are `defineBaseline`, `recordGrowth`, `rollbackGrowth`,
`proposePublication`, `reviewPublication`, `proposeProcedure`,
`recordProcedureRework` and `promoteSkill`. Input schemas remain in the domain;
the host further restricts executable procedure recipes. The feature page has
operation templates and loads current procedure parameters for editing.

## Deletion, restore and rollback

The parent database remains at `<dataDir>/memory-v2/memory.sqlite`.
P3 deletion authority lives outside a restored data directory at
`<dataDir>.memory-v2-deletions-evolution/`. Keep this complete current directory,
including its binding JSON and journal SQLite file, independently of old data
backups. Also retain the existing P1 authority at
`<dataDir>.memory-v2-deletions/`. Never replace either authority directory with
an older backup when restoring data. A path migration must carry both current
authority directories to the corresponding new paths.

The retained P3 binding is anchored to P1's stable journal identity, so even a
backup from before P3 enablement discovers later deletions. Missing, replaced,
incompatible or regressed bound journals block consumers. Replay finishes
before disabled inspection or active compilation. Platform-message tombstones
prevent a deleted message from returning under a new raw-event UUID.

P1 deletion first quarantines P3. Confirmed local P1/P3 source, version and host
cleanup commit together. A linked preview retains its P1 source/root while its
full deletion closure still needs P1 journaling. If P1's durable append succeeded
but acknowledgement was lost, restore replays that authority and the feature
page offers completion of the remaining derived cleanup. Older P1-only source
versions remain part of the deletion scope. Uncertain append cannot be canceled;
the preview remains quarantined and can be safely completed. Unrelated preview
types cannot unfreeze one another. Source-only deletion of a reminder-linked
event is rejected; use the existing memory deletion preview and task choice.

Turning the P3 switches off is the reversible runtime rollback. Preserve tables,
config and both deletion authorities. Do not roll back to code that opens an old
database without replaying those authorities. Database deletion does not certify
storage-media erasure, expiration of all backups, provider cache deletion or
removal of messages already delivered to external services.

## Synthetic verification

Run from the repository root:

```powershell
node --test test/memory-v2-evolution.test.mjs test/memory-v2-evolution-host.test.mjs test/memory-v2-evolution-console.test.mjs test/memory-v2-runtime.test.mjs test/memory-v2-console.test.mjs
node node_modules/@playwright/test/cli.js test --config test/memory-v2-evolution.playwright.config.mjs
```

The suites cover regressions 11, 13, 14 and 15; opaque authentication and source
forgery; default-off lifecycle/configuration; independent read receipts;
cross-scope content review; bounded per-turn injection; send-time revocation;
no-store/catch-up privacy; historical redaction and compensation rollback;
independent-journal restore, pre-ingestion and pre-P3 backups; failed local
cleanup and journal acknowledgements; and linked preview cancellation/recovery.
The composed test uses real application ingress, authenticated loopback HTTP,
provider request construction and sender guards with synthetic transports.
Browser coverage uses a separate temporary synthetic app and checks the actual
controls, exact-text review, procedure editing and Skill promotion, authentic
rework, compensation rollback, disabled inspection, interrupted source-deletion
recovery, stale confirmations, delayed source/record responses and desktop/390px
layout. The recovery scenario intentionally aborts one local HTTP request and
expects that single browser network error. No real provider, mailbox or QQ
service is called. Production behavior remains unverified because deployment
is excluded.

### Local verification results — December 5, 2026

| Check | Result |
| --- | --- |
| All `test/memory-v2*.test.mjs` suites | 182 passed; no failures or skips |
| P3 Chromium scenarios | 3 passed |
| Existing memory Chromium scenario | 1 passed |
| UI module graph, real modules, registry, module inventory and smoke | 44 passed; no skips |
| Render / scroll / usage regressions | 212 / 25 / 39 passed |
| ESLint on P3 and its shared integration files | Passed |
| `git diff --check` | Passed |

An initial wide run encountered 23 failures in the concurrently edited work
module. After that module's independent fix appeared in the shared tree, its
23 tests passed, followed by the complete successful 182-test run above. This
P3 task did not edit the work module.

Repository-wide `npm run lint` still reports seven errors outside the P3 scope:
unused bindings in `test/agent-wechat.test.mjs`, `test/asset-observer.test.mjs`,
`test/character-life.test.mjs` (two), `test/persona-switch.test.mjs` and
`test/tools-play.test.mjs`, plus an undeclared `document` in
`test/browser/character-life.spec.mjs`. These files were left to their owners.
The shared tree remains uncommitted; no push, tag, release or deployment was
performed.
