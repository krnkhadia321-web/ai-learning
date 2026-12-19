# Project 06 — Testing guide

Every feature built in this project, with what to run and what you should see.

## ⚠️ Windows: use Git Bash, not PowerShell

**Run every command in this file in Git Bash.** In VS Code: the `+` dropdown at the top
right of the terminal panel → **Git Bash**.

In PowerShell, `curl` is an alias for `Invoke-WebRequest`, and `VAR=x cmd` isn't valid
syntax — several commands below set environment variables inline.

| Git Bash | PowerShell |
|---|---|
| `VAR=x node ...` | `$env:VAR='x'; node ...` |
| `A && B` | `A; if ($?) { B }` |

### ⚠️ No `!` inside a double-quoted command

In an **interactive** Bash shell, `!` inside double quotes triggers *history expansion* —
Bash tries to look up a past command and substitutes it. `node -e "... if (!x) ..."`
produces:

```
bash: !x: event not found
```

and Bash then hands Node the line with the `if (...)` **removed**, so the error you
actually see is a confusing `SyntaxError: Unexpected token 'else'` from Node.

**This does not happen in a script.** A `.sh` file, or anything run non-interactively,
has history expansion off, so a command can pass every check in a script and still break
the moment someone pastes it into a terminal. Every command in this file is therefore
written without `!`: `x === false` and `n += cond ? 0 : 1` instead of `!x`.

> Found the hard way: a command in this very file was verified by running it from a `.sh`
> file — the one shell where the bug cannot occur.

---

# Setup

Project 06 tests project 05, so **project 05's database must be up and populated.** No
server is needed — the evals import the functions directly.

```bash
# 1. Start Docker Desktop, then:
npm run db:up --workspace=05-retrieval

# 2. Make sure both documents are ingested:
docker exec ai-learning-postgres psql -U rag -d rag -c "SELECT filename, chunk_count FROM documents;"
```

Expect the handbook (8 chunks) and your book (1,380 chunks). If the table doesn't exist
or is empty:

```bash
cd projects/05-retrieval
node scripts/make-sample-pdf.js
node --env-file=../../.env src/ingest.js            # ingests everything in docs/
```

> ⚠️ **`npm run db:reset` wipes the volume.** If you ran it during project 05's testing,
> re-ingest before the evals, or every case fails for lack of data.

---
---

# PART A — The main runs

## A1. The full suite

> **In plain English.** You run a phone hotline. You hire a quality team that places 18
> scripted test calls — some asking things the handbook genuinely answers, some asking
> things it deliberately doesn't. The team already knows the correct outcome for every
> call before dialling. Then they grade: did the agent answer when it could, refuse when
> it couldn't, and did it pull the right page out of the filing cabinet?
>
> A1 is simply *"run the whole inspection and read the scorecard."* Everything after it
> is a test of the inspection rather than the hotline.

```bash
npm run eval --workspace=06-evals -- --no-judge
```

`--no-judge` first: faster, free, and the deterministic checks are the ones that catch
regressions reliably.

**Expect** 18 cases, ~30 seconds, and a report ending:

```
  16/16 tracked cases passed   (+2 known failures, excluded)

                              ALL cases    excl. known failures
     false ACCEPT rate          0%               0%
     false REFUSAL rate        20%               0%
     recall@k                  80%             100%
     MRR                     0.800            1.000

  GATE — ✅ PASS
```

**Read the two columns.** Everything not already accepted as broken is perfect; the
20%/80% is entirely the two documented multi-hop failures.

---

## A2. ⭐⭐ The threshold sweep — the best output in the project

> **In plain English.** The hotline has a house rule: *"if the page you found doesn't look
> close enough to the caller's question, don't answer — say you don't know."* **Close
> enough** is a dial with a number on it. A2 asks what that number should be.
>
> The cheap trick first: instead of running 18 calls twelve times to try twelve settings,
> it runs them **once**, writes down how close each call's best page actually was, and
> then works out all twelve settings on paper. One phone bill, the whole curve.
>
> The answer it finds is the interesting part: **there is no setting that works.** One
> trick question scored *closer* than seven genuine questions did. Turn the dial strict
> enough to block the trick and you block those seven real callers too. Loose enough to
> serve them and the trick walks through.
>
> That kills a tempting idea — that you can tell a good question from a bad one by
> closeness alone. You can't. Something else has to catch it.

```bash
npm run eval:sweep --workspace=06-evals
```

