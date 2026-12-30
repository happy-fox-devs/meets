/* eslint-disable */
const assert = require("node:assert/strict");
const http = require("node:http");
const { describe, it, before, after } = require("node:test");
const { Server } = require("socket.io");
const { io: connectClient } = require("socket.io-client");
const { createTicketStore } = require("../rejoin-tickets");
const { attachSignaling } = require("../signaling");
const { createTurnServers } = require("../turn-servers");

const ICE = [{ urls: ["turn:turn.cloudflare.com:3478?transport=udp"], username: "u", credential: "c" }];
const answer = (status, body) => async () => ({ ok: status < 300, status, json: async () => body });

describe("TURN credentials", () => {
  it("is off unless both values are set", () => {
    assert.equal(createTurnServers({}), null);
    assert.equal(createTurnServers({ keyId: "k" }), null);
    assert.equal(createTurnServers({ keyId: "", apiToken: "t" }), null);
  });

  it("asks Cloudflare with the key and returns its servers", async () => {
    let call;
    const turn = createTurnServers({
      keyId: "k",
      apiToken: "secret",
      fetchImpl: async (url, options) => {
        call = { url, options };
        return { ok: true, status: 201, json: async () => ({ iceServers: ICE }) };
      },
    });
    assert.deepEqual(await turn(), ICE);
    assert.equal(call.url, "https://rtc.live.cloudflare.com/v1/turn/keys/k/credentials/generate-ice-servers");
    assert.equal(call.options.headers.Authorization, "Bearer secret");
    assert.deepEqual(JSON.parse(call.options.body), { ttl: 21600 });
  });

  it("a failure, an odd answer or silence means no relay, never an error", async () => {
    const never = (_url, { signal }) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
    for (const fetchImpl of [answer(401, {}), answer(201, {}), never]) {
      assert.equal(await createTurnServers({ keyId: "k", apiToken: "t", fetchImpl, timeoutMs: 50 })(), null);
    }
  });
});

describe("TURN through the socket server", () => {
  let backend, httpServer, io, tickets, asked, delay, result;
  const clients = [];
  before(async () => {
    backend = http.createServer((req, res) => {
      const ok = req.headers.authorization === "Bearer good";
      res.writeHead(ok ? 200 : 401, { "content-type": "application/json" });
      res.end(JSON.stringify({ authorized: ok, userName: "Ada" }));
    });
    await new Promise((r) => backend.listen(0, "127.0.0.1", r));
    tickets = createTicketStore();
    httpServer = http.createServer();
    io = new Server(httpServer);
    attachSignaling(io, {
      calendarApiUrl: `http://127.0.0.1:${backend.address().port}`,
      maxRoomSize: 8,
      tickets,
      turnServers: async () => {
        asked++;
        await new Promise((r) => setTimeout(r, delay));
        return result;
      },
    });
    await new Promise((r) => httpServer.listen(0, "127.0.0.1", r));
  });
  after(async () => {
    clients.forEach((c) => c.close());
    await io.close();
    backend.close();
    backend.closeAllConnections?.();
  });
  /** A connected client that writes down what the server sends it, in order. */
  const connect = () =>
    new Promise((resolve) => {
      asked = 0;
      delay = 0;
      result = ICE;
      const s = connectClient(`http://127.0.0.1:${httpServer.address().port}`, { transports: ["websocket"], reconnection: false });
      s.seen = [];
      s.onAny((event, ...args) => s.seen.push([event, args[0]]));
      clients.push(s);
      s.on("connect", () => resolve(s));
    });
  const settle = (ms = 150) => new Promise((r) => setTimeout(r, ms));

  it("gives them to someone admitted, before anyone can call them", async () => {
    const a = await connect();
    a.emit("join-room", "t-1", a.id, "good");
    await settle();
    const b = await connect();
    a.on("user-connected", (id) => a.emit("offer", { offer: "o", to: id }));
    b.emit("join-room", "t-1", b.id, "good");
    await settle();
    assert.deepEqual(b.seen.map(([event]) => event), ["room-session", "ice-servers", "offer"]);
    assert.deepEqual(b.seen[1][1], ICE);
  });

  it("never asks for someone who is refused", async () => {
    const a = await connect();
    a.emit("join-room", "t-2", a.id, "bad");
    await settle();
    assert.equal(asked, 0);
    assert.deepEqual(a.seen.map(([event]) => event), ["error"]);
  });

  it("without servers the person still joins", async () => {
    const a = await connect();
    result = null;
    a.emit("join-room", "t-3", a.id, "good");
    await settle();
    assert.deepEqual(a.seen.map(([event]) => event), ["room-session"]);
  });

  it("someone who hangs up while they are being asked for is not admitted, and their ticket dies", async () => {
    const a = await connect();
    a.emit("join-room", "t-4", a.id, "good");
    await settle();
    const ticket = a.seen[0][1];
    a.close();
    const b = await connect();
    delay = 200;
    b.emit("join-room", "t-4", b.id, "bad", ticket);
    await settle(50);
    b.emit("leave-room");
    await settle(300);
    assert.deepEqual(b.seen, []);
    assert.equal(tickets.resume(ticket, "t-4"), null);
  });
});
