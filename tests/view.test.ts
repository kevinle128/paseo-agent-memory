import { describe, expect, it } from "vitest";
import { RENEW_WINDOW_MS } from "../shared/constants";
import type { AccountStatus } from "../shared/status";
import * as settings from "../shared/settings";
import * as view from "../shared/view";
import { credentialMatchesOrigin, isRenewDue, refetchIntervalFor, screenFor } from "../shared/view";

const origin = "https://am.example.net";
const account = { username: "an" };
const states: Record<string, AccountStatus> = {
  signed_out: { state: "signed_out", origin },
  waiting: { state: "waiting_browser", origin, verificationUri: `${origin}/x`, expiresAt: "2026-01-01T00:00:00Z" },
  pending: { state: "account_pending", origin, requestedAt: "2026-01-01T00:00:00Z" },
  connected: { state: "connected", origin, account, teams: [], deviceName: "d", expiresAt: "2026-01-01T00:00:00Z", renewDue: false },
  expired: { state: "expired", origin, account, deviceName: "d", expiredAt: "2026-01-01T00:00:00Z" },
};

describe("screenFor", () => {
  it("maps signed out and expired to the login screen", () => {
    expect(screenFor(states.signed_out)).toBe("login");
    expect(screenFor(states.expired)).toBe("login");
    expect(screenFor(states.waiting)).toBe("waiting");
    expect(screenFor(states.pending)).toBe("pending");
    expect(screenFor(states.connected)).toBe("connected");
  });
});

describe("refetchIntervalFor", () => {
  it("polls fast while waiting and slowly once settled", () => {
    expect(refetchIntervalFor(states.waiting)).toBe(2_000);
    expect(refetchIntervalFor(states.pending)).toBe(5_000);
    expect(refetchIntervalFor(states.connected)).toBe(60_000);
    expect(refetchIntervalFor(states.expired)).toBe(60_000);
    expect(refetchIntervalFor(states.signed_out)).toBe(false);
    expect(refetchIntervalFor(undefined)).toBe(false);
    const setup = { configuredAt: "2026-01-01T00:00:00Z", harnesses: [] };
    expect(refetchIntervalFor({ ...states.connected, setup: { ...setup, running: true } })).toBe(2_000);
    expect(refetchIntervalFor({ ...states.connected, setup: { ...setup, installing: ["claude"] } })).toBe(2_000);
    expect(refetchIntervalFor({ ...states.connected, removing: true })).toBe(2_000);
  });
});

describe("isRenewDue", () => {
  const now = 1_000_000_000_000;
  it("turns on exactly one day before expiry and off at expiry", () => {
    expect(isRenewDue(now + RENEW_WINDOW_MS + 1, now)).toBe(false);
    expect(isRenewDue(now + RENEW_WINDOW_MS, now)).toBe(true);
    expect(isRenewDue(now + 1, now)).toBe(true);
    expect(isRenewDue(now, now)).toBe(false);
    expect(isRenewDue(now - 1, now)).toBe(false);
  });
});

describe("credentialMatchesOrigin", () => {
  const legacy = "https://vtc.taildae6a9.ts.net:8126";
  const current = "https://am.vtczone.vn";
  it("matches a login saved with the old default address against the new default", () => {
    expect(credentialMatchesOrigin(current, legacy)).toBe(true);
  });
  it("matches the old default address on both sides", () => {
    expect(credentialMatchesOrigin(legacy, legacy)).toBe(true);
  });
  it("matches identical custom origins", () => {
    expect(credentialMatchesOrigin(origin, origin)).toBe(true);
  });
  it("does not match different custom origins", () => {
    expect(credentialMatchesOrigin(origin, "https://other.example.net")).toBe(false);
    expect(credentialMatchesOrigin(origin, legacy)).toBe(false);
  });
  it("does not match when the settings have no origin", () => {
    expect(credentialMatchesOrigin(null, legacy)).toBe(false);
  });
});

describe("the git state switch", () => {
  it("is off when nothing is stored", () => {
    expect(settings.gitCapture?.schema.parse({})).toEqual({ enabled: false });
  });
  it("is on only for a saved value that is ready and true", () => {
    const states = [{ status: "ready", values: { enabled: true } }, { status: "ready", values: { enabled: false } }, { status: "invalid" }, undefined];
    expect(states.map((state) => view.switchEnabled?.(state))).toEqual([true, false, false, false]);
  });
});