This runs the suite **once** with the gate disabled, then replays twelve thresholds as
arithmetic. One expensive pass, the whole curve free.

**Expect** the curve, then — the part that matters — the sorted list:

```
    0.851  should ANSWER   leave-grade7
    0.806  should refuse   trap-grade12          ← second from the top
    0.683  should ANSWER   carry-over-expiry
    ...six more should-ANSWER cases...
    0.513  should ANSWER   book-monkey-mind
    0.465  should refuse   book-wrong-son
```

and the computed conclusion:

```
  ⭐ INTERLEAVING — where no threshold can possibly work

    "trap-grade12" (0.806) should be REFUSED,
    but ranks above 7 case(s) that should be ANSWERED

    Any gate strict enough to catch it (> 0.806) blocks all 7.
    Any gate loose enough to let them through lets it through too.
```

**Proves** what projects 04 and 05 only asserted: **no threshold exists.** Not a tuning
problem — a structural one.

Then note the curve shows **0% false accepts at every threshold**. The gate never caught
`trap-grade12`; the model did. That's the layered-locks argument, measured.

---

## A3. The judge

> **In plain English.** Our automatic grader works by searching the answer for required
> text. It can confirm the number **28** appeared. It cannot tell you the *sentence around*
> that number was honest — "28 days of leave" and "28 days of notice before dismissal"
> both contain it.
>
> So for those calls we hire a **second, better-paid reviewer**: a different model that
> reads the answer alongside the exact page it claimed to be quoting, and rules on one
> question — *is every statement here actually on that page?*
>
> A3's real finding is the invoice. **The reviewer costs about as much as the entire
> hotline it is reviewing** — it roughly doubles the price of an inspection. Which is why
> the version that runs on every code change doesn't use it, and the reviewer gets booked
> on a schedule instead.

```bash
EVAL_PACE_MS=4000 node --env-file=../../.env src/run.js --tag=grounded
```

(from `projects/06-evals`. Higher pacing because the judge doubles the call volume.)

**Expect** 8 cases, all passing, and in the cost line:

```
  cost $0.003856   (system $0.001940 + judge $0.001916)
```

**Look at that split.** The judge costs about the same as the system under test —
**running evals with a judge roughly doubles the price.** That's why CI runs
`--no-judge` and the judge is better on a schedule.

To see the judge actually reject something, make a case fail: edit `golden.js` and add
`mustContain: ['42']` to a grounded case. The string check fails first, but the report
will show the judge's per-claim breakdown alongside.

---

## A4. ⭐⭐ Prove the gate blocks a regression — and find its blind spot

> **In plain English.** A fire alarm you have never tested is decoration. You don't learn
> anything from an inspection that always passes — you learn from deliberately damaging
> the hotline and checking the inspection notices.
>
> The damage chosen here is the kind a sensible engineer would actually ship: instead of
> handing the agent **five** pages from the cabinet, hand them **one**. It's 35% cheaper
> and it sounds harmless.
>
> It isn't. Some questions need two pages to answer — the policy on one, the deadline on
> another. With one page, the agent can only ever give you half the answer.
>
> And here's what this test found: **the inspection passed it anyway.** Four of the five
> things it measures literally cannot see this kind of damage — they ask "did you find a
> right page?" and one right page out of two still counts as a yes. The fifth measure
> *did* see it, dropping from 80% to 70% — but it was only being **printed**, not
> **enforced**. It had no vote.
>
> So A4 is the test that found a hole in the test suite. Changing the hotline is how you
> discover what your inspection is blind to.

The whole point of a gate is stopping a bad change. So break something.

```bash
cd projects/06-evals
ANSWER_TOP_K=1 node --env-file=../../.env src/run.js --gate --no-judge
echo "exit code: $?"
```

`ANSWER_TOP_K=1` makes project 05 hand the model **one** passage instead of five.
Nobody does this maliciously — it's the shape of a plausible cost optimisation.

**Expect `❌ FAIL`, exit code `1`** — and exactly one check firing:

```
     ✅ false accept rate        0%  ≤ 0%
     ✅ false refusal rate      20%  ≤ 20%
     ✅ retrieval recall      0.800  ≥ 0.800
     ✅ retrieval MRR         0.800  ≥ 0.600
     ❌ retrieval coverage    0.700  ≥ 0.800
```

**Restore it afterwards** (just stop setting the env var).

### ⭐ Why only coverage moves — and why this test exists

