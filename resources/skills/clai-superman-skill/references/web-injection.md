# Injection: query, template, file, and code execution

Use when user input reaches a query language, template engine, filesystem path, deserializer, or command interpreter. Parent method: [web and API](web-api.md). Every class below follows the same discipline: fingerprint the interpreter with paired probes, confirm with a differential oracle, climb only as far as needed, prove the smallest real effect on your own data.

## The universal injection method

1. **Baseline first.** Record status, size, timing, and body shape for the clean request. Every later claim is a diff against it.
2. **Grammar probes, not payload spray.** Send balance breakers (`'`, `"`, backtick, `)`) and observe: error text, size change, or silence each tell you which interpreter (if any) saw the input.
3. **Paired oracle.** True/false pairs, error pairs, or timing pairs with interleaved controls. A single slow response is weather, not injection; require repeated, non-overlapping timing separation or a boolean pair that flips reliably.
4. **Minimal proof.** One character of your own row, one owned file's contents, one callback with a unique marker. Maximal extraction is noise, risk, and usually unnecessary for severity.
5. **Automate last.** SQL/command automation only after manual confirmation of context and dialect, at minimal extraction. If the tool and your paired control disagree, the control wins.

For code-decided SQLi and timing differentials (echo normalization, duplicate baselines, median controls, verdict vocabulary), use the harnesses in [evidence and closure](evidence-reporting.md#deterministic-verification-harnesses).

## Try very hard: injection is where shallow attempts fail

Injection classes (SQLi, NoSQL, SSTI, command/argument injection, XXE, deserialization, LFI) are high-value targets, and the same intensity applies to any class generally considered critical/high in the target's domain or program. When a surface reaches an interpreter, enumerate every attack type and variation from the loaded guides and current research, then try them all — one or two standard payloads never exhaust a class. A WAF, 403/4xx, filter or failed beginner payload starts the bypass ladder ([edge and WAF](edge-waf.md)), not a verdict. When a primitive confirms, push it to its deepest in-scope impact (SQLi → auth bypass, hash/token extraction, file read/write, RCE; SSTI → sandbox escape → RCE; LFI → secrets → session forgery or execution) and prove each edge.

## SQL injection

Contexts decide everything: numeric, quoted string, identifier/`ORDER BY`, `LIKE`, JSON operators, and second-order (stored now, queried later in admin/export/worker paths). Hunt sorting, filtering, reporting, and date-range parameters as hard as search boxes — identifier contexts are missed by scanners and developers alike.

- **Confirm:** quote-balance errors, boolean pairs (`AND 1=1` vs `AND 1=2` in the same context), then dialect identification from error text or functions before heavy payloads.
- **Timing:** dialect-correct sleep (`SLEEP`, `pg_sleep`, `WAITFOR DELAY`) with interleaved no-sleep controls, multiple trials. A 200 ms delta on a 10 s payload is noise — retract it.
- **Bypass ladder:** case/keyword variation, inline comments as whitespace, encoding at the layer the backend decodes, alternative operators per dialect. Change one dimension per request and keep the benign twin.
- **Try every SQLi type and variation:** error-based, boolean-blind, time-blind, `UNION` (column-count discovery), stacked queries, out-of-band (DNS/HTTP callbacks), second-order (stored then queried in admin/export/worker), identifier/`ORDER BY`/`LIMIT`, `LIKE`, JSON operators, header/cookie/path contexts, ORM raw fragments. For each type try multiple variations: quote/comment styles, case and keyword alternatives, whitespace substitutes, encoding layers, alternative operators and functions per dialect, boolean pairs, and interleaved timing controls. When a WAF or filter blocks the normal payload, work the bypass ladder and research the exact DBMS/WAF/ORM version before recording blocked.
- **Prove:** `UNION` with column-count discovery, or one substring of your own record blind. File read/write and stacked-query execution are separate proofs with separate permission questions — do not assume them from a boolean oracle.
- **Escalate SQLi to its deepest impact:** authentication bypass, privileged token/hash extraction, database file read/write, and RCE paths where the DBMS and permissions allow (e.g., `xp_cmdshell`, UDF, `COPY ... TO PROGRAM`, `INTO OUTFILE` plus LFI, SQLite extension loading) — each edge proven separately.
- **ORM/raw-fragment reality:** modern SQLi lives in raw query fragments, ordering clauses, and ORM escape hatches. In code review, grep for string-built queries and raw fragments, then trace reachability ([code and supply chain](code-supply-chain.md)).

## NoSQL injection

Where JSON bodies or query parsers build document queries (MongoDB-class stores):

- **Operator injection:** replace a string value with an operator object (`{"$gt":""}`, `{"$ne":...}`, `{"$regex":".*"}`) in JSON; use bracket notation (`param[$ne]=`) where form/query parsers build objects. Login endpoints are the first test — an operator object that authenticates without a password is the proof.
- **Syntax injection:** where input is concatenated into a query string (e.g. `$where` JavaScript), break the string context instead of passing operators; use boolean character oracles on your own records.
- **Blind extraction:** regex prefix oracles character-by-character on controlled data only. `$where` JavaScript evaluation, where reachable, is a stronger primitive — prove evaluation with a timing pair before claiming data access.
- **False-positive killer:** an operator object echoed or ignored (200 with your own normal data) is not injection. Require the differential: operator changes the result set or the session.

## LDAP, XPath, and other filter interpreters

Wildcard and balance differentials on controlled directory data: `*` matching behavior, unbalanced parentheses changing errors, and boolean filter pairs. Know which directory you face — generic LDAP and Active Directory differ in schema, controls, and what injection buys; AD-facing injection chains toward [identity and AD](identity-ad.md), not just data reads. Directory injection that only errors is a lead; the finding is authentication bypass or unauthorized directory data from your test entries. Rule out the classic false positive first: a filter that errors identically for valid and invalid controlled entries is validation, not injection. Never enumerate real directory users beyond the controlled proof.

## Command injection and argument injection

Separate shell interpretation from direct execution: separators/substitution only work through a shell; argument injection (values starting with `-` reaching CLI tools as flags) works without one and is the modern variant — filenames, URLs, and formats passed to converters, archivers, and media tools. Try every variation: shell separators (`;`, `|`, `||`, `&&`, `&`, newline), substitution (`$()`, backticks), quote breaking, filter bypasses (encoding, whitespace substitutes, wildcards, variable expansion), blind time/callback confirmation with controls, and argument injection across alternate inputs, headers, filenames and formats that reach the same interpreter. A ping-shaped delay without interleaved controls proves nothing.

## SSTI: template injection

Fingerprint the engine before escaping it: arithmetic probes in each syntax family (`{{7*7}}`, `${7*7}`, `<%= 7*7 %>`, `#{7*7}`, `*{7*7}`, `@(7*7)` and relatives) — evaluated output (`49`) distinguishes SSTI from reflection. Try every engine family and syntax, then research the exact engine/version's sandbox model from primary sources; escapes are engine-specific and version-specific. Try multiple payload variations for the fingerprinted engine, including blind (time/callback) SSTI and sandbox escapes from current research. Rendered reflection alone is not SSTI, and a sandboxed evaluation that cannot reach a consequential object is a bounded finding — say which. Push a confirmed evaluation toward RCE through the engine's object graph and prove each step.

## XXE and XML parsers

Surfaces: XML bodies, SOAP, SAML assertions, SVG/DOCX/XLSX uploads, RSS/import features. Start with an internal-entity canary (safe expansion proves parsing), then a controlled external callback for blind cases — one unique payload per sink so callbacks attribute correctly. Billion-laughs-style expansion is a denial-of-service test; do not run it on production. Parser hardening varies per library and configuration: test the deployment, not the format. SAML-specific assertion handling: [authentication and session](web-auth-session.md).

## Deserialization

Identify the format and library before payloads: native serialized blobs, signed/encrypted cookies, cache/session payloads, message-queue bodies, `phar://`-style wrappers. The questions are who can supply bytes, whether integrity is actually verified (and with what key custody), and which gadget surface the deployed library set exposes. Signed blobs shift the bug to key custody and verification order. Gadget research belongs to the exact versions present — a generic gadget chain fired blindly proves nothing and risks stability. Framework specifics: [stack playbooks](web-stacks.md); audit method: [code and supply chain](code-supply-chain.md).

## LFI, path traversal, and file inclusion

Parameters named for files, pages, templates, languages, and downloads are the surface; JSON filename/path fields count equally.

- **Confirm with contents, not echoes.** An error message containing your path is formatting, not a read. Proof is real file contents (a known line from a harmless system file, or your own planted file), a filter-decoded source read, or a stable triple-confirmed length/timing differential between known-existing and known-absent files.
- **Traversal mechanics:** encoding and normalization differentials between the checker and the filesystem (see [web and API](web-api.md) parser seams), wrapper schemes where the stack supports them (`php://filter` source reads, archive wrappers), and null/control handling only where the runtime tolerates it.
- **Read targets that matter:** application config and secrets files, framework environment files, source of the including page, and process environment — each read is a separate sensitivity decision; stop at the least sensitive file that proves the primitive.
- **Escalation is separate:** log poisoning, upload-plus-include, and session-file inclusion each need their own preconditions proven (writability, path knowledge, execution context). File read alone does not imply code execution — claim the step you proved.
- **Write/delete variants:** traversal into write and delete operations is tested on your own files first, always.

## Prototype pollution (client and server JavaScript)

Find attacker-controlled merge paths (`__proto__`, `constructor.prototype`, nested JSON, query parsers), then prove actual pollution (a polluted property observed in server behavior or a second request), then a consequential gadget in the shipped code. A merge function existing, or a request body containing `__proto__` being accepted, is not a finding. Node stack depth: [stack playbooks](web-stacks.md).

## From primitive to RCE: compose honestly

RCE is usually a composition: template evaluation reaching an OS object, file write landing in an executed location, deserialization gadget reaching execution, SSRF reaching an internal execution console ([server-side requests](web-server-side.md)), or configuration fields rendered into executed config. Prove each edge with its own control and claim the composition you demonstrated end-to-end. "Could lead to RCE" without the final edge is the lower finding (file write, evaluation, SSRF) — report that accurately; it often chains later.

## False-positive killers (all classes)

- Reflected input, encoded output, or a WAF error page is not injection.
- Status-code-only differentials with byte-identical bodies are not oracles.
- Timing claims need interleaved controls and repeated trials.
- Error strings that format your input are not file reads, query execution, or fetches.
- Always run the negative control: the same probe with the grammar removed must behave like baseline.

## When blocked

Fingerprint harder before spraying wider: exact error text plus framework/library version is a searchable question. Research the interpreter's grammar and the framework's parameterization behavior, then return with one new discriminating probe. Pull current bypasses and payload families from PortSwigger, HackTricks, PayloadsAllTheThings, disclosed reports, conference work and practitioner threads (X/Twitter, blogs) for the exact stack. WAF shaping the responses moves you to [edge and WAF](edge-waf.md), not to louder payloads. Record blocked only after the bypass ladder and multiple variations of every applicable type are exhausted.

**Field kit.** Manual proxy replay for confirmation; dialect-aware automation only after manual proof; a controlled callback listener with one unique payload per sink; language grep patterns for source review (string-built queries, merge functions, deserializers) feeding [code and supply chain](code-supply-chain.md).
