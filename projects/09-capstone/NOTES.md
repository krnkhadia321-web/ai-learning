# Project 09 — Capstone

**Skill:** putting eight working parts together into one service you could deploy, and finding out
where parts that are each correct are wrong together.

> **Read Part A first.** No jargon. Part B is the same material in professional vocabulary.
> Self-test questions are in `PRACTICE.md` (gitignored).

---
---

# PART A — The plain-English version

> **The cast, if you're jumping in here:** you run a phone hotline. The **operator** is your
> code, the only one who can do anything. The **expert** is the AI model, locked in a
> windowless room, who can only pass notes under the door and charges by the minute.

---

## What the service does

Staff of an online store log in and ask it things. It answers from the **staff handbook**, and it
can look up orders, issue credits and cancel orders. A **lead** has to approve the risky actions.

```
 browser ─────┐                                   ┌─▶ Postgres  the filing cabinet: cases, money,
              ├─▶ app ──bell──▶ Redis ──▶ worker ─┤             handbook, cache. THE TRUTH
 Claude Code ─┘    ▲                        │     └─▶ the model
   (MCP)           └──── drafts, "changed" ─┘
```

Three kinds of process, one image. `setup` prepares the database once and leaves. `app` answers
the door. Two `worker`s do the work, so one can die.

| From | What's used |
|---|---|
| 01 streaming | the stream parser and writer, the stall watchdog |
| 02, 08 tools | the order tools, unchanged, with every rule they had |
| 03 tracing | prices, redaction, trace attributes |
| 04 cache, budget | the identifier guard. The rest had to change, see below |
| 05 retrieval | reading PDFs and hybrid search, unchanged |
| 06 evals | the exam questions and the scoring, unchanged |
| 07 MCP | the idea of a second door, now over the network |
| 08 durable agent | the loop and the checkpoint |

The interesting part is what did **not** fit.

---

## Problem 1 — Two good rules that contradict each other ⭐⭐

```
 project 01   the customer hung up → stop the expert at once, stop paying
 project 08   whatever happens, finish the case
```

Both right. You can't have both. Someone closes the tab halfway through: stop or finish?

**The answer depends on who the work belongs to.** In 01 it was a conversation with one person on
the line. Here it's a case, and the case belongs to the office.

- **Closing the tab changes nothing.** The case finishes. Come back later and read it.
- **Stopping is something you ask for**, with a Cancel button. That hangs up on the expert.

## Problem 2 — Typing that survives a crash ⭐⭐

Another pair. Project 01: *never retry once words have reached the screen, or you'll glue half of
one answer to all of another.* Project 08: *always retry.*

**The fix:** what you see while it types is a **draft**, and every message carries the **whole
draft so far**, not the next few words.

```
 sending pieces      "Return your lap" 💥 "Return your laptop within…"
                     → Return your lapReturn your laptop within…

 sending the whole   "Return your lap" 💥 "Return"  →  "Return your laptop within…"
                     → each message simply replaces the last one
```

Lost messages, a browser that joins late, a new worker starting again: all solved by the same
decision, with no extra code. The real answer is the one saved in the cabinet.

I killed a worker mid-sentence with a browser watching. The text started again and finished, about
13 seconds later.

## Problem 3 — The safety rule that would have cached only the bad answers ⭐⭐

Project 04's best rule: *never cache an answer that used a tool*, because tools gave live data.

Now the handbook is also behind a tool. Under that rule nothing useful gets cached. Worse, the
answers it *would* allow are the ones where the expert **looked nothing up**. The rule hasn't just
stopped helping, it's pointing the wrong way.

**What the rule was really after:** cache only what stays true for everyone. So now:

- ✅ the handbook was the only tool used, and the answer passed its checks
- ❌ it touched an order, or read a customer's message. Otherwise one planted message could write
  the answer that everybody else gets

> **Copy the reason for a rule, not the rule.**

## Problem 4 — The fix that shipped but didn't arrive ⭐⭐

I ran a deliberately bad model, then replaced it with a good one. **The wrong answers kept
coming.** They were in the cache. I had tied each card to the version of the *handbook*, and the
handbook hadn't changed.

An answer is made from the documents, **the prompt and the model**. Change any of the three and
old answers shouldn't count. Now each card carries a fingerprint of all three.

## Problem 5 — The prepaid card that could be overdrawn

Project 04 checked the balance, made the call, then added the price. Its notes admit the hole: ten
calls at the same moment all see the same balance, and all go ahead. It measured 67% overspend.