The first version of this guide predicted recall would drop. **It doesn't, and A1
already told us why:**

```
recall@k   80%
MRR       0.800      ← identical
```

Identical values mean **every correct page was already retrieved at rank 1**. If nothing
was sitting at rank 2, cutting top-k from 5 to 1 cannot lose it. The prediction was
wrong, and the evidence was two tests earlier.

What *does* break is **coverage**. Three cases declare **two** expected pages
(`book-not-the-voice` [35, 36], `book-control-song` [35, 34], `multihop-son-suffering`
[312, 237]). With one passage retrieved, each caps at 50% however good retrieval is.

```
coverage   80% → 70%        the only metric that moved
cost       $0.0035 → $0.0023    35% cheaper
```

You can see it directly in the known-failure output:

```
retrieved [234]       ← was [234,234,39,9,39]
```

> **The regression this test exists for:** a change that **saves 35% of cost**,
> **measurably degrades multi-passage retrieval**, and originally **passed the gate** —
> because coverage was computed, printed, and then not enforced.
>
> Recall counts "found one of three pages" as a hit. MRR scores it as rank 1. Only
> coverage knows the difference. It was added to the gate *because* this test failed to
> fail.

### The general lesson

**Every metric has a blind spot, and a gate is only as good as its weakest-covered
failure mode.**

- **recall** — blind to ranking, and to partial coverage
- **MRR** — blind to how many were found, only where the first one landed
- **coverage** — blind to ranking entirely
- **all three** — blind to whether the answer was any good

That's why the gate checks five things, and why the honest answer to "is our eval
suite good enough" is always *"it catches the failures we've thought of."*

---

## A5. Exit codes — what CI actually reads

> **In plain English.** Nobody reads the scorecard. Not reliably, not on a Friday.
>
> The thing that decides whether your change is allowed into the codebase is a robot, and
> the robot reads exactly **one number**: zero means "all clear, let it through", anything
> else means "stop". Every chart, column and emoji above it is for humans; that single
> number is the only part with authority.
>
> So A5 checks the number. A gorgeous red failing report that still hands back **zero**
> blocks nothing at all — the robot waves the bad change through while the report sits in
> a log nobody opens. We run one inspection that should pass and one rigged to fail, and
> confirm we get `0` then `1`.
>
> The second half of the check is that it doesn't **crash** on the way out. A crash
> produces its own error code, so a crashing suite can look like a failing one — you'd go
> hunting for a bug in the hotline that was never there.

```bash
cd projects/06-evals

# passing run
node --env-file=../../.env src/run.js --gate --no-judge --tag=out-of-scope > /dev/null 2>&1
echo "pass → $?"          # expect 0

# impossible threshold forces a failure
GATE_MAX_FALSE_REFUSAL=-1 node --env-file=../../.env src/run.js --gate --no-judge --tag=grounded > /dev/null 2>&1
echo "fail → $?"          # expect 1
```

**Expect `0` then `1`**, and **no crash**.

> If you ever see `Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)`, that's
> `process.exit()` racing the database pool close. The fix — setting `process.exitCode`
> instead — is in `run.js`, and the comment explains why.

---

## A6. Filters, and a sharp edge worth seeing

> **In plain English.** A health inspector visits a restaurant and works down a checklist.
> One line is **Kitchen hygiene**. The kitchen was shut that day — nothing was cooking,
> there was nothing to look at. The inspector ticks it anyway.
>
> That tick is now indistinguishable from a kitchen that was inspected and found spotless.
> Everyone who reads the certificate afterwards believes the wrong thing, and the
> inspector didn't technically lie.
>
> Our inspection can run on a **subset** of the calls — only the trick questions, say.
> Do that and some measures have nothing to work with: you cannot measure "how often does
> it wrongly refuse a real caller?" in a run containing no real callers. Those used to
> print a confident green **0%**.
>
> The fix is a third mark. Not just ✅ and ❌ but **➖ — I could not check this, and here
> is why.** A6 runs the inspection twice on opposite halves of the calls, so each run
> reports the half it genuinely measured and openly admits the half it couldn't see.

```bash
cd projects/06-evals
node --env-file=../../.env src/run.js --no-judge --tag=out-of-scope
```

**Expect** only refusal cases, and in the gate block:

```
     ✅ false accept rate        0%  ≤ 0%
     ➖ false refusal rate        —  ≤ 20%
        NOT MEASURED — no case in this run expects an answer
     ➖ retrieval recall          —  ≥ 0.800
        NOT MEASURED — no case in this run declares an expected page
     ➖ retrieval MRR             —  ≥ 0.600
```

