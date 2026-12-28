// The forward proxy the preview's orchestrator sends connector traffic through (ADAPTER_PROXY_URL).
// It answers the fake Notion host itself, refuses private addresses and Notion's own hosts, and
// passes everything else on. undici's ProxyAgent sends an http:// request with an absolute URI and
// tunnels an https:// one with CONNECT; the proxy takes both for either.

import { lookup } from "node:dns/promises";
import http from "node:http";
import net from "node:net";
import { pipeline } from "node:stream";
import { FAKE_NOTION_HOST } from "./fixture.mjs";

const PRIVATE = new net.BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
]) {
  PRIVATE.addSubnet(address, prefix, "ipv4");
}
for (const [address, prefix] of [
  ["::", 127],
  ["fc00::", 7],
  ["fe80::", 10],
]) {
  PRIVATE.addSubnet(address, prefix, "ipv6");
}

// An orchestrator restart puts the Notion connector's published URL back; the preview's token and
// writes must not follow it.
const REAL_NOTION = /(?:^|\.)notion\.(?:com|so|site)$/i;

/** The address to connect to for `hostname`, or null when the proxy refuses it. Rejects when the name does not resolve. */
async function permittedAddress(hostname) {
  if (REAL_NOTION.test(hostname)) {
    return null;
  }
  const addresses = await lookup(hostname, { all: true });
  const isPrivate = addresses.some(({ address, family }) =>
    PRIVATE.check(address, family === 6 ? "ipv6" : "ipv4"),
  );
  return isPrivate ? null : addresses[0].address;
}

function hostnameOf(url) {
  return url.hostname.replace(/^\[|\]$/g, "");
}

/** A proxy server that hands requests for the fake host to `notionServer`. */
export function createProxy(notionServer) {
  const proxy = http.createServer(async (req, res) => {
    const target = URL.parse(req.url);
    if (target?.protocol !== "http:") {
      res.writeHead(400).end("an absolute http:// URI is required");
      return;
    }
    const hostname = hostnameOf(target);
    if (hostname === FAKE_NOTION_HOST) {
      req.url = `${target.pathname}${target.search}`;
      notionServer.emit("request", req, res);
      return;
    }
    const address = await permittedAddress(hostname).catch(() => undefined);
    if (!address) {
      res.writeHead(address === null ? 403 : 502).end();
      return;
    }
    const { "proxy-connection": _connection, "proxy-authorization": _auth, ...headers } = req.headers;
    const upstream = http.request(
      {
        host: address,
        port: target.port || 80,
        method: req.method,
        path: `${target.pathname}${target.search}`,
        headers: { ...headers, host: target.host },
      },
      (answer) => {
        res.writeHead(answer.statusCode, answer.headers);
        pipeline(answer, res, () => {});
      },
    );
    upstream.on("error", () => (res.headersSent ? res.destroy() : res.writeHead(502).end()));
    req.pipe(upstream);
  });

  proxy.on("connect", async (req, socket, head) => {
    socket.on("error", () => socket.destroy());
    const refuse = (status) => socket.end(`HTTP/1.1 ${status}\r\nContent-Length: 0\r\n\r\n`);
    const target = URL.parse(`http://${req.url}`);
    if (!target) {
      refuse("400 Bad Request");
      return;
    }
    const hostname = hostnameOf(target);
    if (hostname === FAKE_NOTION_HOST) {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      socket.unshift(head);
      notionServer.emit("connection", socket);
      return;
    }
    const address = await permittedAddress(hostname).catch(() => undefined);
    if (!address) {
      refuse(address === null ? "403 Forbidden" : "502 Bad Gateway");
      return;
    }
    const upstream = net.connect(Number(target.port || 80), address);
    let connected = false;
    upstream.once("connect", () => {
      connected = true;
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.write(head);
      pipeline(socket, upstream, () => {});
      pipeline(upstream, socket, () => {});
    });
    upstream.on("error", () => (connected ? socket.destroy() : refuse("502 Bad Gateway")));
    socket.on("close", () => upstream.destroy());
  });

  return proxy;
}
