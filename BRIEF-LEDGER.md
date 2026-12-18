# COLDPATH — Brief & changes

Built to someone else's brief. This is the record: what was agreed, what was asked for later, what shipped, and which rules were not allowed to move.

The same record is the **Brief & Changes** page in the demo (`archive/index.html`, first item in the sidebar). Status tags here and there say where each thing actually runs: the browser prototype, the production app in `app/`, or a plan document. Nothing is tagged LIVE that is not.

---

## The brief

**Agreed with:** Ndustrial's Head of Product Marketing.

**The problem.** One marketer, six reps, 180 target accounts. Keeping those accounts researched takes about 2,160 hours a year, and the marketer has about 720. So two accounts in three are worked blind or from an old brief.

**The ask.** Build an engine that finds the target accounts in public data, researches each one, and drafts the briefs and outreach that sales and marketing use. Every claim must trace to a source. A person approves everything before anyone uses it. The pilot passes when 10 briefs are published and reps have used them on live opportunities, not when the software runs. ([`phase1/PHASE-1-SPEC.md`](phase1/PHASE-1-SPEC.md) §1)

**Decisions locked at the start** ([`PRODUCT-PLAN.md`](PRODUCT-PLAN.md), "Decisions locked by your answers"):

| Decision | Consequence |
|---|---|
| Internal tool now, product later | Single tenant today; `tenant_id` and row-level security on every table from day one |
| HubSpot, CSV only | No live CRM connection. Field mapping is HubSpot-shaped so a connector can drop in later |
| Any model provider, Claude by default | One provider interface; structured output enforced by schema at the boundary |
| Runs anywhere Docker runs | Postgres is the only stateful dependency |

**Standards that came with it** ([`phase1/INGESTION-GATES.md`](phase1/INGESTION-GATES.md) §0–§1):

| Standard | Where it is enforced |
|---|---|
| Nothing enters without provenance | G0: who supplied it, when, from where, under what licence. No provenance, no storage. |
| Nothing is silently dropped | Every refusal, deferral and conflict lands in a review queue a person can see. |
| Confidence is earned | G7: only level 3 (regulator, filing, company source) may reach a prospect. Level 2 stays internal; level 1 is published as a gap. |
| A person approves before use | G9: anything pending review is excluded from generation. The engine drafts; a person publishes. |
| The engine never writes to the CRM | No write credential on any ingestion path. Structural, not a setting. |

---

## What was asked for later

Each entry follows the same shape: **their words → design decision → what shipped → tests → what was not allowed to change.**

### Change 1 — "Add our history of BD reports from other consultants."

**Design decision.** New source, same evidence rules, lower trust tier. Consultant reports are useful and unverifiable, so they get the same evidence rules as everything else plus a lower trust ceiling. They enter through the BD-reports path and pass all ten universal gates (G0–G9) first.

**What shipped**
- A classifier runs first. Anything it cannot classify goes to a human sorting queue rather than being guessed (R2).
- Every document is dated. Anything older than 12 months becomes historical context, cited "as of \<date\>" wherever it appears (R3, R4).
- Confidence is capped at level 2, however authoritative the report sounds (R5).
- Where a report disagrees with current research, both are kept with their dates. Neither wins automatically (R6).
- Activity records are indexed, so the engine never recommends a play that was already tried and rejected (R9).

**Not allowed to change**
- A consultant's claim can never become a level-3 fact on its own. The only route to level 3 is an independent external source.
- Level 2 never reaches outbound. A consultant's or a rep's interpretation never reaches a prospect.
- Style mining (house voice) runs on a separate track that creates no facts at all (R7).

**Tests.** 10 path-specific gates (R1–R10) on top of G0–G9; acceptance tests in `INGESTION-GATES.md` §9.

| Where | Status |
|---|---|
| Prototype: Ingest → BD Reports runs the gates in the browser | **LIVE** |
| Production app: document-upload connector | **PLANNED** (milestone M2) |

References: [`phase1/INGESTION-GATES.md`](phase1/INGESTION-GATES.md) §3 · [`phase1/what-is-this/03-bd-reports-and-activity.md`](phase1/what-is-this/03-bd-reports-and-activity.md)

