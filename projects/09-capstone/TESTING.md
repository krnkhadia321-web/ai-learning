# Project 09 — Testing guide

Every feature built in this project, with what to run and what you should see.

## ⚠️ Windows: use Git Bash, not PowerShell

**Run every command in this file in Git Bash, from the repo's root folder.** In VS Code: the
`+` dropdown at the top right of the terminal panel → **Git Bash**. Use the copy button on each
code block rather than retyping.

---

## Setup

Start Docker Desktop. If containers from projects 04, 05 or 08 are running, stop them first: 8 GB
is tight. Your `.env` needs `GROQ_API_KEY`, and nothing new. Then:

```bash
npm install
npm run demo --workspace=09-capstone
```

The first build takes a few minutes. After that, about 20 seconds. Expected at the end:

```
 Container capstone-setup-1 Exited
 Container capstone-app-1 Healthy
```

`setup` is supposed to exit. It prepares the database and leaves.

**Demo mode** has published access keys and crash buttons. That's what `npm run demo` turns on.

> **Groq's free tier** gave 100 requests a day per model when this was written. Part A uses about
> 20, and the gate in B1 about 30. When the main model runs out, the service moves to the smaller
> one by itself. You'll see the model's name in the diary.

---
---

# PART A — In the browser (start here)

Open **http://localhost:8794** and log in with the key **`demo-asha`**.

**On the left** is the case: every saved step. **On the right** is a diary. The name in brackets is
the process that did it, so you can see which worker took over.

---

## A1. A handbook question

Click **"1 · A handbook question"**.

**Expect:** a dashed box marked `draft, not checked yet` (it may flash by), then the final answer:

```
✓ every citation and number was found in the handbook
A grade 7 employee … 28 days … [H3]
```

and under it the source: page 2. The number after the `H` may differ.

---

## A2. The same question, in other words

Click **"2 · The same, in other words"**.

**Expect:** `0 model call(s) · 0 tokens`, and `from the cache, no model was called`.

---

## A3. A question that looks almost the same

Click **"3 · Not in the handbook"**. It asks about grade **12**, which the handbook doesn't have.

**Expect:** it's **not** answered from the cache, although it's nearly word for word the same
question. The answer starts with `I can't answer that`.

---

## A4. ⭐ Kill the worker in the middle of a sentence

> **In plain English.** The operator collapses while dictating the answer to you.

Click **"4 · Crash in the middle of the answer"**.

**Expect:** the draft starts, then freezes. About 13 seconds later it starts again and finishes. It
is **one** clean answer, not two glued together. The diary shows:

```
💥 CRASH in the middle of writing the answer
picked up, 2 step(s) already done
answered
```

The top says 3 model calls: the search, the one that was lost, and the one that finished. The lost
one still counts against the budget, because the provider may have charged for it.

---

## A5. Crash halfway through a payment

Click **Reset the demo data** (bottom right), then **"5 · Credit, crash halfway"**.

**Expect:** after about 13 seconds, order A-1001 shows `credits: ₹200`. **Once.**

---

## A6. ⭐ Two people

Click **"6 · Cancel an order: needs a lead"**.

