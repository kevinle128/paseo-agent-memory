// A separate process for the client lookup test. The test tells it each step; all traffic stays on loopback.
import { readFileSync } from "node:fs";
import net from "node:net";
import tls from "node:tls";

let client;

process.on("message", (m) => {
  if (m.step === "connect") connect(m);
  else if (m.step === "hold") hold(m);
  else request(m);
});

/** Connects to the recorder from a local port that the system chooses, and tells the test which one. */
function connect({ recorderPort }) {
  client = net.connect({ host: "127.0.0.1", port: recorderPort }, () => process.send({ port: client.localPort }));
}

/** Keeps a connection open on ::1 that uses the same local port number as the client. */
function hold({ port }) {
  const server = net.createServer(() => {});
  server.listen(0, "::1", () => {
    net.connect({ host: "::1", port: server.address().port, localAddress: "::1", localPort: port }, () => process.send({}));
  });
}

/** Sends one request through the recorder on the client's connection and keeps it open. */
function request({ caFile, bytes }) {
  const started = Date.now();
  client.write("CONNECT api.anthropic.com:443 HTTP/1.1\r\nHost: api.anthropic.com:443\r\n\r\n");
  client.once("data", () => {
    const openedMs = Date.now() - started;
    const secure = tls.connect({ socket: client, servername: "api.anthropic.com", ca: readFileSync(caFile, "utf8"), ALPNProtocols: ["http/1.1"] });
    secure.once("secureConnect", () => secure.write(Buffer.from(bytes, "base64")));
    secure.once("data", () => process.send({ openedMs }));
  });
}