### Change 2 — "Make it separate from HubSpot, but sync the exact things we want with a button."

**Design decision.** No agent writes to the CRM. A person presses a button, and only the agreed fields move. Separation stays structural: import is a CSV file and holds no write credential. The way back is one button, scoped to an agreed list of fields. It writes only to properties the engine owns (prefixed `coldpath_`), never to HubSpot's own fields, and always previews before it writes.

**What shipped**
- A field-level scope: the agreed fields are listed, and everything else is marked "never syncs".
- A dry run first. Pressing the button shows the exact diff of what would change in HubSpot. Nothing moves until a person confirms.
- A field a person edited in HubSpot since the last sync is flagged as a conflict and kept as they left it, unless the presser deliberately overrides it.
- Only human-approved (published) accounts are eligible. In-review, researching and customer records are skipped with a reason.
- Every press is logged: who, when, which records, which fields, the result. In the app this is the append-only audit table, where the database blocks edits and deletes. The demo shows the same idea as a hash chain.
- If HubSpot or the engine changes between preview and confirm, the confirm is refused and nothing is written.

| Syncs (agreed) | Never syncs |
|---|---|
| `coldpath_fit_score`, `coldpath_priority`, `coldpath_status`, `coldpath_last_researched`, `coldpath_brief_url`, `coldpath_top_signal` | Contacts and named people · owner, lifecycle and deal stage · level 1–2 claims · anything not yet approved · native HubSpot properties · deletes |

**Not allowed to change**
- The engine still holds no CRM credential on any ingestion path.
- People, contacts and level 1–2 claims never sync.
- Ownership and lifecycle stay HubSpot's. The sync never deletes a record.

**Tests.** 41 tests in the app:
- the sync rules: eligibility, new vs update vs conflict, never clearing a field, the plan hash;
- the HubSpot client refusing an out-of-scope property before it sends anything, honouring rate limits, and surfacing HubSpot validation errors;
- preview → confirm on a migrated database with tenant isolation on, covering permission refusals, stale previews, held and overridden conflicts, and the audit trail;
- the local HubSpot mock: the real client over real HTTP, with the stand-in's rules intact on the wire.

Breaking the conflict hold or the scope check fails the suite; both were tried. The production migration and the command-line button were also run end to end on real Postgres 16, as the restricted application role, against the HubSpot API stand-in served over HTTP.

**Run it locally.** `cd app && npm ci && npm run crm-sync:local` runs the tested scenario in about five seconds, with no HubSpot account, token or database server. It uses an in-memory Postgres with row-level security on, and a local HubSpot mock on 127.0.0.1. The run shows a rep refused, a preview that writes nothing, a confirm, a person's edit in HubSpot held as a conflict, a stale confirm refused, and the audit log. Add `-- --serve` to keep the mock open in a browser: edit a field there as the person in HubSpot, then press Sync again at a `sync>` prompt.

| Where | Status |
|---|---|
| Prototype: HubSpot Sync screen, same rules, mock HubSpot records, nothing leaves the page | **LIVE** |
| Production app: sync service, HubSpot client, and the button (command line until the UI exists) | **BUILT**, tested against a HubSpot API stand-in; runs locally against a HubSpot mock (`npm run crm-sync:local`) |
| Live HubSpot connection | **NEEDS TOKEN**: goes live when a HubSpot private-app token is added. No credential is held today |

How it runs: [`app/README.md`](app/README.md), "HubSpot sync".

References: [`app/src/lib/gates/crm-sync.ts`](app/src/lib/gates/crm-sync.ts) (the rules) · [`app/src/connectors/hubspot/client.ts`](app/src/connectors/hubspot/client.ts) · [`app/src/services/crm-sync.ts`](app/src/services/crm-sync.ts) · [`PRODUCT-PLAN.md`](PRODUCT-PLAN.md) decision 4 · [`phase1/what-is-this/01-crm-target-list.md`](phase1/what-is-this/01-crm-target-list.md)

### Change 3 — my proposal, not a request: can the same engine qualify a second sector?

