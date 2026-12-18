import { execFile } from "node:child_process";
import { userInfo } from "node:os";
import { JOB_ABSENT, PRODUCTION_RECORDER } from "../../../server/recorder-service";

/**
 * The state of the machine's live recorder job: its pid, "inactive" (loaded, no process), or "absent" (no such job). Read-only:
 * the suites that start a sandbox daemon compare it before and after, because the live recorder serves running agent
 * sessions and must not be restarted or removed by a test. A command that fails for any other reason throws, so a broken
 * inspection is never read as "absent".
 */
export function liveRecorderPid(): Promise<string> {
  const mac = process.platform === "darwin";
  const file = mac ? "/bin/launchctl" : "systemctl";
  const args = mac ? ["print", `gui/${userInfo().uid}/${PRODUCTION_RECORDER.label}`] : ["--user", "show", `${PRODUCTION_RECORDER.unit}.service`, "-p", "MainPID,LoadState"];
  return new Promise((resolve, reject) =>
    execFile(file, args, { timeout: 10_000 }, (error, stdout, stderr) => {
      const text = `${stdout}${stderr}`;
      if (mac) {
        if (error) return JOB_ABSENT.test(text) ? resolve("absent") : reject(new Error(`launchctl print failed: ${text.slice(0, 200)}`));
        return resolve(/^\s*pid = (\d+)/m.exec(stdout)?.[1] ?? "inactive");
      }
      if (error) return reject(new Error(`systemctl show failed: ${text.slice(0, 200)}`));
      if (/^LoadState=not-found/m.test(stdout)) return resolve("absent");
      const pid = /^MainPID=(\d+)/m.exec(stdout)?.[1];
      if (pid === undefined) return reject(new Error(`systemctl show gave no MainPID: ${text.slice(0, 200)}`));
      resolve(pid === "0" ? "inactive" : pid);
    }),
  );
}
