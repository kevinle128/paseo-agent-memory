// Windows has no lsof: `netstat -ano -p tcp` names the process that owns a client's local port.

/**
 * The pid on the client's own line: local 127.0.0.1:<clientPort>, remote the recorder. The state word is not matched because
 * netstat prints it in the language of the system. Pid 0 (a closing socket) and the recorder's own pid are never an answer.
 */
export function pidFromNetstat(text, clientPort, recorderPort, selfPid) {
  const line = new RegExp(`^\\s*TCP\\s+127\\.0\\.0\\.1:${Number(clientPort)}\\s+127\\.0\\.0\\.1:${Number(recorderPort)}\\s+\\S+\\s+(\\d+)\\s*$`, "m").exec(String(text));
  const pid = line ? Number(line[1]) : 0;
  return pid > 0 && pid !== selfPid ? pid : null;
}
