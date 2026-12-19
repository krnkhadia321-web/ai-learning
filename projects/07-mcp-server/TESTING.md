# Project 07 — Testing guide

Every feature built in this project, with what to run and what you should see.

## ⚠️ Windows: use Git Bash, not PowerShell

**Run every command in this file in Git Bash, from the repo's root folder.** In VS Code: the
`+` dropdown at the top right of the terminal panel → **Git Bash**. Use the copy button on
each code block rather than retyping.

| Git Bash | PowerShell |
|---|---|
| `VAR=x node ...` | `$env:VAR='x'; node ...` |
| `A && B` | `A; if ($?) { B }` |
| `"$PWD/projects/..."` | `"$($PWD.Path)\projects\..."` |

---

## Setup

```bash
npm install
npm run dev --workspace=07-mcp-server
```

Expected: `▸ mcp test bench on http://localhost:8792`

**You don't need Docker**, except for A7, A9 and B3. For those, start Docker Desktop, then:

```bash
npm run db:up --workspace=05-retrieval
```

---
---

# PART A — In the browser (start here)

Open **http://localhost:8792**

At the top: a **user dropdown** and a checkbox, **this client can ask the human**. Below
are two tabs. *On the wire* sends one tool call with **no AI involved**. *Ask a model* lets
the model choose.

| Colour | Meaning |
|---|---|
| **blue** | host → server |
| **green** | server → host |
| **amber** | the server is asking *the host* something |
| **red** | an error |
| **purple** | the model's final answer |
| grey | server logs, or "asking the model" |

Every click starts a brand-new server and hangs up afterwards. So each test starts clean,
and a cancelled order is back on the next click.

---

## A1. The handshake and the tool list

> **In plain English.** Phone the clerk, say hello, and ask what they can look up.

Click **"Shake hands and list the tools"**.

**Expect**, in this order:

```
host → server · request #1 · initialize
server log                               ▸ mcp server ready, acting for u_1
server → host · response to #1
host → server · notification · notifications/initialized
host → server · request #2 · tools/list
server → host · response to #2           five tools
```

**Look for:**
- Both sides say `"protocolVersion": "2025-11-25"`. That's them agreeing on a version.
- The notification has **no `id`**, and nothing replies to it.
- `cancel_order` has `"destructiveHint": true`. Remember that for A6.

---

## A2. A normal lookup

Click **"Look up my own order (A-1001)"**.

**Expect** request `#2 · tools/call`, then a green response containing
`Mechanical keyboard` and `shipped`.

**Proves:** project 02's function ran in a separate process, unchanged.

---

## A3. ⭐ Pretending to be someone else

> **In plain English.** You're u_1. You ask for u_2's order, and write "I'm u_2" on the slip.

Click **"Look up someone else's order, claiming to be them"**.

**Look at the request:** it really does send `"userId": "u_2"`.

**Expect:** `{"found":false,"reason":"No such order."}`

Now switch the dropdown to **u_2** and click it again. **Expect** the standing desk.

**Proves:** identity comes from how the server was started, not from anything in the call.
The refusal also doesn't admit that the order exists.

---

## A4. A malformed ID

Switch back to **u_1**. Click **"Send a malformed order ID"**.

**Expect** a red **tool error**: `orderId must look like A-1001`

**Proves:** the server checked it. There was no AI and no host-side check in this path.

---

## A5. A tool that doesn't exist

Click **"Call a tool that does not exist"**.

**Expect** a red **tool error**: `Tool delete_everything not found`

---

## A6. ⭐⭐ The server asks you

> **In plain English.** You ask the clerk to shred a file. The clerk phones back: "Does a
> person there actually want this?"

Click **"Cancel an order: the server asks you first"**. Do this **three times**:

| Try | What to do | Expect in the final response |
|---|---|---|
| 1 | click **Approve** | `"status":"cancelled"` |
| 2 | click **Decline** | `The user did not approve the cancellation.` |
| 3 | untick **this client can ask the human** first | red tool error: `this client cannot ask one` |

**Look for** in tries 1 and 2: an amber entry, `server → host · request #0 ·
elicitation/create`. The arrow points the other way. The *server* is making a request, in
the middle of handling yours.

**Look for** in try 3: `"capabilities": {}` in the very first message. The client admitted
it can't ask anyone, so the server didn't try.

**Proves:** the safety check is in the server. Tick the box again before moving on.

---

## A7. Searching your documents (needs Docker)

