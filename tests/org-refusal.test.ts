import { brotliCompressSync, gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
// @ts-expect-error the recorder is plain JavaScript without type declarations
import { parseHeaders } from "../recorder/http-parser.mjs";
// @ts-expect-error the recorder is plain JavaScript without type declarations
import { isOrgRefusal } from "../recorder/rewrite.mjs";

const refusal = JSON.stringify({ type: "error", error: { type: "oauth_org_not_allowed", message: "organisation not allowed" } });
const chunked = (body: Buffer) => Buffer.concat([Buffer.from(`${body.length.toString(16)}\r\n`), body, Buffer.from("\r\n0\r\n\r\n")]);

describe("organisation refusal body", () => {
  it("reads a plain JSON body", () => {
    expect(isOrgRefusal({}, Buffer.from(refusal))).toBe(true);
  });

  it("reads a Brotli body", () => {
    expect(isOrgRefusal({ "content-encoding": "br" }, brotliCompressSync(Buffer.from(refusal)))).toBe(true);
  });

  it("reads a gzip body", () => {
    expect(isOrgRefusal({ "content-encoding": "gzip" }, gzipSync(Buffer.from(refusal)))).toBe(true);
  });

  it("reads a chunked Brotli body", () => {
    expect(isOrgRefusal({ "transfer-encoding": "chunked", "content-encoding": "br" }, chunked(brotliCompressSync(Buffer.from(refusal))))).toBe(true);
  });

  it("does not take a Brotli body that is cut off", () => {
    const whole = brotliCompressSync(Buffer.from(refusal));
    expect(isOrgRefusal({ "content-encoding": "br" }, whole.subarray(0, whole.length - 6))).toBe(false);
  });

  it("does not take a plain body that is cut off", () => {
    expect(isOrgRefusal({}, Buffer.from(refusal.slice(0, 40)))).toBe(false);
  });

  it("does not take a body that is not JSON, or an empty one", () => {
    expect(isOrgRefusal({}, Buffer.from("oauth_org_not_allowed"))).toBe(false);
    expect(isOrgRefusal({}, Buffer.alloc(0))).toBe(false);
  });

  it("does not take a body whose declared compression is wrong or unsupported", () => {
    for (const encoding of ["gzip", "br", "deflate", "zstd", "gzip, br"]) expect(isOrgRefusal({ "content-encoding": encoding }, Buffer.from(refusal))).toBe(false);
    expect(isOrgRefusal({ "content-encoding": "gzip" }, brotliCompressSync(Buffer.from(refusal)))).toBe(false);
    expect(isOrgRefusal({ "content-encoding": "identity" }, Buffer.from(refusal))).toBe(true);
  });

  it("does not take bytes that are not UTF-8, or an unsupported transfer encoding", () => {
    const bad = Buffer.concat([Buffer.from(refusal.slice(0, -2)), Buffer.from([0xff, 0xfe]), Buffer.from(refusal.slice(-2))]);
    expect(isOrgRefusal({}, bad)).toBe(false);
    expect(isOrgRefusal({ "transfer-encoding": "gzip, chunked" }, chunked(Buffer.from(refusal)))).toBe(false);
    expect(isOrgRefusal({ "transfer-encoding": "compress" }, Buffer.from(refusal))).toBe(false);
    expect(isOrgRefusal({ "transfer-encoding": "chunked" }, chunked(Buffer.from(refusal)))).toBe(true);
  });

  it("combines repeated encoding header lines before judging them", () => {
    const headers = parseHeaders(["Transfer-Encoding: gzip", "Transfer-Encoding: chunked"]);
    expect(headers["transfer-encoding"]).toBe("gzip, chunked");
    expect(isOrgRefusal(headers, chunked(Buffer.from(refusal)))).toBe(false);
    expect(isOrgRefusal(parseHeaders(["Content-Encoding: gzip", "Content-Encoding: br"]), Buffer.from(refusal))).toBe(false);
    expect(isOrgRefusal(parseHeaders(["Transfer-Encoding: chunked"]), chunked(Buffer.from(refusal)))).toBe(true);
    expect(parseHeaders(["X-A: 1", "X-A: 2"])["x-a"]).toBe("2");
  });

  it("does not take another provider error, also when the text appears elsewhere", () => {
    expect(isOrgRefusal({}, Buffer.from(JSON.stringify({ error: { type: "permission_error" } })))).toBe(false);
    expect(isOrgRefusal({}, Buffer.from(JSON.stringify({ error: { type: "permission_error", message: "oauth_org_not_allowed" } })))).toBe(false);
    expect(isOrgRefusal({}, Buffer.from("null"))).toBe(false);
  });
});
