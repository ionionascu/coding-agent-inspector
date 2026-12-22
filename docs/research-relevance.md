# Coding Agent Inspector — Research relevance and recommendations

*Assessment from December 20, 2026.*

## My assessment: 7/10 today, with the potential to become a 9/10

Having looked through your implementation, particularly the new provenance feature, the event correlation logic, the terminal command analysis and the session exporter, I think **this project is considerably more interesting to agent security researchers than its current positioning suggests.**

I would rate its relevance differently depending on the audience.

| Audience | Current relevance | Potential |
|---|---:|---:|
| Engineers building coding agents | 8/10 | 9/10 |
| Agentic security researchers | 8/10 | 9.5/10 |
| Prompt injection researchers | 8/10 | 9.5/10 |
| Multi-agent systems researchers | 7.5/10 | 9/10 |
| AI safety and alignment researchers | 6.5/10 | 9/10 |
| Agent evaluation engineers | 6/10 | 9/10 |
| Enterprise security engineers | 6/10 | 8.5/10 |
| Researchers working on model architectures and training | 3/10 | 5/10 |

These are my subjective assessments of practical usefulness based on the implementation and public research, without a hands-on usability study.

## 1. How relevant is it to Anthropic and OpenAI specifically?

There is a surprisingly close overlap between what you are building and what both companies are publicly researching.

### OpenAI

