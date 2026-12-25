// Which process owns a client's connection to the recorder. macOS and Linux ask lsof; Windows has no lsof and asks netstat.
// A port number alone does not name a connection: only the pair of both ends does.

/**
 * The pid on the client's own line: local 127.0.0.1:<clientPort>, remote the recorder. The state word is not matched because
 * netstat prints it in the language of the system. Pid 0 (a closing socket) and the recorder's own pid are never an answer.
 */
export function pidFromNetstat(text, clientPort, recorderPort, selfPid) {
  const line = new RegExp(`^\\s*TCP\\s+127\\.0\\.0\\.1:${Number(clientPort)}\\s+127\\.0\\.0\\.1:${Number(recorderPort)}\\s+\\S+\\s+(\\d+)\\s*$`, "m").exec(String(text));
  const pid = line ? Number(line[1]) : 0;
  return pid > 0 && pid !== selfPid ? pid : null;
}

/**
 * The same rule for `lsof -Fpn`: a `p<pid>` line starts a process and each `n<local>-><remote>` line below it is one of its
 * connections. lsof selects by port number, so it also lists processes that have nothing to do with this connection.
 */
export function pidFromLsof(text, clientPort, recorderPort, selfPid) {
  const own = `n127.0.0.1:${Number(clientPort)}->127.0.0.1:${Number(recorderPort)}`;
  let pid = 0;
  for (const line of String(text).split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line === own && pid > 0 && pid !== selfPid) return pid;
  }
  return null;
}
