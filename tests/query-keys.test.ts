import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { INSTALLED_PLUGINS_QUERY_KEY, clearHubCaches } from "../client/query-keys";

describe("clearHubCaches", () => {
  const sessionKey = "session-a";

  function filled() {
    const client = new QueryClient();
    client.setQueryData([...INSTALLED_PLUGINS_QUERY_KEY, sessionKey], { plugins: [] });
    client.setQueryData(["account-status"], { state: "connected" });
    return client;
  }

  it("removes the installed plugin list on logout, and keeps the account status", async () => {
    const client = filled();
    clearHubCaches(client, "logout");
    expect(client.getQueryData([...INSTALLED_PLUGINS_QUERY_KEY, sessionKey])).toBeUndefined();
    expect(client.getQueryData(["account-status"])).toEqual({ state: "connected" });
  });

  it("removes an inactive installed plugin list when the connection is saved", async () => {
    const client = filled();
    clearHubCaches(client, "refresh");
    expect(client.getQueryData([...INSTALLED_PLUGINS_QUERY_KEY, sessionKey])).toBeUndefined();
  });
});
