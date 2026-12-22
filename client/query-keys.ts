/** Shared React Query keys. Logout and a connection save clear inventory and the hub together. */
export const STATUS_QUERY_KEY = ["account-status"] as const;
export const INVENTORY_QUERY_KEY = ["local-inventory"] as const;
export const INVENTORY_HUB_QUERY_KEY = ["local-inventory", "hub"] as const;
// Nested under the inventory key so Logout and a connection save clear it together with the inventory.
export const INSTALLED_PLUGINS_QUERY_KEY = ["local-inventory", "plugins"] as const;
export const SKILL_HUB_QUERY_KEY = ["skill-hub"] as const;
/** The user's copy requests, shared by the hub, the sidebar count and the composer pill. */
export const SKILL_COPIES_QUERY_KEY = ["skill-copies"] as const;
export const TEAM_SKILLS_QUERY_KEY = ["skill-hub", "team-skills"] as const;

export interface HubQueryCache {
  cancelQueries(filters: { queryKey: readonly unknown[] }): Promise<void> | void;
  removeQueries(filters: { queryKey: readonly unknown[]; type?: "active" | "inactive" }): Promise<void> | void;
  resetQueries(filters: { queryKey: readonly unknown[]; type?: "active" | "inactive" }): Promise<void> | void;
}

export function clearHubCaches(queryClient: HubQueryCache, mode: "logout" | "refresh"): void {
  void queryClient.cancelQueries({ queryKey: INVENTORY_QUERY_KEY });
  void queryClient.cancelQueries({ queryKey: SKILL_HUB_QUERY_KEY });
  if (mode === "logout") {
    void queryClient.removeQueries({ queryKey: SKILL_COPIES_QUERY_KEY });
    void queryClient.removeQueries({ queryKey: INVENTORY_QUERY_KEY });
    void queryClient.removeQueries({ queryKey: SKILL_HUB_QUERY_KEY });
    return;
  }
  void queryClient.removeQueries({ queryKey: INVENTORY_QUERY_KEY, type: "inactive" });
  void queryClient.removeQueries({ queryKey: SKILL_HUB_QUERY_KEY, type: "inactive" });
  void queryClient.resetQueries({ queryKey: INVENTORY_QUERY_KEY, type: "active" });
  void queryClient.resetQueries({ queryKey: SKILL_HUB_QUERY_KEY, type: "active" });
}