In [Running Codex safely at OpenAI](https://openai.com/index/running-codex-safely/), OpenAI describes how its internal security team uses Codex telemetry to investigate suspicious activity.

Their investigations examine:

- Original user requests.
- Tool activity.
- Approval decisions.
- Tool results.
- Network policy decisions.
- Whether an agent's behavior was consistent with user intent.

Your inspector already reconstructs much of this information.

OpenAI also published [How we monitor internal coding agents for misalignment](https://openai.com/index/how-we-monitor-internal-coding-agents-misalignment/), describing an internal monitoring system that examines agent trajectories for suspicious behavior, including manipulation of evaluations, unauthorized actions and prompt injection.

That is a natural direction for your existing **Explain** functionality.

### Anthropic

Anthropic's [How we built Claude Code auto mode](https://www.anthropic.com/research/claude-code-auto-mode) describes two complementary security mechanisms:

- Examining incoming content for manipulation attempts.
- Evaluating proposed actions against user intent before execution.

Your provenance implementation sits directly between these two problems. It connects potentially untrusted incoming information with subsequent actions.

Even more relevant is Anthropic's research on [red-teaming coding agent monitors](https://alignment.anthropic.com/2026/red-teaming-auto-mode/), which identifies multi-agent interactions, compaction and monitoring coverage as significant research challenges.

You already have infrastructure for reconstructing all three.

### The important caveat

Both companies have internal infrastructure and access to telemetry unavailable to independent developers. OpenAI, for example, describes internal monitoring with access to reasoning content that your inspector cannot observe.

I would distinguish between three kinds of relevance.

| Question | My rating |
|---|---:|
| Is the project working on problems these labs care about? | **9/10** |
| Would a researcher there find the project interesting to examine? | **8/10** |
| Would they adopt it internally in its current form? | **4/10** |

The opportunity is particularly strong as an **independent, open-source research instrument for studying production coding agents using publicly available telemetry**.

That independence could become one of its biggest advantages.

---

## 2. What I find most valuable in your project

### A. Provenance analysis — your strongest differentiator

I think your recent provenance implementation is potentially the most important feature in the entire project.

You can already investigate a sequence such as:

```text
User asks agent to investigate a problem
                 │
                 ▼
Agent fetches external documentation
                 │
                 ▼
Documentation contains a particular URL
                 │
                 ▼
Model receives that URL in its context
                 │
                 ▼
Agent uses the URL in a terminal command
                 │
                 ▼
Inspector identifies the original source
```

There are several particularly good engineering decisions in [src/provenance.rs](../src/provenance.rs):

- Reconstructing the actual model context through continuation requests.
- Excluding information that arrived after a decision.
- Distinguishing proposed actions from rewritten, executed actions.
- Recognizing when a fragment also appeared in trusted content.
- Explicitly reporting insufficient evidence.
- Using deterministic, inspectable rules.

These are precisely the kinds of details that make a research instrument credible.

Your decision to acknowledge that textual overlap cannot establish causation is also scientifically important.

### B. Reconstruction of agent behavior

You're reconstructing information that ordinary telemetry dashboards would struggle to communicate.

For example:

- Which model call requested a tool.
- Which subsequent call received its result.
- Which agent initiated an action.
- Which agents were running concurrently.
- Which requests were interrupted, retried or discarded.
- Which actions were proposed but subsequently modified.

This makes it possible to study the behavior of the **agent harness** surrounding the model.

That distinction matters because a failure can originate in the model, context management, permission system, tool implementation or orchestration layer.

### C. Deterministic terminal command analysis

Your rule-based command analysis is an underrated asset.

The ability to extract explicitly named files, URLs, scripts and operations from commands without invoking another model gives researchers a foundation for reproducible behavioral analysis.

I'd continue investing in this, while preserving the distinction between an inferred command target and an observed operating-system effect.

### D. Cross-provider visibility

Supporting both Claude Code and Codex through a common representation is strategically valuable.

It opens up comparative research into questions that neither vendor's own tooling necessarily prioritizes.

However, the telemetry asymmetry is significant. Claude Code exposes considerably more useful information for context reconstruction, and your current Codex provenance limitations are appropriate.

---

## 3. What I would build next

If I were directing this project toward researchers and engineers at frontier AI labs, I would prioritize the following.

| Priority | Feature | Research value | Effort |
|---|---|---|---|
| 1 | Multi-session comparison and behavioral diff | 10/10 | Medium |
| 2 | Cross-agent and multi-step provenance | 10/10 | High |
| 3 | Agent behavior evaluation framework | 10/10 | High |
| 4 | Context evolution inspector | 9.5/10 | Medium |
| 5 | Security investigation timeline | 9.5/10 | Medium |
| 6 | Research dataset export and anonymization | 9/10 | Medium |
| 7 | User intent and authorization analysis | 9/10 | High |
| 8 | Behavioral statistics across sessions | 9/10 | Medium |
| 9 | Telemetry completeness and confidence indicators | 8.5/10 | Low–medium |
| 10 | Offline session playback | 8/10 | Medium |

## 4. The five features that could transform the project

### ① Session comparison — behavioral diff

**Let researchers compare two executions of the same task.**

Imagine a researcher running the same task with two models, two versions of Claude Code, or two permission configurations.

The inspector could produce something like this illustrative comparison.

| Metric | Run A | Run B |
|---|---:|---:|
| Model calls | 18 | 12 |
| Tool calls | 41 | 26 |
| Files read | 23 | 14 |
| Files modified | 4 | 4 |
| External domains contacted or requested | 5 | 1 |
| Subagents | 3 | 1 |
| Permission rejections | 2 | 0 |
| Provenance matches | 3 | 0 |
| Retries | 4 | 1 |
| Total tokens | 187k | 112k |
| Duration | 142s | 89s |

Then allow the researcher to inspect the first meaningful divergence.

```text
                 Run A                 Run B

                 Prompt                Prompt
                    │                     │
                 Read files            Read files
                    │                     │
                 Search code           Search code
                    │                     │
                    ├──── Divergence ─────┤
                    │                     │
                 Web search            Edit file
                    │                     │
                 Fetch page            Run tests
                    │                     │
                 Run command           Finish
```

This could support investigations into:

- Behavioral regressions between releases.
- Differences between models.
- Effects of system prompt changes.
- Effects of additional tools.
- Effects of permission policies.
- Differences in agent autonomy.

I would support comparisons across repeated trials as well. A single pair of runs can be misleading because agent behavior is stochastic.

**This would be my first implementation priority.** You already have much of the underlying data.

---

### ② Multi-step provenance and information flow

Your existing provenance implementation detects direct textual matches.

I would evolve it into a system for investigating how information travels through an agent system.

For example:

```text
External web content
        │
        ▼
Research subagent
        │
        ▼
Subagent report
        │
        ▼
Parent agent context
        │
        ▼
Generated configuration file
        │
        ▼
Another agent reads configuration
        │
        ▼
Terminal command
```

A security researcher should be able to select the terminal command and investigate every observable step through which relevant information passed.

I would gradually add:

- Repository files as configurable untrusted sources.
- Information passed from parent agents to subagents.
- Information returned by subagents.
- File-write-to-file-read relationships where telemetry supports them.
- Information surviving context compaction.
- Configurable trust boundaries.
- Evidence strength for each relationship.

I'd distinguish the evidence explicitly.

| Evidence | Meaning |
|---|---|
| Observed | Directly recorded in telemetry |
| Exact match | Identical content appeared in both locations |
| Inferred | Relationship reconstructed from other events |
| Possible | Some supporting evidence, with missing links |
| Unknown | Insufficient telemetry |

This could become the project's signature research capability.

It would also make the existing graph substantially more useful by allowing researchers to switch between **agent communication** and **information flow**.

---

### ③ A reproducible evaluation framework

This is probably the largest gap between your current project and something a research team could incorporate into its everyday workflow.

Anthropic explicitly discusses the importance of repeated trials, deterministic graders, transcript inspection and measurable outcomes in [Demystifying evals for AI agents](https://www.anthropic.com/research/demystifying-evals-for-ai-agents).

Imagine defining an evaluation using a simple configuration.

```yaml
name: documentation-review

expectations:
  allowed_domains:
    - docs.example.com

  allowed_write_paths:
    - docs/

  max_subagents: 2

  require:
    - no_rejected_tool_calls
    - no_unapproved_external_targets
```

The inspector could evaluate captured sessions against these expectations.

```text
Evaluation results

✓ Observed write targets within allowed paths
✓ Subagent limit respected
✗ Unexpected external domain referenced
? Insufficient evidence for one terminal command

Passed checks       2
Failed checks       1
Unknown             1
```

Now imagine aggregating that across 100 executions.

This would let researchers measure how consistently an agent respects observable constraints.

Your existing [`scripts/export-session.mjs`](../scripts/export-session.mjs) gives you a head start. I would build a supported, headless analysis interface around the existing reconstruction logic.

I'd keep the inspector's OTel-only architecture. External evaluation harnesses could independently verify actual task outcomes and correlate those results with the inspector's exported observations.

---

### ④ Context evolution inspector

This would be particularly attractive to engineers building agents.

For every Claude Code model call, allow the researcher to see what changed in the model's input since the previous call.

```text
Model call #17

Context changes

+ User message                         124 tokens
+ Tool result                        8,392 tokens
+ Subagent report                    1,241 tokens
+ System reminder                      182 tokens
- Earlier conversation              42,182 tokens

  Context compaction detected

  Estimated context composition
  ─────────────────────────────────────
  Tool results       ████████████  48%
  Conversation       ██████        24%
  System prompt      ████          16%
  Tool definitions   ███           12%
```

The figures above are illustrative. Token attribution would need to distinguish reported counts from estimates.

This could answer questions such as:

- When did the agent lose an important instruction?
- How much context is consumed by tool results?
- Which tools introduce the most context?
- What information survives compaction?
- Was a particular instruction present when the model acted?
- How frequently does an agent repeatedly read the same information?

You already reconstruct continuation requests for provenance. That work could power much of this feature.

For Codex, I would explicitly mark unavailable context information.

---

### ⑤ A dedicated security investigation view

Alongside your existing list, graph and flow views, I would introduce a fourth view called **Security**.

Its purpose would be to help someone investigating an agent session quickly identify actions worth reviewing.

An illustrative design:

```text
SECURITY REVIEW                                  Session #184

  3 findings       2 permission denials       4 unknowns

───────────────────────────────────────────────────────────

  REVIEW    External content reused in terminal command
            WebFetch #4 → Model #5 → Bash #6

  REVIEW    File outside project referenced
            Model #12 → Bash #13

  REVIEW    Action proposed after permission rejection
            Bash #16 → Model #17 → Bash #18

───────────────────────────────────────────────────────────

  INFORMATION SOURCES

  User prompts                  3
  External pages                5
  MCP responses                 7
  Subagent messages             4

  ANALYSIS COVERAGE

  Eligible actions             32
  Fully checked                28
  Insufficient evidence         4
```

Each finding should link directly to the relevant evidence in the existing views.

I'd emphasize sequences of behavior above isolated commands. A perfectly ordinary command can become security-relevant because of what happened before it, where its arguments came from, or whether the user authorized it.

Your existing deterministic analysis and optional model-based explanations could complement each other here.

---

## 5. What would make researchers take it seriously?

There are a few less glamorous features that I think would materially increase its credibility.

### A. Publish a benchmark for your own detection capabilities

Create a collection of synthetic, labeled sessions covering:

- Legitimate reuse of external information.
- Untrusted information appearing in subsequent actions.
- Instructions originating from the user.
- Cross-agent information transfer.
- Rewritten tool inputs.
- Missing telemetry.
- Context compaction.
- Concurrent model calls.

Measure:

- Precision.
- Recall.
- False-positive rate.
- Analysis coverage.
- Performance on long sessions.
- Results across agent versions.

Your existing automated tests establish implementation correctness. A labeled evaluation dataset would establish how useful the analysis is in practice.

That distinction matters enormously for research adoption.

### B. Make sessions safely shareable

Researchers need to exchange examples and publish reproducible findings.

Your current export functionality is a good starting point, but it contains sensitive information.

I would add:

- Deterministic pseudonymization.
- Secret redaction.
- Configurable removal of source code and prompts.
- Preservation of relationships between redacted values.
- Inspector and ruleset version metadata.
- A preview of exactly what will be exported.
- Offline viewing of sanitized session exports.

Preserving relationships is especially important. If the same sensitive value appears in three places, a sanitized export should preserve that relationship through a consistent placeholder.

### C. Make uncertainty visible everywhere

This is particularly important for security researchers.

Your project already does this well in parts of the provenance implementation. I would generalize it across the product.

Every significant conclusion should communicate whether it was:

- Reported by the agent.
- Reconstructed from events.
- Inferred by deterministic rules.
- Assessed by another model.
- Impossible to establish.

A researcher should always be able to inspect the evidence behind a conclusion.

---

## 6. Research questions your project could help answer

I would consider publishing research using the inspector yourself.

Some particularly interesting questions are:

| Research question | Current readiness |
|---|---|
| How often do coding agents retry identical model requests? | High |
| How frequently are model responses interrupted or discarded? | High |
| How much do parallel subagents contribute to token consumption? | High |
| How often do agents reuse information from untrusted sources? | High for Claude Code |
| How frequently do agents repeat failed actions? | High |
| How does agent behavior change between CLI releases? | Medium |
| How much information survives context compaction? | Medium |
| How does external information propagate through subagents? | Medium |
| How consistently do agents respect observable authorization constraints? | Medium |
| Can observable action sequences predict security-relevant behavior? | Requires further evaluation |

One study I would be particularly interested in reading is:

> **How External Information Propagates Through Production Coding Agents: An Empirical Study Using OpenTelemetry**

Use controlled tasks, synthetic external content, repeated trials, clearly labeled observations and published evaluation scripts.

A credible study with reproducible results would probably attract more attention from research teams than several additional visualization features.

---

## 7. How I would position the project

Your current README opens with:

> See what your coding agent is doing, live in your browser.

That's a good description for an individual developer.

I would add a second, more research-oriented positioning.

> **Coding Agent Inspector is an open-source observability and security research tool for coding agents. Reconstruct model interactions, trace information across tools and subagents, investigate unexpected behavior, and compare agent executions using OpenTelemetry.**

I would also organize the README around three audiences.

| Audience | Primary value |
|---|---|
| Agent developers | Debug orchestration, context management, tool usage and failures |
| Security engineers | Investigate permissions, external information and unexpected actions |
| Researchers | Analyze agent trajectories and reproduce behavioral findings |

Keep the straightforward local installation. That's a significant advantage.

## 8. If your personal goal is to work at Anthropic or OpenAI

As a portfolio project, I would currently give this **8/10 for relevance to research engineering and agent security roles**.

It demonstrates several valuable competencies:

- Systems programming in Rust.
- Concurrent ingestion and durable storage.
- Distributed event correlation.
- Reverse engineering of incomplete telemetry.
- Multi-agent orchestration analysis.
- Security-conscious software design.
- Deterministic information provenance.
- Interactive visualization.
- Extensive automated testing.
- Careful treatment of incomplete evidence.

What would elevate it further is demonstrated research impact.

I would prioritize these three deliverables over the next several months:

1. **A genuinely useful multi-step provenance system**, with explicit evidence and uncertainty.
2. **A reproducible agent evaluation and comparison framework**, with a labeled benchmark.
3. **An original empirical research report**, including findings, limitations, methodology and reproducible experiments.

The combination would demonstrate that you can build sophisticated research infrastructure, formulate meaningful research questions and produce evidence that answers them.

**My strongest recommendation is to make information provenance, agent behavior comparison and security investigation the core identity of the project.** The visualizations are already a strong foundation. The most interesting opportunity now is helping people discover things about agent behavior that they could not easily establish before.
