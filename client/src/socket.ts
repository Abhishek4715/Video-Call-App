import { io } from "socket.io-client";

function getSignalingUrl() {
  const configuredUrl = import.meta.env.VITE_SIGNALING_URL;
  if (!configuredUrl) return undefined;

  const url = new URL(configuredUrl, window.location.origin);
  const loopbackHosts = ["localhost", "127.0.0.1", "::1", "[::1]"];
  const pageHostIsLoopback = loopbackHosts.includes(window.location.hostname);

  if (
    import.meta.env.DEV &&
    loopbackHosts.includes(url.hostname) &&
    !pageHostIsLoopback
  ) {
    url.hostname = window.location.hostname;
  }

  return url.toString();
}

export const socket = io(getSignalingUrl(), {
  autoConnect: false,
});