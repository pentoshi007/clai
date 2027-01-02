// Feature: web-search-and-fetch, Property 9: Binary content is saved, never decoded inline
//
// Validates: Requirements 2.9, 2.30 as relaxed by BK-22
//
// For any response whose Content-Type matches `image/*`, `application/octet-stream`,
// `application/pdf`, or `video/*`, AND for any `responseMode` (readable or raw),
// the `web.fetch` pipeline must keep the bytes out of the decoded body, save them
// to an artifact file, and return a short notice naming the content type and path.
// `responseMode="raw"` does not bypass this (Requirement 2.30).
//
// The pipeline runs through `webFetchCore` with stubbed `httpsRequest` and
// `dnsLookup` so no network I/O happens. DNS resolves to a public IP
// (93.184.216.34, example.com) so the SSRF guard does not short-circuit before
// the response phase, and the request URL uses example.com so the hostname
// classifier passes.

import { EventEmitter } from "node:events";
import { readFile, rm } from "node:fs/promises";
import type {
  ClientRequest,
  IncomingMessage,
} from "node:http";
import type { Socket } from "node:net";
import type { TLSSocket } from "node:tls";

import { describe, expect, it } from "vitest";
import fc from "fast-check";

import {
  webFetchCore,
  type DnsLookupFn,
  type HttpsRequestFn,
} from "../../src/tools/web/fetch-core.js";
import type { ResponseMode } from "../../src/tools/web/types.js";

// ---------------------------------------------------------------------------
// Generators
// ---------------------------------------------------------------------------

/**
 * MIME subtype token generator. Restricted to the RFC 6838 token charset so
 * the resulting Content-Type stays parseable and round-trips through the
 * pipeline's `headerString` / `BINARY_CONTENT_TYPE_PATTERNS` checks
 * unmodified.
 */
const mimeSubtypeArb = fc
  .stringMatching(/^[a-zA-Z0-9.+\-]{1,24}$/)
  .filter((s) => s.length > 0);

/**
 * Generator covering every binary Content-Type prefix listed in Requirement
 * 2.9 plus arbitrary subtypes:
 *
 *   - `image/<subtype>`                — matches `^image\//i`
 *   - `video/<subtype>`                — matches `^video\//i`
 *   - `application/octet-stream[suf]`  — matches `^application/octet-stream/i`
 *   - `application/pdf[suf]`           — matches `^application/pdf/i`
 *
 * Plus a handful of canonical real-world examples so the property does not
 * need to rediscover them every run via shrinking.
 */
const binaryContentTypeArb = fc.oneof(
  mimeSubtypeArb.map((s) => `image/${s}`),
  mimeSubtypeArb.map((s) => `video/${s}`),
  mimeSubtypeArb.map((s) => `application/octet-stream+${s}`),
  fc.constant("application/octet-stream"),
  mimeSubtypeArb.map((s) => `application/pdf+${s}`),
  fc.constant("application/pdf"),
  fc.constantFrom(
    "image/png",
    "image/gif",
    "image/jpeg",
    "image/webp",
    "image/svg+xml",
    "video/mp4",
    "video/webm",
    "video/quicktime",
  ),
);

/** Both supported response modes plus `undefined` to cover the default. */
const responseModeArb = fc.oneof(
  fc.constant<ResponseMode | undefined>(undefined),
  fc.constant<ResponseMode | undefined>("readable"),
  fc.constant<ResponseMode | undefined>("raw"),
);

/**
 * Charset / parameter suffix appended after the base content type. Exercises
 * the prefix-anchored regex behaviour (e.g. `image/png; charset=utf-8` must
 * still match `^image\//i`).
 */
const charsetSuffixArb = fc.oneof(
  fc.constant(""),
  fc.constant("; charset=utf-8"),
  fc.constant(";charset=binary"),
  fc.constant("; boundary=---x"),
);

// ---------------------------------------------------------------------------
// Transport stubs
// ---------------------------------------------------------------------------