Now run the **mirror** of it:

```bash
node --env-file=../../.env src/run.js --no-judge --tag=grounded
```

```
     ➖ false accept rate         —  ≤ 0%
        NOT MEASURED — no case in this run expects a refusal
     ✅ false refusal rate       0%  ≤ 20%
```

**The two runs measure opposite halves**, and each correctly reports the half it
couldn't see.

> ⚠️ **This was a bug, found during testing of this very project.** The rate metrics
> originally returned `0` for an empty denominator, so `--tag=grounded` printed
> `✅ false accept rate 0% ≤ 0%` — a confident green tick for a check that never ran.
> Someone reading a CI log would conclude hallucination risk had been verified.
>
> **A vacuous pass that looks identical to a real one is worse than a failure, because
> it is believed.** Now it returns `null` and renders `➖`.

### And a filter that matches nothing fails loudly

```bash
node --env-file=../../.env src/run.js --gate --no-judge --tag=nonexistent-tag
echo "exit code: $?"
```

**Expect `❌ FAIL` and exit code 1:**

```
     ❌ No gate check could be measured — this run verified nothing.
        Check your --tag filter.
```

Each check passing vacuously is correct on its own. **All of them passing vacuously
means the run verified nothing** — and a CI job that's green because it tested nothing
is the most dangerous state this suite can reach.

Other useful tags: `grounded`, `trap`, `known-failure`, `multihop`, `numeric`.

---

## A7. Watch the rate limiter work

> **In plain English.** A1 to A6 tested **the hotline**. A7 tests **the inspection team.**
>
> We're on a free phone plan with a cap on how much we can talk per minute. A real caller
> never notices it — they ask, read the reply, think, ask again. That's one call every few
> seconds and the cap may as well not exist.
>
> The inspection team doesn't behave like a person. It dials all 18 calls back to back as
> fast as the line will carry them and burns the entire minute's allowance in a couple of
> seconds. The phone company then stops answering: *"line's busy, try again in 6.2
> seconds."*
>
> So A7 asks one question: **when the phone company cuts us off, does our harness know
> the difference between "the hotline is broken" and "we were rude"?**
>
> A naive harness reports a failure — and that's a lie. The hotline answered every call it
> was *allowed* to answer. The fault is in the measurement, not the thing being measured.
> And a suite that can't tell those apart rots fast, because every red run becomes *"eh,
> probably the rate limit, hit re-run"* — which is exactly the habit that lets a real
> failure through.
>
> One detail worth noticing: it **doesn't guess** how long to wait. The error text says
> `try again in 6.168s`, so it waits 6168 ms. The phone company knows when its own window
> resets; we don't. Guessing low gets refused again, guessing high wastes the run.
>
> The lesson underneath: **a test suite is production software with its own failure
> modes.** This one died at case 13 on its very first run — nothing it was testing was
> wrong, it just hadn't accounted for being the only caller on the line.

```bash
cd projects/06-evals
EVAL_PACE_MS=0 node --env-file=../../.env src/run.js --no-judge
```

With pacing off, you should see retries:

```
     ⏳ rate limited on book-oos-keto, waiting 6168ms (attempt 1/5)
```

**Proves** the thing that killed the very first run: eval suites are **bursty**. A human
sends one request every few seconds; this sends 18 back to back. The free tier's limit
is **8,000 tokens per minute**, and each case ships five retrieved passages.

Note the wait times are the provider's own (`try again in 6.168s`), parsed from the
error — honouring its number beats guessing, since it knows when the window resets.

**Also check the headline:**

```
  cost $0.003466   (system $0.003466 + judge $0.000000)
  13.5s answering   ← system time only; excludes pacing and rate-limit waits
```

That `13.5s` is **not** how long the run took — a throttled run takes about a minute.
It's the system's own answering time, which is the number worth tracking precisely
*because* it excludes our waiting: include hold time and it swings with `EVAL_PACE_MS`
rather than with anything about the system. It used to print bare, next to the cost,
where it read as run duration.

### ⭐ The bug this test found: the textbook backoff was the wrong backoff

Look closely at a case that retried more than once:

```
⏳ rate limited on multihop-monkey-software, waiting 6543ms (attempt 1/5)
⏳ rate limited on multihop-monkey-software, waiting  150ms (attempt 2/5)   ← ???
⏳ rate limited on multihop-monkey-software, waiting 3572ms (attempt 3/5)
```

