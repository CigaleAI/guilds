/**
 * The display and ports of an instance's container, the same in every one: each container has its
 * own network, so no two instances meet on a port.
 */
export const INSTANCE_PORTS = {
  /** The X display number. */
  display: 10,
  /** The display's VNC server, which websockify bridges. */
  vnc: 5910,
  /** Chrome's DevTools port. */
  cdp: 9300,
  /** The DevTools relay gost serves on every interface, forwarding to `cdp` with Chrome's Host. */
  cdpRelay: 9400,
  /** The noVNC page and WebSocket the Browser tab proxies to. */
  novnc: 6100,
  /** The terminal the CLI tab proxies to. */
  ttyd: 7700,
  /** The first and last port of the block the agent's own servers use. */
  portsFrom: 20000,
  portsTo: 20099,
} as const;