**Design decision.** One engine, a new connector and a scoring brief. Not a rebuild. Write the bar before writing any connector. A sector qualifies only if a public registry lists its sites and each site passes three tests: C1 meter scale, C2 price exposure, C3 shed buffer. Every buffer estimate must cite a source. Continuous processes (glass, steel, paper, kiln grinding) are refused outright at the gate rather than scored low.

**What shipped**
- Water and wastewater connector: 732 accounts across 1,196 sites, wired into Build List behind a Cold chain | Water toggle.
- The water data runs through the same universal gates (G0–G9), the same review queue and the same customer-suppression rule.
- The model-judgment sidecar (Jev) is held behind versioned rules and an eval drift gate. A prompt or rules change that moves more than 5 of 50 eval items quarantines every lift.

**Not allowed to change**
- Same gates, same review queue, same refusal to show a number it cannot source.
- Status tags stay honest: cement, district energy and EV depots are a plan document, not a screen.

**Tests.** 10 regression tests for the judgment rules (`phase1/test_jev_rules.py`); eval snapshot committed.

| Where | Status |
|---|---|
| Water connector: `phase1/connectors/water_rmp.py`, demo Build List → Water | **LIVE** |
| Cement · district energy · EV depots | **PLANNED** ([`EXPANSION-PLAN.md`](EXPANSION-PLAN.md), proposal for review) |

---

## Defects the gates caught

Each one is now a named regression test. Dates and descriptions are from the commit history.

| When | Case | What went wrong | Fix | Test / commit |
|---|---|---|---|---|
| Sep | VersaCold Logistics | The name matcher read a real prospect as an existing customer (four characters from "Americold") and suppressed it from the list. | Distinctive-token matching | `app/tests/unit/resolve.test.ts`, `app/tests/integration/connector-parity.test.ts` |
| Sep | Neches Terminal | One marine terminal declared 89 million lb of ammonia, 78% of the raw total. Unvalidated, it ranked above Hormel and Cargill. | Numeric outlier gate: excluded from scoring, kept visible in the queue | `connector-parity.test.ts` |
| 14 Sep | Sodus Cold Storage | "us cold storage" matched mid-word, so an independent prospect was absorbed into a customer account and suppressed. No error, nothing queued. | Canonical patterns anchored structurally, in both implementations | `0c9ad99` |
| 14 Sep | Penske Logistics | The EPA operator field held the person who signed the filing. Individuals' names became account names, and Penske went missing. | Person-name detection, every substitution logged to the review queue | `891389c` |
| 14 Sep | 354 of 472 companies | The pilot filter dropped most resolved companies with no record, which made "nothing is discarded" untrue. | Floor lowered to 100,000 lb; the 50,000–100,000 lb band queued for review, not admitted | `9ae4b19` |
| 15 Sep | SpartanNash · Save-A-Lot | Two spellings of one company split it into two single-site accounts, each below the filter, so both silently vanished. | Match key ignores separators; five genuine merges, nothing else collapsed | `1c1a92d` |

---

## Two numbers that are not the same

**Registry census** means every company resolved from the 1,382 EPA filings, customers included.

| Snapshot | Accounts | Sites |
|---|---|---|
| Browser demo (embedded connector snapshot) | 117 | 755 |
| Committed CSVs today (`phase1/data/coldchain_rmp_*.csv`) | 126 | 779 |

The difference is the 14–15 September fixes in the table above.

**Whitespace** means registry accounts missing from the CRM. It only exists once a CRM export is reconciled against the census. The 106 on the demo's CRM import screen comes from the sample file. A real export gives the real number.

---

## How a request is handled

1. Write the request down in the requester's words.
2. Write the design decision, including which existing rule the request touches.
3. Ship it behind the same gates, and add the tests that prove the rule still holds.
4. Write down what was **not** allowed to change, and say where it runs: prototype, production app, or plan.
5. Leave it documented so the team can run it without the person who built it: public code, the gate spec, and the plain-English "what is this?" explainers in [`phase1/what-is-this/`](phase1/what-is-this/).