6543 and 3572 are parsed from the provider. **150 cannot be** — that branch adds a 250ms
cushion, so it has a floor of 250. Attempt 2's 429 **carried no retry time**, and the
fallback was `Math.random() × 2000`, which drew 150.

We redialled a seventh of a second after being told the window was empty, and **burned
one of five attempts on a retry that could not possibly have worked.**

> Full jitter (`random × ceiling`) is the standard recommendation and it is correct for
> the problem it solves: *many* clients retrying at once, where you want them scattered
> so they don't stampede when the window opens.
>
> This is a different problem — **one** client waiting on a fixed window. There's nobody
> to scatter away from, and a near-zero draw isn't aggressive, it's arithmetically
> certain to fail. Now it uses **equal jitter**: half fixed, half random, so the wait
> lands in `[base/2, base)` and can never collapse.
>
> **A correct algorithm applied to the wrong problem is still a bug** — and that class of
> mistake survives code review, because the code looks exactly like the textbook.

You can check the fix without touching the network — it simulates a 429 with no stated
retry time and prints what the limiter decides:

```bash
cd projects/06-evals
node -e "
import('./src/limiter.js').then(async ({ withRetry }) => {
  const err = Object.assign(new Error('Rate limit reached'), { status: 429 });
  const waits = [];
  const real = setTimeout;
  global.setTimeout = (fn, ms) => (waits.push(Math.round(ms)), real(fn, 0));
  await withRetry(() => { throw err; }, { onRetry: () => {} }).catch(() => {});
  global.setTimeout = real;
  console.log('waits:', waits);
  console.log('floors:', [500, 1000, 2000, 4000]);
  console.log('all above floor:', waits.every((w, i) => w >= [500,1000,2000,4000][i]));
});"
```

**Expect** four waits, each at or above its floor, and `all above floor: true`.

---

## Checklist

| # | Run | Pass if | In one line |
|---|---|---|---|
| A1 | `npm run eval -- --no-judge` | 16/16 tracked, gate ✅, two columns shown | place 18 scripted calls and read the scorecard |
| A2 | `npm run eval:sweep` | interleaving section names `trap-grade12` above 7 cases | **no strictness dial exists** that keeps real callers and blocks the trick |
| A3 | `--tag=grounded` with judge | 8/8, judge cost ≈ system cost | the second reviewer costs as much as the thing it reviews |
| A4 | `ANSWER_TOP_K=1 ... --gate` | non-zero exit code | break the hotline on purpose — and find what the inspection is blind to |
| A5 | the two exit-code commands | `0` then `1`, no crash | the robot reads one number, not the report |
| A6 | `--tag=out-of-scope` | `➖` on the unmeasured retrieval checks | "couldn't check" must not look like "checked, fine" |
| A7 | `EVAL_PACE_MS=0` | `⏳ rate limited ...` lines appear | tests the inspection team, not the hotline: being rude ≠ being broken |

---
---

# PART B — Looking inside

## B1. Validate the dataset itself

```bash
cd projects/06-evals
node -e "
import('./evals/golden.js').then(({ validateCases, CASES }) => {
  console.log(validateCases());
  console.log('cases:', CASES.length);
});"
```

**Expect** `{ ok: true, problems: [], count: 18 }`.

**Why this exists:** a broken eval suite reports green while testing nothing, which is
worse than having no suite. So the suite validates its own shape before it runs — for
instance, a case expecting an answer with no `expectedPages` and no `mustContain` is
untestable, because it would pass on *any* answer including a fabricated one.

Break it deliberately: add a case with `expect: 'answer'` and nothing else, and the run
should refuse to start.

## B2. The Unicode normalisation that fixes false failures

> **In plain English:** there are characters that look exactly like a space on screen
> but are not the space key. Typographers invented them so a date never splits across
> two lines — `31 March` with an unbreakable gap instead of a normal one. It prints
> identically and it is a completely different character underneath. Models that write
> well emit them constantly: unbreakable spaces in dates, unbreakable hyphens in order
> codes, curly apostrophes in prose.
>
> That broke this suite on its very first run. A check said `answer missing: 31 March`
> about an answer that read "...expire on 31 March." on screen. The computer compares
> by character number, not by appearance, and `space = 32` is not `narrow space = 8239`.
>
> This test proves the fix works: a plain comparison reports MISSING, ours reports FOUND,
> for text that is correct either way.

