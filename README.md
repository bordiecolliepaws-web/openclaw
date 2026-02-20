# 🐕 BetterClaw — Making AI Agents Actually Useful

**A fork of [OpenClaw](https://github.com/openclaw/openclaw) focused on making personal AI agents smarter, more proactive, and genuinely helpful.**

Built by Jimmy & Bordie 🐕

---

## Vision

OpenClaw gives you a personal AI assistant. BetterClaw asks: **how do we make it _actually_ useful?**

Six pillars (evolved from [Feb 17 roadmap](#history)):

1. **Queue / Message Separation** — Triage + async execution ✅
2. **Memory Context Management** — Right context at the right time
3. **Proactive Design** — Don't wait to be asked
4. **Constitutional Coding** — Organize user intent into a hierarchy of principles
5. **Trace & Improve** — Learn from every interaction
6. **Portal** — Mission control UI (ClawDashboard2-inspired)

---

## Roadmap

### 📋 P1: Queue / Message Separation ✅

> _Don't make the user wait for heavy work_

**Problem:** User sends a complex request → agent blocks for 30s+ while working. User can't send anything else.

**Solution: Smart Triage + Async Queue**

- Triage layer (Ollama llama3.2:3b, <500ms) classifies: respond now or queue?
- Immediate → normal OpenClaw flow
- Queue → main model writes a task spec, stores in SQLite, replies with "📋 Queued: [summary]"
- Proactive worker picks up queued tasks later

**Status:** ✅ Core built. Circular JSON bug fixed. See [SPEC-smart-queue.md](SPEC-smart-queue.md)

---

### 🧠 P2: Memory Context Management

> _The foundation — everything else depends on this_

**Problem:** LLMs get a finite context window, but accumulated knowledge is unbounded. Current approach (manual file reads) wastes tokens and misses relevant info.

**Solution: Tiered Context Injection**

- **Always loaded:** SOUL.md, USER.md, FOCUS.md (identity + current state)
- **Conditionally loaded:** Relevant memories retrieved via semantic search
- **On-demand:** Full file reads only when explicitly needed

**Key Components:**

- [ ] Local embedding pipeline (Ollama + SQLite-vec) — [SUPERMEMORY-PLAN.md](SUPERMEMORY-PLAN.md)
- [ ] Relevance scoring: given an incoming message, which memories matter?
- [ ] Smart compression: summarize old context, keep recent raw
- [ ] Token budget management: fit the most value into limited context
- [ ] Confidence-scored memories (0.3 tentative → 0.9 verified)
- [ ] Active forgetting / consolidation (don't just accumulate forever)

**Status:** Plugin architecture designed, Ollama embeddings tested, SQLite-vec integration planned.

---

### ⚖️ P4: Constitutional Coding (User Command Hierarchy)

> _Understand what the user means, not just what they said_

**Problem:** Every user message is treated the same — but "always format code in TypeScript" and "look up the weather" are fundamentally different kinds of instructions.

**Solution: Classify and Route**

| Type           | Example                        | Action                |
| -------------- | ------------------------------ | --------------------- |
| **Directive**  | "Send this email"              | Execute now           |
| **Preference** | "I prefer dark mode"           | Update PROFILE.md     |
| **Principle**  | "Never share my data publicly" | Update constitution   |
| **Feedback**   | "That response was too long"   | Trigger learning loop |

**Key Components:**

- [ ] Intent classifier (triage layer)
- [ ] Constitution file format + enforcement
- [ ] Preference extraction and storage
- [ ] Feedback → prompt adjustment pipeline

**Related:** [ccagent project](https://github.com/bordiecolliepaws-web/ccagent) — design intent preservation framework

---

### 🚀 P3: Proactive Design

> _Don't wait to be asked — anticipate and act_

**Problem:** Current proactive behavior = heartbeat polls + cron jobs. That's reactive with a timer, not truly proactive.

**Solution: Event-Driven + Anticipation**

- **Event triggers:** "Jimmy hasn't responded in 8h + deadline tomorrow" → reach out
- **Pattern learning:** "Jimmy checks stocks every morning" → have briefing ready
- **Initiative scoring:** How confident am I this action is wanted?
  - High confidence → just do it
  - Medium → suggest
  - Low → wait

**Key Components:**

- [ ] Event system (beyond cron: state changes, external signals)
- [ ] User pattern tracker (time-of-day, topic frequency, action sequences)
- [ ] Initiative confidence model
- [ ] Proactive action templates (briefings, reminders, research)

**Status:** Basic heartbeat + cron system working. Smart queue system designed — [SPEC-smart-queue.md](SPEC-smart-queue.md)

---

### 📊 P5: Trace & Improve (Prompt Optimization)

> _Learn from every interaction — RLHF at the system prompt level_

**Problem:** No feedback loop. Agent makes mistakes, gets corrected, but doesn't systematically improve.

**Solution: Interaction Logging + Optimization**

- Log every interaction: prompt → action → outcome
- Score outcomes: user correction? hallucination? useful response?
- Feed back: adjust system prompts, memory weights, tool selection
- **RLHF but for system prompts, not model weights**

**Key Components:**

- [ ] Interaction logger (structured: input, tools used, output, user reaction)
- [ ] Outcome classifier (success / correction / ignore / negative feedback)
- [ ] Prompt variant testing (A/B at the system prompt level)
- [ ] Automated prompt refinement based on outcome data

---

### 🖥️ P6: Portal (Mission Control)

> _A real dashboard for managing your AI agent_

**Problem:** OpenClaw's web UI is basic. No visibility into queue, memory, agent activity, or constitution.

**Solution:** ClawDashboard2-inspired mission control:

- [ ] Queue viewer (pending/active/completed tasks)
- [ ] Memory browser (search, view, edit memories)
- [ ] Agent activity timeline
- [ ] Constitution editor
- [ ] Performance metrics (response times, success rates)

**Status:** PAWs Portal v2 prototype built (Feb 18), not yet integrated.

---

## Architecture

```
                    BetterClaw
                        │
        ┌───────────────┼───────────────┐
        │               │               │
   Smart Queue    Memory Plugin    Constitution
   (triage +      (embeddings +    (intent hierarchy
    async work)    relevance)       + enforcement)
        │               │               │
        └───────────────┼───────────────┘
                        │
                   OpenClaw Core
                   (gateway, channels,
                    tools, sessions)
```

## What's Built So Far

- ✅ **Smart Queue System** — Triage (Ollama) → immediate vs queued execution ([SPEC](SPEC-smart-queue.md))
- ✅ **Inbox Queue** — SQLite-backed task queue with lock/retry
- ✅ **Circular JSON crash fix** — Stability improvement
- ✅ **Plugin architecture research** — Memory plugin design ([SUPERMEMORY-PLAN.md](SUPERMEMORY-PLAN.md))
- 🔧 **Local memory plugin** — Ollama embeddings + SQLite-vec (in progress)

## Development

```bash
# Clone
git clone git@github.com:bordiecolliepaws-web/openclaw.git betterclaw
cd betterclaw

# Install
pnpm install
pnpm ui:build
pnpm build

# Run dev instance (port 18790)
./START-DEV.sh

# Or manually:
OPENCLAW_GATEWAY_PORT=18790 pnpm gateway:watch
```

**⚠️ Key gotcha:** `OPENCLAW_GATEWAY_PORT` env var overrides config file port.

## Upstream

Fork of [openclaw/openclaw](https://github.com/openclaw/openclaw). We pull upstream changes periodically and build on top.

---

## History

### Feb 17 — Initial Roadmap

Original 5-point roadmap: queue fix → proactive logic → memory → constitutional coding → portal.

### Feb 18 — Build Sprint

Smart queue SPEC (8 Design Intents), local memory plugin (Ollama + SQLite), PAWs Portal v2 prototype, circular JSON crash fix.

### Feb 20 — Roadmap v2

Expanded to 6 pillars. Added "Trace & Improve." Reframed around: 到底怎麼樣可以更有用 (how to actually be more useful).

---

_Started: February 2026_