function makeBinaryHttpsStub(contentType: string): HttpsRequestFn {
  return function fakeHttpsRequest(_url, _options): ClientRequest {
    const req = new EventEmitter() as ClientRequest;
    // `req.end()` is the last thing `issueHop` calls before awaiting events.
    (req as unknown as { end: () => void }).end = () => {};

    // Drive the event sequence on `setImmediate` so the synchronous
    // listener registration in `issueHop` (req.on('socket'), req.on('response'),
    // req.on('error')) completes before any event fires.
    setImmediate(() => {
      const socket = makeFakeTlsSocket();
      req.emit("socket", socket as unknown as Socket);

      setImmediate(() => {
        socket.emit("connect");
        setImmediate(() => {
          socket.emit("secureConnect");
          setImmediate(() => {
            const res = makeFakeResponse(contentType);
            req.emit("response", res);
            setImmediate(() => {
              res.emit("data", PAYLOAD);
              res.emit("end");
            });
          });
        });
      });
    });

    return req;
  };
}

/**
 * Minimal `tls.TLSSocket` stub: an EventEmitter plus the three accessors
 * that `Capture.markTlsHandshaked` reads (`getProtocol`, `getCipher`,
 * `getPeerCertificate`). The peer-certificate fields are intentionally
 * blank — they go unread on the binary-content path because that path
 * fails before TLS info reaches the metadata budget.
 */
function makeFakeTlsSocket(): EventEmitter & TLSSocket {
  const socket = new EventEmitter() as EventEmitter & TLSSocket;
  (socket as unknown as { getProtocol: () => string }).getProtocol = () =>
    "TLSv1.3";
  (socket as unknown as { getCipher: () => { name: string } }).getCipher =
    () => ({ name: "TLS_AES_128_GCM_SHA256" });
  (
    socket as unknown as {
      getPeerCertificate: () => Record<string, unknown>;
    }
  ).getPeerCertificate = () => ({});
  return socket;
}

const PAYLOAD = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0xff, 0x42, 0x49, 0x4e, 0x4d, 0x41, 0x52, 0x4b]);
const PAYLOAD_MARKER = "BINMARK";

function makeFakeResponse(contentType: string): IncomingMessage {
  const res = new EventEmitter() as IncomingMessage;
  res.statusCode = 200;
  res.headers = { "content-type": contentType };
  res.destroy = () => res;
  res.pause = () => res;
  res.resume = () => res;
  return res;
}

/**
 * DNS stub returning a public IP (example.com's canonical address). The
 * SSRF classifier accepts any address outside loopback / RFC1918 /
 * link-local / cloud-metadata / CGNAT, so the pipeline reaches the
 * response-handling phase where the binary check lives.
 */
const publicIpDnsLookup: DnsLookupFn = async () => ({
  address: "93.184.216.34",
  family: 4,
});

// ---------------------------------------------------------------------------
// Property
// ---------------------------------------------------------------------------

describe("Property 9: Binary content is saved, never decoded inline", () => {
  it("saves every binary content type to an artifact for any responseMode", async () => {
    await fc.assert(
      fc.asyncProperty(
        binaryContentTypeArb,
        charsetSuffixArb,
        responseModeArb,
        async (baseType, charsetSuffix, responseMode) => {
          const fullContentType = `${baseType}${charsetSuffix}`;

          const outcome = await webFetchCore(
            {
              url: "https://example.com/",
              ...(responseMode !== undefined ? { responseMode } : {}),
            },
            {
              httpsRequest: makeBinaryHttpsStub(fullContentType),
              dnsLookup: publicIpDnsLookup,
            },
          );

          try {
            expect(outcome.ok).toBe(true);
            expect(outcome.error).toBeUndefined();
            expect(outcome.metadata.status).toBe(200);
            expect(outcome.body).toContain(`Binary content (${fullContentType}) saved to `);
            expect(outcome.body).toContain(`(${PAYLOAD.length} bytes, sha256 `);
            expect(outcome.body).not.toContain(PAYLOAD_MARKER);
            expect(outcome.binaryPath).toBeDefined();
            expect(outcome.body).toContain(outcome.binaryPath!);
            expect(await readFile(outcome.binaryPath!)).toEqual(PAYLOAD);
          } finally {
            if (outcome.binaryPath) await rm(outcome.binaryPath, { force: true });
          }
        },
      ),
      { numRuns: 100 },
    );
  });
});
