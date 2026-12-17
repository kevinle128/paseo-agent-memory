import { findCliBinary, resolvePaths } from "../../server/harness-paths";

/** The git the plugin itself would find on this machine, so a test runs the same lookup on every platform. */
export const GIT: string = (await findCliBinary("git", process.env, resolvePaths())) ?? "git";
