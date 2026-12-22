# Release review and corrections

Use before sharing a report, preparing an attachment or revising an earlier conclusion. If asked only for an opinion, give the decision in chat. Preparing a draft does not authorize publication, upload, deletion or credential changes.

## Minimize before redacting

Name the audience and the single fact each exhibit proves. Prefer a short allowlisted excerpt over a full capture. Keep the restricted original separate under the agreed retention policy. Work only on a derivative. Do not paste sensitive inputs into model context, command arguments or online redaction tools. If safe local processing is unavailable, request a sanitized excerpt instead.

- **HAR file or HTTP transcript:** export only necessary entries and fields. Exclude credentials, session and CSRF values, cookies on both sides, authorization headers, signed URLs and personal data. Check URL paths, query arrays, redirect locations, referrers, form parameters, multipart filenames, response content, page titles, comments and vendor extension fields. Values may occur both in raw text and parsed fields. Omit encoded, compressed or binary bodies unless safely reviewed. Do not assume a browser's sanitized export covers application data.
- **Screenshots, recordings and PDFs:** crop to the proof. Remove account menus, tabs, console history, notifications, local paths, QR codes and unrelated rows. Use irreversible pixel replacement on a copy, not translucent overlays. Check thumbnails, metadata, text layers, annotations, attachments and every frame; prefer a new flattened still if review is uncertain.
- **Logs, traces and archives:** allowlist fields rather than masking known patterns alone. Review nested exceptions, environment dumps, tool arguments, model transcripts, hidden files, archive paths and generated previews. Keep only necessary timing precision and replace identifiers with consistent case-local aliases. Never include the alias key in the release.

Review the exact outgoing derivative after export. Check that it parses or opens, that hidden and repeated representations are absent, and that the relevant comparison survives redaction. A second reviewer should be able to distinguish the actors and outcomes without recovering their identities. If privacy and proof conflict, withhold the exhibit and describe the limitation. Record the approved artifact digest separately from the original. Do not claim review of files you could not inspect.

## Route the decision

Match the applicable program terms and dates, asset, environment, exclusions and reporting channel. Never imply production impact from QA evidence. If eligibility is uncertain, quote the ambiguity and request clarification; do not reframe an excluded issue to evade a rule.

Compare against supplied tickets, known issues and permitted disclosure history by broken invariant, owning component and proposed fix using [duplicate checking](duplicate-checking.md). Group symptoms resolved by the same repair; preserve distinct customer consequences. Cross-reference independently fixable issues without counting the same consequence twice. A similar title or public precedent alone proves neither a duplicate nor severity; record the compared originals, one-fix analysis and any difference or regression proof. Cite the original advisory/report ID and date, not a search snippet or an unrelated example.

For Bugcrowd, use the program's applicable Vulnerability Rating Taxonomy (VRT) edition and closest supported category. Distinguish default priority from any requested adjustment. Explain an adjustment with demonstrated impact and limiting factors; never invent a category, payout or automatic rating. If the taxonomy cannot be verified, supply the plain-language classification and mark the mapping pending. Follow the requested reporting format elsewhere; do not silently translate priority into CVSS.

Lead with the decision and the affected build. State expected versus observed behavior, evidence references, limits, owner and repair acceptance criteria. Include unresolved dependencies explicitly. Use [evidence and closure](evidence-reporting.md) for the full report contract.

## Program-taxonomy tactics (Bugcrowd/HackerOne-class programs)

- **Category selection:** search the taxonomy from the most specific accurate category outward; pick the highest-severity category that still truthfully describes the demonstrated bug — never a category the proof does not support. If no category fits, use the closest supported one and explain the gap in plain language rather than inventing a mapping.
- **Severity requests:** when demonstrated impact exceeds the taxonomy default, lead the report body with a short severity-request paragraph: demonstrated effect, limiting factors, and the requested rating with reasoning. Over-claiming burns validity; a precise request with proof routinely succeeds where adjectives fail.
- **Scope-and-acceptance proof:** lead with the exact affected in-scope asset/surface and quote the program rule that covers it, then state the accepted vulnerability class, demonstrated effect, exclusions, known issues and duplicates checked with the [duplicate-check](duplicate-checking.md) decision. Include the differentiation or regression statement when similar reports exist. An explicit record keeps a valid in-scope finding from being dismissed as "Not Applicable" on submission.
- **Exclusion rebuttals:** when a finding brushes a listed exclusion (rate limits, debug disclosure, enumeration), include an in-scope justification tied to demonstrated impact (the chained consequence), quoting the program's own scope language. If the impact cannot be demonstrated, do not file and argue — chain it first ([bug bounty operations](bug-bounty.md)).
- **Chained findings:** file chain partners as separate reports with cross-references, each independently valid, and state the combined impact explicitly in each. Do not make one report depend on an unfiled primitive.
- **Environment honesty:** QA/staging evidence never implies production impact; label the environment and prove production reachability separately or scope the claim.

## Correct the record

If new evidence invalidates a claim, pause distribution. Preserve the prior revision under retention rules. Issue a dated correction through the approved channel only when authorized: `report ID / prior claim / decisive new evidence / revised verdict and severity / unaffected claims / pending actions`. Update linked summaries, duplicate counts and downstream decisions. Retract only the unsupported part. Distinguish a mistaken original diagnosis from a later fix.

If sensitive material has already left the approved boundary, stop forwarding it. Notify the designated owner through the agreed incident process, identify recipients and artifact versions without repeating the secret, request access restriction and owner-led rotation where needed. Track acknowledgements and outstanding actions. A replacement attachment is not proof that old copies were removed.

## Check the capture boundary

Before a screenshot close storage, request headers, proxy history, copied commands and unrelated panels. Keep only the relevant result. Even throwaway passwords, analytics identifiers and internal correlation IDs need review. Preserve field names, types and distinct aliases where permitted. For example, `case-07 / actor A / record B / contact.email: [string withheld]` preserves the distinction without identifying either person. Explain transformations; do not substitute a fabricated response for the original.

For a state transition, number exhibits by case and order, not by customer name. Tie the initial state, recorded decision, resulting state, independent confirmation and cleanup to one operation. Mark gaps or changes of session. Do not splice events from different runs into one apparent timeline.

- **PCAP/PCAPNG:** a display filter does not edit the saved file. Prefer an approved timing table. When packets are indispensable, export only the permitted conversation and interval. Reopen the derivative without filters and review every endpoint, DNS name, TLS metadata, payload, comment and embedded decryption secret. Encryption does not hide all metadata.
- **Burp or other proxy projects:** never attach a session database. History, tabs, annotations and cached results can span customers. Export just the approved excerpts; base64 is not redaction. If the export cannot be independently inspected, withhold it.

After handoff record recipient, approved channel, retention deadline and review owner. Closure is not permission to publish. Require evidence of revocation where necessary; logging back in does not establish invalidation of earlier sessions.
