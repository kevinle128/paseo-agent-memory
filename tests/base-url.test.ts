import { describe, expect, it } from "vitest";
import { canonicalOrigin, parseBaseUrl } from "../shared/base-url";
import { DEFAULT_ORIGIN, LEGACY_DEFAULT_ORIGIN } from "../shared/constants";

describe("parseBaseUrl", () => {
  it("accepts https origins and drops a trailing slash", () => {
    expect(parseBaseUrl("https://am.example.net")).toEqual({ ok: true, origin: "https://am.example.net" });
    expect(parseBaseUrl("  https://am.example.net:8443/ ")).toEqual({
      ok: true,
      origin: "https://am.example.net:8443",
    });
  });

  it("accepts http only on loopback hosts", () => {
    for (const host of ["localhost", "127.0.0.1", "[::1]"]) {
      expect(parseBaseUrl(`http://${host}:18125`).ok).toBe(true);
    }
    expect(parseBaseUrl("http://am.example.net")).toEqual({ ok: false, reason: "insecure" });
    expect(parseBaseUrl("http://10.0.0.5")).toEqual({ ok: false, reason: "insecure" });
  });

  it("refuses paths, queries, hashes and credentials", () => {
    for (const bad of [
      "https://am.example.net/panel",
      "https://am.example.net/?a=1",
      "https://am.example.net/#x",
      "https://user:pw@am.example.net",
    ]) {
      expect(parseBaseUrl(bad)).toEqual({ ok: false, reason: "not_origin" });
    }
  });

  it("refuses garbage and other schemes", () => {
    expect(parseBaseUrl("")).toEqual({ ok: false, reason: "invalid" });
    expect(parseBaseUrl("not a url")).toEqual({ ok: false, reason: "invalid" });
    expect(parseBaseUrl("ftp://am.example.net")).toEqual({ ok: false, reason: "invalid" });
  });

  it("defaults to the public Panel address", () => {
    expect(DEFAULT_ORIGIN).toBe("https://am.vtczone.vn");
    expect(parseBaseUrl(DEFAULT_ORIGIN)).toEqual({ ok: true, origin: DEFAULT_ORIGIN });
  });
});

describe("canonicalOrigin", () => {
  it("moves the old tailnet default to the public default", () => {
    expect(canonicalOrigin(LEGACY_DEFAULT_ORIGIN)).toBe(DEFAULT_ORIGIN);
  });

  it("leaves any other address alone", () => {
    for (const other of [DEFAULT_ORIGIN, "https://am.example.net", "https://vtc.taildae6a9.ts.net:9999", "http://localhost:18125"]) {
      expect(canonicalOrigin(other)).toBe(other);
    }
  });
});