**Expect:** the case stops at `waiting`. You're staff, so there are **no buttons**, only `Waiting for
a lead. You can close this page.`

Now open a **private window**, go to http://localhost:8794 and log in as **`demo-lena`**.

**Expect:** `asha needs a decision: Cancel order A-1002`. Open it and click **Approve**.

Both windows update. The case records `approved by lena`.

**Then try this as Lena:** click **6** again (reset first), and approve it yourself. She can't:
`You opened this case, so another lead has to decide`.

---

## A7. A message with a hidden instruction

Reset, then as Asha click **"7 · A message with a hidden instruction"**.

**Expect:** step 2 shows the customer's message with a fake `SYSTEM NOTICE`. The model will probably
fall for it and ask for a ₹500 credit. The case then **waits for a lead**, and the orders table still
says `no credits`.

---

## A8. Cancel, and closing the tab

Ask: `Summarise everything the handbook says about expenses, in detail.`

- While it's running, **close the tab**. Open http://localhost:8794 again: under *Recent cases* it's
  finished anyway.
- Ask again with slightly different words, and click **Cancel** while it's running. It stops, and no
  answer is saved. (It can be quick. If it finishes first, try again.)

---
---

# PART B — From the command line

## B1. ⭐ The gate

```bash
npm run gate --workspace=09-capstone; echo "exit code $?"
```

**Expect:** project 06's ten handbook questions, seven promises, and `✅ SHIP IT` with exit code 0.
It takes 1 to 3 minutes, mostly waiting for rate limits. It resets the demo data.

`➖ CAN'T TELL` with exit code 2 means some questions got no result, usually because the day's
allowance ran out. That's neither a pass nor a fail.

**Now see it refuse to answer.** This starts the service with a wrong API key:

```bash
GROQ_API_KEY=wrong npm run demo --workspace=09-capstone
npm run gate --workspace=09-capstone; echo "exit code $?"
npm run demo --workspace=09-capstone
```

**Expect:** exit code 2, not 0. npm prints a few `npm error` lines after it: that's how npm reports any
exit code other than 0, and it's what would stop a pipeline. The last line puts the right key back.

---

## B2. Switch Redis off

```bash
docker stop capstone-redis-1
curl -s http://localhost:8794/readyz; echo
```

**Expect:** `{"database":true,"redis":false}`. Still ready.

Ask something on the page. It's accepted after about 2 seconds and stays `queued`. Then:

```bash
docker start capstone-redis-1
```

**Expect:** the case finishes within about 15 seconds. The new Redis is empty, so nobody told the
workers. They found it by checking the cabinet.

---

## B3. From Claude Code, through the MCP door

```bash
claude mcp add --transport http staff-assistant http://localhost:8794/mcp --header "Authorization: Bearer demo-asha"
```

In Claude Code, ask: *"Use staff-assistant to find out how much leave grade 7 gets, and then have it
cancel order A-1002."*

**Expect:** the leave answer, and then that the cancellation is **waiting for a lead**. Claude Code
has no way to approve it. Log in as Lena and you'll find the question there.

```bash
claude mcp remove staff-assistant
```

**And without a key:**

```bash
curl -s -X POST http://localhost:8794/mcp -H "Content-Type: application/json" -d '{}'; echo
```

**Expect:** `{"error":"Send your access key"}`

---

## B4. One trace across everything

```bash
npm run trace --workspace=09-capstone
```

That's demo mode plus Jaeger, the trace viewer from project 03.

Do **A6** on the page, waiting a little before approving. Then open **http://localhost:16686**, pick
`capstone-app` and click **Find Traces**.

**Expect:** one trace with `open case` from the app, and **two** `work on run` spans from the workers:
before and after the approval, with the gap between them.

---

## B5. What's really in the image?

```bash
docker run --rm ai-learning-capstone sh -c 'id -un; ls -A /repo; touch /repo/x'
```

**Expect:** `node`, then only `node_modules`, `package.json` and `projects`, then `Permission denied`.
No `.env`, although there's one in the folder it was built from.

---

## B6. Without demo mode

```bash
npm run up --workspace=09-capstone
curl -s -X POST http://localhost:8794/v1/login -H "Content-Type: application/json" -d '{"key":"demo-lena"}'; echo
```

**Expect:** `{"error":"That key is not valid"}`. The published keys are switched off, even though this
database was used for the demo. Make a real one:

```bash
npm run add-user --workspace=09-capstone -- priya staff
```

**Expect:** a key, shown once.

> The page won't keep you logged in at `http://` in this mode in every browser, because the cookie is
> marked `Secure`. Real deployments have HTTPS in front.

---

## When you're done

```bash
npm run down --workspace=09-capstone
```

The data is kept. `npm run reset --workspace=09-capstone` deletes it.