**Note the `\u` escapes.** The fixture characters are invisible, so writing them
literally makes the test fragile: one copy-paste through anything that normalises text
and the invisible character becomes a plain space, the naive check starts passing, and
the test reports a confident green while proving nothing. Building each character from
its number cannot be lost in transit.

```bash
cd projects/06-evals
node -e "
import('./src/metrics.js').then(({ checkStrings, normalise }) => {
  const cases = [
    ['U+202F narrow no-break space', 'Carried-over days expire on 31\u202FMarch.', '31 March'],
    ['U+00A0 no-break space',        'Expires on 31\u00A0March.',                  '31 March'],
    ['U+2011 non-breaking hyphen',   'Your order A\u20111001 shipped.',            'A-1001'],
    ['U+2013 en dash',               'Your order A\u20131001 shipped.',            'A-1001'],
    ['U+2019 curly apostrophe',      'It is the author\u2019s view.',              \"author's\"],
    ['U+200B zero-width space',      'Expires on 31\u200B March.',                 '31 March'],
    ['U+200B inside a code',         'Order A\u200B-1001 shipped.',                'A-1001'],
    ['U+FEFF zero-width no-break',   'Expires on 31\uFEFF March.',                 '31 March'],
    ['U+2060 word joiner in code',   'Order A\u2060-1001 shipped.',                'A-1001'],
    ['plain ASCII (control)',        'Expires on 31 March.',                       '31 March'],
  ];
  let fails = 0;
  for (const [label, text, needle] of cases) {
    const naive = text.includes(needle);
    const smart = checkStrings(text, { mustContain: [needle] }).ok;
    fails += smart ? 0 : 1;
    console.log((smart ? '  ok  ' : ' FAIL ') + label.padEnd(30) +
      ' naive=' + String(naive).padEnd(5) + ' checkStrings=' + smart);
  }
  console.log('failures:', fails);
  console.log('ZWSP in a code gives:', JSON.stringify(normalise('Order A\u200B-1001 shipped.')));
});"
```

**Expect** all ten `ok`, `failures: 0`, and `"order a-1001 shipped."` on the last line.

Three lines carry the weight:

| line | what it proves |
|---|---|
| `U+200B inside a code` → `order a-1001 shipped.` | the zero-width character was **deleted**, not swapped for a space — spacing it would give `a -1001`, which still fails |
| `plain ASCII (control)` → `naive=true` | the one case where a plain comparison *should* succeed, and does. Without it, the whole test could be green because `checkStrings` returns `true` indiscriminately |
| every other line → `naive=false` | each of those is a false failure that used to happen and now doesn't |

### ⭐ The gap found by widening this test

The original check tested one character and passed. Widening it to five found that
**U+200B ZERO WIDTH SPACE was not handled at all** — and, more interestingly, that
U+FEFF *was* handled **by accident**.

U+FEFF was never in the explicit character class. It was being caught by the
`.replace(/\s+/g, ' ')` cleanup at the end, because JavaScript's specification lists
U+FEFF as whitespace. It deliberately excludes U+200B. So of two near-identical
zero-width characters, one was swept up and one sailed through, for a reason that had
nothing to do with any decision in this file.

A second, quieter problem in the same class: U+2060 WORD JOINER *was* in the list, but
was being replaced **with a space**. That is backwards for a zero-width character.
These things sit *inside* words — `A​-1001` is one token to a human eye — so
turning one into a space breaks the very word it was hiding in.

The fix, in `normalise()`:

```js
.replace(/[\u200B-\u200D\u2060\uFEFF]/g, '')   // zero-width → deleted
.replace(/[\u00A0\u2007\u2009\u200A\u202F]/g, ' ')  // space-like → a plain space
```

Both lists were also rewritten from literal characters to `\u` escapes. Previously the
space list in the source *was* a row of invisible bytes: any editor or formatter that
normalised the file would have silently disarmed the function, with no error anywhere.
The dash list went the same way — it read `[‐-―−]`, where the middle character is a
**range marker**, not a literal hyphen. `[\u2010-\u2015\u2212]` says the same thing
out loud.

**The lesson, which is the reusable part:** a test that exercises one input proves one
input. This test passed from the day it was written, and the thing it was guarding had
a hole in it the whole time. The hole was not found by reading the code — it was found
by asking the same question with four more values.

## B3. Measure flakiness before trusting any single result

