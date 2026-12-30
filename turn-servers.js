// Relay (TURN) servers from Cloudflare Realtime, for networks where two browsers cannot reach each other directly.
//
// Off unless BOTH TURN_KEY_ID and TURN_KEY_API_TOKEN are set: the calls then run on the page's own STUN servers, as always.
// The key stays on this server. Each participant gets credentials of their own, only after being admitted to a room, and they
// expire. Relayed traffic costs money, so they are never handed to someone who is not in a call.
const CREDENTIALS_URL = "https://rtc.live.cloudflare.com/v1/turn/keys";
const TTL_SECONDS = 6 * 60 * 60; // longer than any call: a new participant can still be reached near the end of it
const TIMEOUT_MS = 3000;

/** @return a function that resolves with the `iceServers` for one participant (null if Cloudflare fails), or null when TURN is off. */
function createTurnServers({ keyId, apiToken, fetchImpl = fetch, timeoutMs = TIMEOUT_MS } = {}) {
  if (!keyId || !apiToken) return null;

  return async function turnServers() {
    try {
      const response = await fetchImpl(`${CREDENTIALS_URL}/${encodeURIComponent(keyId)}/credentials/generate-ice-servers`, {
        method: "POST",
        headers: { Authorization: `Bearer ${apiToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ ttl: TTL_SECONDS }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const { iceServers } = await response.json();
      if (!Array.isArray(iceServers) || iceServers.length === 0) throw new Error("no iceServers in the answer");
      return iceServers;
    } catch (error) {
      // Never keeps anyone out of a call: most networks connect without the relay.
      console.error("TURN credentials failed, joining without relay:", error.message);
      return null;
    }
  };
}

module.exports = { createTurnServers, TTL_SECONDS };
