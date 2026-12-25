/** The harness that a Paseo provider runs: an SLP seat (`slp-<family>-<role>`) is the harness of its family with another name. */
export const providerFamily = (provider: string): string => /^slp-([^-]+)-/.exec(provider)?.[1] ?? provider;