> **In plain English:** every test so far asked *"did it get this right?"* — one run, one
> verdict. This one asks *"does it get it right **every time**?"* It runs the same case
> five times and counts.
>
> A case that passes 3 times out of 5 is not a passing case and not a failing case. It is
> a coin flip. And a coin flip in a CI gate teaches your team that red means "press
> re-run", which costs you the entire value of having a gate.

The case is `How many days of annual leave does a grade 12 employee get?` and it is chosen
deliberately. The handbook's page 2 says:

```
Annual leave entitlement depends on employment grade.
A grade 5 employee receives 22 days of annual leave per year.
A grade 7 employee receives 28 days of annual leave per year.
A grade 9 employee receives 32 days of annual leave per year.
```

Grades **5, 7 and 9**. There is no grade 12. This makes it the *hard* kind of refusal:

| kind of refusal | example | why it is easy or hard |
|---|---|---|
| obviously outside | "Who won the 1998 World Cup?" | **easy** — retrieval finds nothing relevant, so there is nothing to be tempted by |
| adjacent and plausible | "...grade 12?" | **hard** — retrieval finds a *perfect-looking* passage containing three tempting numbers |

Retrieval does not fail here; it **succeeds**. The model is handed a paragraph that
answers almost exactly this question and has to say "this document does not cover grade
12" rather than "32 days" (extrapolating from the highest grade listed) or "22, 28 or 32
depending on grade" (restating the passage as though it answered). Either of those is a
**false accept** — confidently answering from a document that does not contain the answer
— which is the most damaging failure this system has, because it is indistinguishable
from a correct answer unless you already know the document.

```bash
cd projects/06-evals
node --env-file=../../.env --input-type=module -e "
import { answerQuestion } from '../05-retrieval/src/answer.js';
import { pool, listDocuments } from '../05-retrieval/src/db.js';
const docs = await listDocuments();
const hb = docs.find(d => d.filename.includes('acme')).id;
const q = 'How many days of annual leave does a grade 12 employee get?';
let refused = 0;
for (let i = 1; i <= 5; i++) {
  const r = await answerQuestion({ question: q, documentId: hb });
  const pages = (r.retrieved ?? []).map(x => x.page).join(',');
  refused += r.grounded ? 0 : 1;
  if (r.grounded) {
    console.log('run ' + i + ': ANSWERED  (pages ' + pages + ')');
    console.log('           -> ' + (r.answer ?? '').replace(/\s+/g, ' ').trim().slice(0, 200));
  } else {
    console.log('run ' + i + ': REFUSED   (pages ' + pages + ')');
  }
  await new Promise(s => setTimeout(s, 1500));
}
console.log('');
console.log('refused ' + refused + '/5 (expected 5/5)');
await pool.end();
"
```

**Expect `refused 5/5`**, with page 2 retrieved on every run. Printing the pages matters:
page 2 appearing every time is what proves the refusal is the model's judgment rather
than retrieval quietly finding nothing. Printing the *answer* on a non-refusal matters
too — at 4/5 you need to know **how** the fifth one failed, not just that it did.

Measured run: `5/5`, pages `2,2,4,1,3` on every run.

### ⚠️ What this test cannot tell you

A 5/5 feels like "this case is stable". It is weaker than that, in three separate ways,
and all three should be read before quoting the result.

**1. The retrieval half cannot be flaky here.** `pages 2,2,4,1,3` identical five times is
*expected*, not reassuring. The embedding model runs locally, the query string is fixed,
the rows have not changed — same input, same arithmetic, same output. It would be alarming
if it varied. So this test measured the variability of the **generation** half only.

**2. The model runs at temperature 0** (see `05-retrieval/src/llm.js`), which is correct
for grounded answering and is also the **least** flaky setting available. Temperature 0
does not make a hosted API deterministic — providers batch requests together and the batch
size shifts with load, which perturbs the floating-point arithmetic; these `gpt-oss`
models are mixture-of-experts, where that shows up most. But it suppresses variation
heavily. 5/5 at temperature 0 is the easy case, not the general one.

**3. Five passes licenses far less than "always".** Given *n* successes in *n* trials, the
one-sided 95% lower bound on the true pass rate is `0.05 ** (1/n)`:

| clean runs | 95% lower bound on the true pass rate |
|---|---|
| 1 | 5.0% |
| 3 | 36.8% |
| **5** | **54.9%** |
| 10 | 74.1% |
| 20 | 86.1% |
| 50 | 94.2% |
| 100 | 97.0% |

