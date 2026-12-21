# Prior art: multi-model debate and councils

Collected 18 Dec 2026 by a research agent that opened each link unless marked. 2026 papers were read as abstracts only.

## Does debate work?

- [Du et al. 2023, multiagent debate](https://arxiv.org/abs/2305.14325): same-model instances debating over rounds improved reasoning. One model family only.
- [Liang et al., divergent thinking](https://arxiv.org/abs/2305.19118): a single model gets stuck once it trusts its answer; a judge managing the discussion helps.
- [Should we be going MAD?](https://arxiv.org/abs/2311.17371): debate doesn't reliably beat self-consistency; sensitive to settings.
- [ChatEval](https://arxiv.org/abs/2308.07201): a debating panel of judges evaluates more like a human than one scorer.
- [ReConcile](https://arxiv.org/abs/2309.13007): round table among different LLMs with confidence-weighted voting, up to 11.4% better; model diversity central.
- [Mixture-of-Agents](https://arxiv.org/abs/2406.04692): layered sharing then aggregating beat single models on AlpacaEval.
- [Khan et al. 2024](https://arxiv.org/abs/2402.06782): debate helped weaker judges (76% vs 48% for model judges, 88% vs 60% for humans).
- [Irving et al., AI safety via debate](https://arxiv.org/abs/1805.00899): two AIs argue, a human judges.
- [Debate or Vote (Choi, Zhu, Li; NeurIPS 2025 spotlight)](https://arxiv.org/abs/2508.17536): majority voting alone explains most of debate's gains; debate alone doesn't raise expected correctness, unless belief updates are biased toward correction. Checked separately.
- [Stop Overvaluing MAD](https://arxiv.org/abs/2502.08788): debate often lost to chain-of-thought or self-consistency; mixing model families consistently helped.
- [Talk Isn't Always Cheap](https://arxiv.org/abs/2509.05396): models flip right to wrong after seeing peers; disagreement shrinks each round.
- [Peacemaker or Troublemaker](https://arxiv.org/abs/2509.23055): sycophancy causes early consensus and accuracy below a single agent.
- [Cost of Consensus (2026)](https://arxiv.org/abs/2605.00914): unguided debate among small same-model agents used 2.1 to 3.4 times the tokens for equal or lower accuracy.
- [Too Polite to Disagree (2026)](https://arxiv.org/abs/2604.02668): showing agents peers' sycophancy rankings raised accuracy 10.5% absolute.
- [ARMOR-MAD (2026)](https://arxiv.org/abs/2606.13197): skip debate when first answers agree and stop on convergence; beat fixed rounds.
- [Selection Bottleneck (2026)](https://arxiv.org/abs/2603.20324): picking the best output matters more than diverse generators; blending never beat the baseline across 42 tasks.
- [Beyond Symmetric Agents (2026)](https://arxiv.org/abs/2609.35875): with small models at matched compute, self-consistency matches or beats debate.
- [MAD survey of 141 studies (2026)](https://arxiv.org/abs/2607.26212): the usual protocol choices are convention, not tested.
- [Ku et al. 2025](https://aclanthology.org/2025.argmining-1.6/): on one narrow task, debate beat single agents, and forcing models to defend assigned stances made results worse. Checked separately.

## Products and tools

- [Karpathy's LLM Council](https://github.com/karpathy/llm-council): answers, anonymised peer ranking, a chairman writes the final answer.
- [Theo's council skill (third-party mirror)](https://www.claudemarket.ai/skills/t3dotgg/tstack/council): three flagship models from different providers, read-only, scores out of 10.
- [Perplexity Model Council](https://www.perplexity.ai/hub/blog/introducing-model-council): three models, a synthesiser marks where they converge, diverge and what only one found. No live view.
- [PAL (formerly Zen) MCP](https://github.com/BeehiveInnovations/pal-mcp-server): a consensus tool with assigned stances; launches real CLIs.
- [Mozilla.ai Star Chamber](https://blog.mozilla.ai/the-star-chamber-multi-llm-consensus-for-code-quality/): findings grouped consensus, majority, individual; shares an anonymous summary between rounds.
- [claude-council](https://github.com/hex/claude-council): "Agreement is not verification".
- [the-llm-council](https://github.com/sherifkozman/the-llm-council): runs marked completed, degraded or failed.
- [Cursor 2.2 multi-agent judging](https://forum.cursor.com/t/cursor-2-2-multi-agent-judging/145826): same prompt on several models in worktrees, a judge picks a winner and explains.
- [Codex best-of-N (third-party write-up)](https://codex.danielvaughan.com/2026/04/01/codex-cloud-exec-best-of-n-attempts/): up to 4 attempts side by side, you pick.
- [Claude Code agent teams](https://code.claude.com/docs/en/agent-teams): teammates message each other; you can open and talk to any of them.
- [Amp oracle](https://ampcode.com/news/gpt-5.4-the-new-oracle): one read-only cross-lab advisor.
- [Gemini Deep Think](https://blog.google/products/gemini/gemini-2-5-deep-think/): parallel ideas, revise and combine; you see only the answer.
- [Grok 4 Heavy (news article, not verified)](https://officechai.com/miscellaneous/elon-musk-explains-how-grok4-heavy-xais-multi-agent-reasoning-model-works/): parallel agents that compare notes.
- [AutoGen SelectorGroupChat](https://microsoft.github.io/autogen/stable/user-guide/agentchat-user-guide/selector-group-chat.html): streamed group chat with message caps.
- [Magentic-One](https://www.microsoft.com/en-us/research/articles/magentic-one-a-generalist-multi-agent-system-for-solving-complex-tasks): progress ledger and stall detection.
- [Conductor](https://www.conductor.build/workflows/run-parallel-codexes): parallel agents in worktrees, no debate.
- Not found: how OpenAI's Pro mode or any Anthropic "max" mode works inside.
