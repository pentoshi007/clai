# API protocols: GraphQL, gRPC, WebSocket, and hidden APIs

Use when the API is not plain REST: GraphQL, gRPC/transcoded RPC, WebSocket/SSE, or when the reachable API is larger than the visible one (old versions, internal routes, spec leaks). Parent method: [web and API](web-api.md) — the authorization matrix applies unchanged; only the transport differs.

## GraphQL

Introspection is a mapping aid, not a finding. Try it in tiers: the full introspection query, a trimmed query if the full one is blocked, then a minimal `__schema { types { name } }` as the last probe. If it is disabled, field suggestions and client-query mining (bundles, mobile apps, persisted queries) usually recover the schema.

- **Authorization is per-resolver, per-field.** Route middleware proves nothing about fields. Replay the REST authorization matrix through GraphQL: object IDs in arguments, `node`/global IDs decoded and swapped across types and tenants, mutations mirroring REST writes, and nested fields that traverse from an owned object into foreign data. Also test mutations reachable through GET (CSRF when the server accepts them) and a GraphiQL or playground UI exposed unauthenticated; field-suggestion errors leak schema names.
- **Cross-API desync:** where REST and GraphQL expose the same resources, test revoke-in-one/grant-in-other orderings and stale privilege after role/membership changes. Dual-write surfaces are where enforcement diverges.
- **Batching and aliasing:** arrays of operations and aliased mutations multiply attempts per request — test whether rate limits, OTP verification, and duplicate-operation semantics count requests or operations. Prove with your own accounts at bounded volume.
- **Cost and errors:** depth/complexity limits are tested in a test tenant only; error messages leaking query/stack detail are oracle fuel for [injection](web-injection.md), not findings alone.
- **Subscriptions:** subscribe to another principal's channel/topic and prove receipt of their events; handshake-only checks with unchecked subscription arguments are the usual gap.
- **Fintech caution:** payment/ledger GraphQL deserves field-level scrutiny on amounts, idempotency keys, and partial-error handling — a mutation that partially succeeds may still move value. Verify durable ledger state, not the response envelope.

## gRPC and transcoded RPC

- **Reflection** enumerates services/methods when enabled — a catalog, not a compromise. The finding is calling a method without the authorization its internal callers assume.
- **Per-method authorization:** metadata-based identity per method, not per connection. Test unauthenticated and cross-tenant calls method by method, especially admin-named services.
- **Transcoders are the external surface:** grpc-gateway, gRPC-Web, and Connect re-expose internal methods over HTTP/JSON, often without the mesh's identity checks, and proxies may forward caller-supplied identity metadata (`x-user-id`, `x-tenant-id`) unstripped. Test the transcoded route as an unauthenticated/low-privilege user and with spoofed identity metadata.
- **Schema recovery:** leaked `.proto`/protosets or gateway OpenAPI mappings unlock reflection-off targets; treat them as recon, then test authorization.
- **Do not** run HTTP/2 rapid-reset or load-style checks without explicit authorization; version/mitigation fingerprinting answers the question safely.

## WebSocket and SSE

- **Handshake vs per-message authorization:** the upgrade may be authenticated while later messages are not re-checked. Subscribe/publish as another principal, replay captured frames under a different identity, and test topic/channel ownership per message.
- **Cross-site WebSocket hijacking:** missing `Origin` validation plus cookie auth lets an attacker page drive the victim's socket. Prove message read/write from your origin in a browser.
- **Framework namespaces:** socket.io/SignalR/Phoenix room and namespace joins are authorization decisions — join foreign rooms explicitly and prove receipt.
- **Frame-level parsing:** type confusion between frame payload types, prototype pollution through JSON frames, and oversized or malformed message handling — each with a valid baseline frame as control.
- **Revocation:** after logout, downgrade, or removal, does the open stream keep delivering? Long-lived streams outliving authorization is a session bug ([authentication and session](web-auth-session.md)).

## Shadow, zombie, and versioned APIs

Improper inventory is a top source of criticals because old surfaces keep old enforcement:

1. **Enumerate the version surface:** current, prior, mobile, internal, and partner variants of the same operations (paths, hosts, headers, client fingerprints). Retired does not mean unrouted — verify cheaply with controls.
2. **Pull every reachable spec:** OpenAPI/Swagger documents at the common paths (`/swagger.json`, `/openapi.json`, `/api-docs`) including per-version and gateway copies, GraphQL schemas, gateway route tables. A spec is a map; test the operations, do not report the document alone unless it exposes secrets or internal attack surface.
3. **Behavioral diff:** run the same authorization matrix on old vs current versions and disposition the deltas. The missing fix on the old version is the finding.
4. **SPA/API separation:** single-page apps often call APIs behind SSO that are directly reachable without the UI's flow. Drive the API directly with your own tokens; UI gating is not authorization. Mine bundles for base URLs, feature flags, and admin routes ([recon and surface expansion](recon-surface.md)).

## API misconfiguration that actually pays

- Verbose errors that return stack/SQL/internal hostnames usable as oracles.
- Spec/playground exposure in production that reveals internal operations (then test them).
- OData-style query options (`$filter`/`$expand`) reaching data the UI never shows.
- Mass assignment and excessive data exposure — owned by the authorization matrix in [web and API](web-api.md); test here when the protocol (GraphQL fields, RPC messages) is the carrier.
- Debug/management operations exposed through the API plane (reload, cache purge, impersonation helpers) — test authorization, prove effect.

## False-positive killers

- Introspection/reflection/spec exposure alone is inventory, not impact.
- A transcoded route answering `OK` to an empty request is not authorization bypass until it returns or changes protected data.
- Subscription connection success is not foreign-data receipt.
- Version banners do not prove the old code path is routed — show the differential behavior.

## When blocked

Recover the schema from clients (bundles, apps, SDKs) when server discovery is shut; research the framework's authorization model (resolver middleware, interceptors, gateway filters) for the exact version; test the same operation through every transport that carries it — enforcement rarely matches across REST/GraphQL/RPC/mobile.

**Field kit.** GraphQL schema tooling and batching via the proxy; gRPC reflection clients and protoset tooling; browser automation for WebSocket/CSWSH proofs; spec diffing across versions with the shared authorization matrix as the test oracle.