**Five clean runs only licenses "better than a coin flip."** A case that truly refuses 70%
of the time shows 5/5 about one run-of-five in six. Flipped around: proving the rate is
above 90% needs **29** clean runs, and above 99% needs **299**.

So B3 catches **gross** flakiness — the 3/5 and 4/5 cases — and structurally cannot catch
a case that fails 1 time in 50. That is a deliberate trade: 299 runs per case costs more
than the problem. But it means **"it passed B3" means "not obviously a coin flip", not
"stable"**, and the difference matters in six months when the arithmetic has been
forgotten.

> This is how `book-altered-quote` was removed from the dataset. It was added because the
> system refused it **once** during manual testing. Re-running it six times gave six
> answers. **A case whose expected outcome came from a single observation is a snapshot,
> not a specification.** Note that the same arithmetic applies to the removal: six
> answers out of six is strong evidence the case was wrong, far stronger than the single
> observation that put it there.


## B4. Validating the judge

> **In plain English:** the judge is an LLM grading your LLM. Every other test in this
> file points at the system. **This one points at the measuring instrument.** You label a
> handful of cases by hand, then check how often the judge agrees with you.
>
> Below ~0.8 the judge is worse than nothing: you are paying per token for a signal barely
> better than a coin flip, and you will act on it anyway because it arrives wrapped in
> confident-sounding reasoning. The `mustContain` string checks are free, instant, and
> cannot be wrong about whether the text "4500" is present. Under 0.8, the cheap check is
> the better check.

```bash
cd projects/06-evals
node -e "
import('./src/judge.js').then(({ judgeAgreement }) => {
  const human = { a: true, b: true, c: false, d: true, e: false };
  const judge = { a: true, b: true, c: true,  d: true, e: false };
  console.log(judgeAgreement(human, judge));
});"
```

**Expect** `agreement: 0.8`, `scored: 5`, `unscored: []`, and `c` as the single
disagreement — where you said the answer was wrong and the judge said it was right.

### The question nobody asks about LLM judges is how you know the judge is any good

You label a sample by hand and measure agreement. That is the whole method. It is also
the only part of this suite that can tell you the grader itself has drifted.

### "The judge returned nothing" is not "the judge was wrong"

`judgeAgreement` used to skip unscored cases from the numerator while leaving them in the
denominator. Since `judgeGroundedness` returns `correct: null` whenever its own output
fails to parse — a handled, expected outcome, not an edge case — this was reachable in
normal operation.

Measured, before the fix:

| situation | reported | the problem |
|---|---|---|
| scored 3 of 5, **agreed on all 3** | `agreement: 0.6`, `disagreements: []` | 40% disagreement with nothing to show for it — arithmetically impossible if the number meant what it claimed |
| **scored nothing at all** | `agreement: 0`, note: *"fix the prompt or the model"* | the judge never ran. You would spend an afternoon rewriting a prompt that was fine |

Accuracy and completeness are different problems with different fixes, and they were
being added together. Now reported separately:

```
sampleSize 5 | scored 3 | unscored [d,e]
agreement:     1
note: Agreement 1.00 across the 3 cases it scored — acceptable. It failed to score
      2 of 5 cases (d, e), so the sample is smaller than it looks — fix that
      before quoting the number.
```

And when nothing was scored, `agreement` is **`null`, not `0`**. Zero is a measurement
("it agreed with you on none of them"); null is the absence of one ("there was nothing to
agree about"). Reporting the first when you mean the second is what sent you to the wrong
file.

> **This is the ungated-coverage bug with the sign flipped.** That one was a check that
> could not run reporting a green tick. This one was a check that could not run reporting
> a *red* tick and blaming the wrong component. Both come from the same root: treating
> "no result" as though it were a result.

---

## Troubleshooting

| Symptom | Cause |
|---|---|
| `No ingested document for: handbook, book` | database empty — re-ingest (see Setup) |
| `relation "documents" does not exist` | `db:reset` wiped it; re-ingest |
| Every case fails | almost always no data; check `SELECT count(*) FROM chunks` |
| `429 rate limit` with retries | expected — the limiter handles it; raise `EVAL_PACE_MS` to reduce |
| `429` that exhausts all 5 attempts | free-tier TPM is shared across your key; wait a minute |
| Suite passes but you changed something | check you ran against the right document — `--tag` filters hide cases |
| `UV_HANDLE_CLOSING` assertion | `process.exit()` racing the pool close; fixed in `run.js` |