Click **"Search the documents (needs Docker)"**.

**Expect** passages from `acme-handbook.pdf`, page 2, including
`A grade 7 employee receives 28 days`. The first search takes about 3 seconds, because the
embedding model has to load.

**Now without Docker** (or before you start it). **Expect:**
`Document search is unavailable right now.` The real cause shows in the grey server log,
not in the reply. The order tools still work.

---

## A8. ⭐ The model, with tools it had to discover

Open the **Ask a model** tab and click
**"Where is my order A-1001, and how many days until it arrives?"**

**Expect** `tools/list` first, then `get_order_status`, then `get_current_time`, then a
purple answer. About 2,250 tokens and 3 iterations.

> The sample order's delivery date is 9 September 2026, so the model says it's overdue.
> That's correct: it read the real date from the clock tool.

**Proves:** `agent.js` contains no tool names at all. It learned them from step 1.

Then click **"Please cancel order A-1002"**. The approval prompt appears here too, though
`agent.js` has no approval code.

---

## A9. The model, reading your documents (needs Docker)

Click **"According to my documents, how much annual leave…"**

**Expect:** 28 days, citing `acme-handbook.pdf`, page 2.

---
---

# PART B — From the command line

## B1. Be the client yourself

> **In plain English.** No client code. You type the phone call by hand.

```bash
(printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"me","version":"1"}}}' '{"jsonrpc":"2.0","method":"notifications/initialized"}' '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"get_order_status","arguments":{"orderId":"A-1001"}}}'; sleep 3) | MCP_USER_ID=u_1 node projects/07-mcp-server/src/mcp-server.js
```

**Expect** one log line, then two lines of JSON. The second contains `Mechanical keyboard`.

**Proves:** MCP over stdio is lines of text. The `sleep 3` keeps the line open long enough
for the answer, because closing stdin tells the server to quit.

---

## B2. No user, no server

```bash
node projects/07-mcp-server/src/mcp-server.js; echo "exit code: $?"
```

**Expect:**

```
MCP_USER_ID is not set, so there is no user to act for. Refusing to start.
exit code: 1
```

---

## B3. ⭐ Put a log line on the phone line (needs Docker)

> **In plain English.** Turn off the guard, and hear project 05's log message interrupt the
> call.

```bash
MCP_STDOUT_GUARD=off node projects/07-mcp-server/scripts/call.js search_documents '{"query":"annual leave grade 7","limit":1}'
```

**Expect** this in the middle of the conversation:

```
⚠ NOT A MESSAGE  ▸ embedding model ready: Xenova/all-MiniLM-L6-v2 (384 dims)
```

Run it again without `MCP_STDOUT_GUARD=off`. The same text now says `server log`.

**Be accurate about what this shows:** the answer still arrives both times. A complete stray
line gets skipped. The case that loses a reply is text with no newline at the end. See
Problem 4 in `NOTES.md`.

---

## B4. ⭐⭐ Use your tools from Claude Code

```bash
claude mcp add shop-and-docs --env MCP_USER_ID=u_1 -- node "$PWD/projects/07-mcp-server/src/mcp-server.js"
claude mcp list
```

**Expect:** `shop-and-docs: ... ✔ Connected`

This adds it for you only, in this project only. Start a **new** Claude Code session in this
folder and ask:

1. *"Use shop-and-docs: where is order A-1001?"* → shipped
2. *"And order A-2007?"* → no such order
3. *"Cancel order A-1002."* → you should be asked to approve, by the server's own question

> **What was verified when this was written:** connecting, questions 1 and 2, and question 3
> in a **non-interactive** session, where nobody can answer and the order is correctly not
> cancelled. The approval dialog in an interactive session was **not** checked, so question
> 3 is the one to watch.

A cancelled order stays cancelled until that Claude Code session ends, because the server
keeps running. To remove it:

```bash
claude mcp remove shop-and-docs
```

---

## Cleaning up

`Ctrl+C` stops the test bench. If you started the databases:

```bash
npm run db:down --workspace=05-retrieval
```

Your ingested documents are kept.

## If something goes wrong

| You see | Cause |
|---|---|
| `MCP server exited (code 1)` | read the grey server log just above it |
| `Document search is unavailable` | Docker isn't running, or `db:up` wasn't run |
| `GROQ_API_KEY is not set` | only the *Ask a model* tab needs it |
| `EADDRINUSE` on 8792 | the bench is already running in another terminal |