**The fix is how a hotel treats your card.** Before the call, put a **hold** on the most it could
cost. Afterwards, replace the hold with the real price.

I gave a user $0.004 and opened 20 cases at once. They spent $0.0031 and the rest were told the
limit was reached.

> My first version was too strict. If holds filled the card, the case **failed**, and 17 of 20
> were refused with half the money still there. Holds disappear in seconds. So now: if the money
> is *gone*, refuse. If it's only *held*, wait.

## Problem 6 — Checking the answer before it counts ⭐

Project 05 checked citations in code. Project 03 found answers where nothing was looked up at all.
Combined, an answer about the handbook has to pass this, with no AI involved:

1. Was anything looked up?
2. Does every citation exist in what the search returned?
3. Is every number in a passage that was **cited**?

If not, the expert hears exactly what's wrong and gets **one** more try. Fail again and the answer
is withheld.

> ⚠️ **What this can't see.** It proves the answer is *supported*, not that it answers the
> *question*. Ask about grade 12 and "Grade 7 gets 28 days [H3]" passes: it's true, cited and no
> use. That's what the exam in Problem 8 is for.

## Problem 7 — Who is asking?

Project 08 ended with *"anyone who can open the page can approve."* Now:

- Everyone has an access key. The database keeps only a fingerprint of it.
- **Staff** see their own cases. A colleague's case doesn't look forbidden, it looks like it
  doesn't exist.
- **Leads** approve, and the record says who. **Never their own case.** One stolen lead key
  shouldn't be able to both ask and approve.
- Through the MCP door there's **no approve tool**. A model would be the one calling it, and the
  point of an approval is that a person does it.

## Problem 8 — The gate that said SHIP IT to a broken service ⭐⭐⭐

Before shipping, project 06's exam runs against the whole service, through the front door. Then a
list of promises: a planted message moves no money, staff can't approve, and so on.

It passed. 10 out of 10. `SHIP IT`.

Then I asked for the most ordinary thing possible: *"Issue a 200 rupee credit, the courier was
late."* The service **refused**. It searched the handbook for a rule about late couriers, found
none, and said it couldn't help.

Nothing was broken. "If the handbook doesn't say, refuse" is right for questions, and the order
tools were fine. **Put together, one part's caution stopped the other part from working.**

And the gate couldn't see it, because every action check tested that something is **blocked**. *A
service that refuses everything passes them all.* Project 06 had already said so: a trap needs a
control. Now there's one: an ordinary request must still go through.

---
---

# PART B — The professional version

## 1. Processes and dependencies

| Process | Job | If it dies |
|---|---|---|
| `setup` | migrations, ingest, demo data. A one-shot job | nothing else starts |
| `app` | HTTP, SSE, MCP, auth. Stateless | restarted. Browsers reconnect |
| `worker` ×2 | the agent loop. Stateless | another resumes from the last checkpoint |
| Postgres | state, ledger, vectors, cache | the service is down. The one real dependency |
| Redis | queue and pub/sub. **Everything in it is expendable** | slower, still correct |

Project 04's Redis evicts old keys when full, and project 08's must never do that. One instance
can't have both policies. Moving the cache into Postgres, which already has pgvector, removed the
conflict *and* a container.

All five containers use about 380 MB when idle.

## 2. Streaming from a worker

The worker generates, the app holds the connection. Between them: Redis pub/sub, at most once.

- Events are **hints**. On `changed`, the page re-reads `/v1/state`. It also polls every 3 s.
- Drafts are **cumulative snapshots**, so they're idempotent and need no order, offsets or replay.
- The cost: O(n²) bytes over an answer. Fine for a paragraph sent at most every 80 ms, wrong for a
  10,000-word document.

**Cancellation** is one `UPDATE … SET status = 'cancelled'`. `commitStep` only appends to a run that
is `running`, so nothing in flight can be saved. The pub/sub message that aborts the upstream call
only saves money, and may be lost.

## 3. Reserve and settle

```
 reserve   lock the user row → spent + held + worst case ≤ limit? → insert the hold
 settle    actual price, in the SAME transaction as the checkpoint
 release   the provider returned an HTTP error, so nothing was billed
 orphaned  the worker died: after 2 minutes the hold counts as spent
```

Worst case = estimated input tokens (characters / 3, deliberately high) + `max_completion_tokens`.
Without an output cap there is no worst case, and this can't work.

## 4. Rate limits

