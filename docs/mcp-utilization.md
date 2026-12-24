# MCP utilization measurements

From a source checkout with development dependencies installed, run `npm run -s bench:mcp` for deterministic retrieval scores and estimated first-request sizes. Run a paired **live** comparison with:

```sh
npm run -s bench:mcp -- --live free --model free-2/nvidia/nemotron-3.5-lightning:free --repeat 2 > mcp-results.json
```

`--live openai --model gpt-5.4` and `--live anthropic --model claude-sonnet-4-6` use `OPENAI_API_KEY` and `ANTHROPIC_API_KEY` respectively, incur provider charges, and add a native-search arm on supported models. No provider calls run by default. The live command emits individual completed samples to stderr and the full JSON report to stdout. It stops on transport errors rather than silently scoring them as model mistakes. Missing usage is `null`, not zero.

## Method

- The independent fixture has 40 read-only MCP tools, including related records, similar names and an email-to-account prerequisite. Its MCP transport runs in memory; provider calls are real. Only benchmark data and tool descriptions are sent. No workspace files, host tools, real MCP accounts or user history participate.
- The three tasks are shipment ETA, numeric dispute evidence and an email-to-balance lookup that requires two dependent calls. Every arm gets the same user tasks, system instruction, model and four-round limit. The order of arms reverses on the second pass. Repetition does not guarantee a cold first pass or a warm second pass.
- Eager supplies all compact schemas as functions. Adaptive supplies the portable MCP interface, catalog and relevant schemas. Code-enabled adds `mcp.execute` as an option. Native adds provider-specific search. The model chooses whether to discover or chain; check `programs` rather than assuming Code Mode ran. This isolates the MCP surface, not an entire interactive clai session.
- Selection checks the target sequence against the expected tools. Completion additionally requires the correct arguments and order. A model can select the right tool but need an argument retry. Elapsed time runs through the final requested tool result, not a prose answer. A cache hit means a model request with positive provider-reported cached input tokens. Counts exclude transport preflights and failed HTTP requests without completions.

## Live sample, 2026-12-24

Model: `free-2/nvidia/nemotron-3.5-lightning:free` via Kilo. Six tasks per arm (three prompts repeated twice). No discovery calls were needed in this small fixture. This does not establish discovery rates on unfamiliar production catalogs.

| Arm | Correct / completed | Model requests | Argument failures | Mean task ms | Input tokens | Cached tokens | Cache hits |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Eager | 6 / 6 | 8 | 0 | 5,183 | 39,334 | 33,792 | 8/8 |
| Adaptive | 6 / 6 | 8 | 0 | 5,423 | 13,642 | 2,112 | 1/8 |
| Code-enabled | 6 / 6 | 9 | 1 | 6,471 | 17,317 | 0 | 0/9 |

The gateway timed out during the second adaptive balance task. The 16 completed samples were retained; that task and the remaining eager balance task were run separately. The timeout is not in the table. The eager prefix had already been exercised in an earlier run. Treat latency and cache numbers as observations, not a cost forecast. The earlier complete run before adding dependent-read guidance measured 39,334 / 13,578 / 14,986 input tokens and 7/8, 1/8 and 1/8 cache hits respectively.

Adaptive used 65.3% less total input than eager in the table, but eager had fewer **uncached** tokens (5,542 vs. 11,530). Code Mode was not selected spontaneously. In a separate explicit Code Mode probe on the balance task, the model used one program, made both correct reads and consumed 1,815 input tokens in 15,585 ms, versus two adaptive requests totaling 4,064 input tokens. This extra probe had a different instruction and is excluded from the paired comparison. Fewer requests did not imply lower latency.

The offline 12-query fixture ranked 12/12 expected tools first using BM25 versus 10/12 for the previous all-terms substring filter. This is a small labelled regression set, not an estimate of general accuracy. Native OpenAI and Anthropic protocols were tested with fixtures, not benchmarked live here. Prefix continuity tests compare request shapes; they cannot guarantee provider cache admission.

## Compaction probe

On the same keyless provider, a separate live balance workflow used `successfulRequestSnapshot` and `buildSummaryRequest`. The first accepted summary reported 0/4,497 cached input tokens. An instrumented repeat with session affinity compared the outgoing Responses bodies: the first six of nine input items were byte-identical after JSON serialization, the tool definitions and cache key were identical, and only `input` and `max_output_tokens` changed. That accepted summary reported 4,224/4,497 cached input tokens. The repeated summary prompt may itself have been warm. This verifies prefix preservation, not a guaranteed hit rate or a causal effect of affinity.

The regression tests in `test/mcp/native-search.test.ts` cover a search that finishes **between** the last model request and the summary request. On OpenAI Responses the new search pair stays in the appended input. On Anthropic the new search result remains text during summarization, so it needs no new top-level definition. The tests compare the previous Anthropic messages including `cache_control`, the complete tool list and the system blocks. These are local serialization checks, separate from the live cache measurements above.