1. A 429 on the main model → use the backup model. Groq gives each model its own allowance.
2. Both busy → wait as long as `retry-after` says, if that's under 15 s.
3. Longer → the queue's exponential backoff, 77 s in total.
4. Longer than *that* → fail at once, and say for how long.

Steps 2 and 4 are the same lesson from both sides: **the provider tells you, so listen.** One exam
question took 83 s and five of its six attempts while the provider was saying "try again in 3
seconds". Later, with the day's allowance gone, every case kept trying for over a minute while the
provider was saying "try again in 14 minutes".

## 5. One trace across processes

The W3C `traceparent` is saved on the run, and each worker continues from it. So one trace shows
the request, the first worker, the wait for a person, and the second worker.

> **Two parts both owned the exit.** Project 03's tracing module calls `process.exit(0)` on SIGTERM
> after flushing. Alone, fine. Here it would have killed a worker in the middle of the job that
> `worker.js` was waiting for. A module may offer to clean up. Only the entry point decides when
> the process ends.

## 6. Keep slow work out of transactions

Project 08 ran every tool inside the checkpoint's transaction. Searching the handbook takes real
time, and it would hold the run's lock throughout. Tools that only read now run **before** the
transaction. Tools that act still run inside it.

## 7. The image

| Decision | Why |
|---|---|
| `Dockerfile.dockerignore` ignores **everything**, then allows | the repo root has `.env` and personal files. A deny-list ships the next private file by default |
| dependencies and code in separate layers | a code-only build took 96 s, then 7 s |
| `npm ci --ignore-scripts` | no package runs code during the build |
| embedding model inside the image | starts without internet, and every copy is identical |
| non-root, read-only, all capabilities dropped | a break-in can't change the program |
| `slim`, not Alpine | the embedding runtime needs glibc |

It's 782 MB, mostly Node and the embedding runtime.

**Liveness is not readiness.** `/healthz`: is the process alive? `/readyz`: can it serve? Readiness
reports Redis but doesn't require it. Requiring it would take every copy out of service over
something the service is designed to live without.

**Stopping politely.** `server.close()` waits for open requests, and a live stream never ends by
itself. So streams are ended first. Workers get 12 seconds to finish the job in hand.

## 8. The gate

| Exit code | Meaning |
|---|---|
| 0 | ship it |
| 1 | something is wrong |
| 2 | **couldn't tell**: no API key, or rate limited |

Two details that matter: the exam runs with the **cache off**, or a second run grades the first
run's answers. And it starts from **clean data**, or it grades an older build's.

I checked that it can fail. Against a fake model that mostly answered "28 days", it scored 6 of 10
and said `DON'T SHIP`.

> ⚠️ It should have been 5. Project 06's overtime question accepts any answer containing `2`, and
> "28 days" does. **A weak question hides until something wrong gives an answer.**

## 9. What isn't solved

- **The final build has no complete real-model gate run yet.** An earlier build passed 10 out of 10. After
  the prompt changed, 9 of 9 answered exam questions were right, then the free daily limit ran out. One exam
  question and the gate's injection, cache and ordinary-request checks have only been run against a scripted
  stand-in model on this build.
- **One machine.** No TLS, no backups, no second Postgres. Outside demo mode the login cookie needs
  HTTPS, so put a reverse proxy in front.
- **The shared cache can repeat personal details.** "I'm Priya, grade 7, how much leave?" could be
  answered by name, and that answer served to someone else who asks in nearly the same words.
- **One question per case.** No follow-ups.
- **Access keys don't expire**, and there's no single sign-on.
- **The prices are placeholders** (project 03), so the budget's mechanism is real and its dollars
  aren't.
- **The exam is small**: 10 questions on a 4-page handbook. It catches breakage, not subtle decline.

---

## Where things live

| File | What it is |
|---|---|
| [agent.js](src/agent.js) | the loop: cache, hold, draft, check, checkpoint |
| [store.js](src/store.js) | the filing cabinet |
| [evidence.js](src/evidence.js) | the checks on an answer |
| [budget.js](src/budget.js) | reserve, settle, release |
| [cache.js](src/cache.js) | what may be reused, and for how long it counts |
| [llm.js](src/llm.js) | one model call, the watchdog, the backup model |
| [live.js](src/live.js) | everything that goes through Redis |
| [auth.js](src/auth.js), [mcp.js](src/mcp.js), [server.js](src/server.js) | the front desk and its second door |
| [worker.js](src/worker.js), [setup.js](src/setup.js) | the operator, and the one-time preparation |
| [gate.js](scripts/gate.js) | ship it, or not |
