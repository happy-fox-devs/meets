"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { useParams, useSearchParams } from "next/navigation";
import { io, Socket } from "socket.io-client";
import { NESTWORKS_EXIT_URL } from "@/lib/nestworks";
import SimplePeer, { Instance as PeerInstance, SignalData } from "simple-peer";
import {
  Mic,
  MicOff,
  Video as VideoIcon,
  VideoOff,
  PhoneOff,
  MessageSquare,
  Send,
  Users,
} from "lucide-react";

// Types
interface PeerRef {
  peerId: string;
  peer: PeerInstance;
  userName?: string;
  stream?: MediaStream;
  muted?: boolean;
  videoOff?: boolean;
  /** Its connection could not be made, or was lost. */
  failed?: boolean;
}

interface Message {
  userName: string;
  message: string;
  time: string;
}

// Enough when two browsers can reach each other directly. The server adds relay servers when TURN is configured (turn-servers.js).
const STUN_SERVERS: RTCIceServer[] = [
  { urls: "stun:stun.l.google.com:19302" },
  { urls: "stun:global.stun.twilio.com:3478" },
];

/** A direct connection takes a few seconds; well past that, it is not going to happen on its own. */
const CONNECT_TIMEOUT_MS = 20_000;

// Decoded client-side for display only -- the server independently verifies
// the same token's signature before admitting the socket to the room.
function decodeJwtPayload(token: string): { fullName?: string } | null {
  try {
    const payload = token.split(".")[1];
    const json = atob(payload.replace(/-/g, "+").replace(/_/g, "/"));
    return JSON.parse(json);
  } catch {
    return null;
  }
}

const Video = ({
  stream,
  userName,
  muted,
  videoOff,
  failed,
}: {
  stream?: MediaStream;
  userName?: string;
  muted?: boolean;
  videoOff?: boolean;
  failed?: boolean;
}) => {
  const ref = useRef<HTMLVideoElement>(null);

  useEffect(() => {
    if (ref.current && stream) {
      ref.current.srcObject = stream;
      // Explicitly play to enable video on mobile browsers
      ref.current.play().catch((err) => {
        console.error("Error playing video:", err);
      });
    }
  }, [stream]);

  // Use prop videoOff instead of detecting track state
  const showVideo = !videoOff;

  return (
    <div
      onClick={() => ref.current?.play()}
      className="relative w-full h-full bg-black rounded-xl overflow-hidden shadow-lg border border-[#3c4043]"
    >
      <video
        ref={ref}
        autoPlay
        playsInline
        className={`w-full h-full object-cover ${!showVideo ? "hidden" : ""}`}
      />
      {!showVideo && (
        <div className="absolute inset-0 flex items-center justify-center bg-[#3c4043]">
          <div className="text-6xl font-bold text-white">
            {userName?.charAt(0).toUpperCase() || "?"}
          </div>
        </div>
      )}
      {failed && (
        <div role="alert" className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-[#3c4043] p-4 text-center text-white">
          <p className="font-medium">We can&apos;t connect you with {userName || "this participant"}</p>
          <p className="text-sm text-white/80">
            One of the two networks blocks video calls. Try another Wi-Fi or mobile data, turn off any VPN, and reload the page.
          </p>
        </div>
      )}
      <div className="absolute bottom-4 left-4 bg-black/60 px-3 py-1 rounded-full text-white text-sm font-medium backdrop-blur-md">
        {userName || "Participant"} {muted && "(Muted)"}
      </div>
    </div>
  );
};

export default function Room() {
  const params = useParams();
  const searchParams = useSearchParams();

  const roomId = params.roomId as string;
  const token = searchParams.get("token");
  const userName = token ? (decodeJwtPayload(token)?.fullName ?? "Participant") : null;

  const [peers, setPeers] = useState<PeerRef[]>([]);
  const [, setSocket] = useState<Socket | null>(null);
  const [stream, setStream] = useState<MediaStream | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [inputMsg, setInputMsg] = useState("");
  const [showChat, setShowChat] = useState(false);
  const [muted, setMuted] = useState(false);
  const [videoOff, setVideoOff] = useState(false);
  const [restartingMode, setRestartingMode] = useState<
    "audio" | "video" | null
  >(null);

  const socketRef = useRef<Socket | null>(null);
  // Handed out by the server when it admits us to the room. The access token in the URL only lives 1h, so a reconnect later in
  // the call proves who we are with this instead (see rejoin-tickets.js on the server). Kept in memory, never in the URL.
  const roomTicketRef = useRef<string | null>(null);
  const iceServersRef = useRef<RTCIceServer[]>(STUN_SERVERS);
  // Set once leave-room has been sent (hang-up button, pagehide or a server error), so the three paths never double-fire.
  const leftRoomRef = useRef(false);
  const userVideo = useRef<HTMLVideoElement>(null);
  const peersRef = useRef<PeerRef[]>([]);
  const streamRef = useRef<MediaStream | null>(null);

  const [error, setError] = useState<string | null>(null);

  // Audio activity tracking for reordering
  const [speakingActivity, setSpeakingActivity] = useState<Map<string, number>>(
    new Map(),
  );
  const speakingTimersRef = useRef<Map<string, NodeJS.Timeout>>(new Map());
  const audioContextsRef = useRef<
    Map<string, { context: AudioContext; analyser: AnalyserNode }>
  >(new Map());

  const restartMedia = useCallback(async (type: "audio" | "video") => {
    if (restartingMode || !streamRef.current) return;
    setRestartingMode(type);

    try {
      const oldTracks =
        type === "audio"
          ? streamRef.current.getAudioTracks()
          : streamRef.current.getVideoTracks();

      oldTracks.forEach((t) => t.stop());

      // Get new stream logic
      // Note: We request BOTH if possible to ensure we get a fresh coherent stream,
      // but typically we just need the specific track.
      // Requesting just one might be faster/simpler.
      const constraints = type === "audio" ? { audio: true } : { video: true };
      const newStream = await navigator.mediaDevices.getUserMedia(constraints);

      const newTrack =
        type === "audio"
          ? newStream.getAudioTracks()[0]
          : newStream.getVideoTracks()[0];

      // Replace in local stream
      const currentStream = streamRef.current;
      if (type === "audio") {
        const old = currentStream.getAudioTracks()[0];
        if (old) currentStream.removeTrack(old);
        currentStream.addTrack(newTrack);
      } else {
        const old = currentStream.getVideoTracks()[0];
        if (old) currentStream.removeTrack(old);
        currentStream.addTrack(newTrack);

        // Force local video element update if video changed
        if (userVideo.current) {
          userVideo.current.srcObject = currentStream;
          // Important: Trigger play again
          userVideo.current
            .play()
            .catch((e) => console.error("Error playing resized video", e));
        }
      }

      // Replace in all peer connections
      await Promise.all(
        peersRef.current.map(async (peerObj) => {
          if (peerObj.peer && !peerObj.peer.destroyed) {
            try {
              const oldTrack = oldTracks[0]; // The one we stopped
              // We need to pass the stream as the 3rd arg to replaceTrack in some versions of simple-peer/webrtc,
              // but simplest is replaceTrack(old, new, stream)
              await peerObj.peer.replaceTrack(
                oldTrack,
                newTrack,
                currentStream,
              );
            } catch (e) {
              console.error(
                `Error replacing ${type} track for peer ${peerObj.peerId}`,
                e,
              );
            }
          }
        }),
      );
    } catch (err) {
      console.error(`Failed to restart ${type}:`, err);
      // Only show fatal error if it's audio, video we might just let slide or show toast
      if (type === "audio") {
        setError("Microphone stopped working and could not be restarted.");
      }
    } finally {
      setRestartingMode(null);
    }
  }, [restartingMode]);

  /** Says when a participant cannot be reached, instead of leaving a black tile. */
  function watchConnection(peer: PeerInstance, peerId: string) {
    const setFailed = (failed: boolean) =>
      setPeers((prev) => prev.map((p) => (p.peerId === peerId ? { ...p, failed } : p)));
    // On a network that blocks everything the browser may never report a failure, so silence counts as one.
    const silence = setTimeout(() => setFailed(true), CONNECT_TIMEOUT_MS);
    peer.on("connect", () => {
      clearTimeout(silence);
      setFailed(false);
    });
    peer.on("error", (err) => {
      console.error("Peer connection error:", err);
      setFailed(true);
    });
    peer.on("close", () => clearTimeout(silence));
  }

  function createPeer(
    userToSignal: string,
    callerID: string,
    stream: MediaStream,
  ) {
    const peer = new SimplePeer({
      initiator: true,
      trickle: true,
      stream,
      config: {
        iceServers: iceServersRef.current,
      },
    });

    peer.on("signal", (signal) => {
      if ("candidate" in signal) {
        socketRef.current?.emit("ice-candidate", {
          candidate: signal,
          to: userToSignal,
        });
      } else {
        socketRef.current?.emit("offer", { offer: signal, to: userToSignal });
      }
    });

    watchConnection(peer, userToSignal);

    peer.on("stream", (remoteStream) => {
      setPeers((prev) =>
        prev.map((p) => {
          if (p.peerId === userToSignal) {
            return { ...p, stream: remoteStream };
          }
          return p;
        }),
      );
      // Update ref as well to keep in sync
      const peerObj = peersRef.current.find((p) => p.peerId === userToSignal);
      if (peerObj) peerObj.stream = remoteStream;
    });

    return peer;
  }

  function addPeer(
    incomingSignal: SignalData,
    callerID: string,
    stream: MediaStream,
  ) {
    const peer = new SimplePeer({
      initiator: false,
      trickle: true,
      stream,
      config: {
        iceServers: iceServersRef.current,
      },
    });

    peer.on("signal", (signal) => {
      if ("candidate" in signal) {
        socketRef.current?.emit("ice-candidate", {
          candidate: signal,
          to: callerID,
        });
      } else {
        socketRef.current?.emit("answer", { answer: signal, to: callerID });
      }
    });

    watchConnection(peer, callerID);

    peer.on("stream", (remoteStream) => {
      setPeers((prev) =>
        prev.map((p) => {
          if (p.peerId === callerID) {
            return { ...p, stream: remoteStream };
          }
          return p;
        }),
      );
      const peerObj = peersRef.current.find((p) => p.peerId === callerID);
      if (peerObj) peerObj.stream = remoteStream;
    });

    peer.signal(incomingSignal);

    return peer;
  }

  useEffect(() => {
    if (!token) {
      window.location.replace(NESTWORKS_EXIT_URL);
      return;
    }

    // Check for Secure Context
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      // Intentional: one-shot capability check on mount; the early return
      // stops the effect, so there is no cascading render.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setError(
        "Camera/Microphone access is blocked. This browser requires a secure connection (HTTPS) or localhost to access media devices. If you are on a local network (http://192.168...), you must configure your browser to treat this origin as secure.",
      );
      return;
    }

    // Initialize Socket
    const socketRx = io();

    socketRef.current = socketRx;
    socketRx.on("room-session", (ticket: string) => {
      roomTicketRef.current = ticket;
    });
    socketRx.on("ice-servers", (servers: RTCIceServer[]) => {
      iceServersRef.current = [...STUN_SERVERS, ...servers];
    });
    setSocket(socketRx);

    // A brief network drop (sleep/wake, WiFi blip) makes socket.io-client
    // auto-reconnect with a BRAND NEW socket id. The server already dropped
    // our old room membership when the old transport closed, and every
    // existing peer connection here was keyed to that old id -- without this,
    // we never re-emit join-room and the tab becomes a silent zombie that
    // looks connected but exchanges nothing until a manual refresh.
    //
    // This must hook the Socket's own "connect" event, not the Manager's
    // "reconnect" event -- verified live that "reconnect" fires BEFORE
    // socket.id is repopulated (same undefined-id race as the initial-join
    // fix below), while "connect" is exactly the event that fix already
    // depends on for a populated id. hasJoinedRoom no-ops this handler for
    // the very first connect, which the getUserMedia-gated flow below owns.
    let hasJoinedRoom = false;
    socketRx.on("connect", () => {
      if (!hasJoinedRoom) return;
      console.warn("Socket reconnected with a new id -- rejoining room");
      peersRef.current.forEach((p) => p.peer.destroy());
      peersRef.current = [];
      setPeers([]);
      socketRx.emit(
        "join-room",
        roomId,
        socketRx.id,
        token,
        roomTicketRef.current ?? undefined,
      );
    });

    // Get User Media
    navigator.mediaDevices
      .getUserMedia({ video: true, audio: true })
      .then((currentStream) => {
        setStream(currentStream);
        streamRef.current = currentStream;
        if (userVideo.current) {
          userVideo.current.srcObject = currentStream;
        }

        // socketRx.id is only assigned once the WS handshake completes; if
        // getUserMedia() resolves first (e.g. permission already granted),
        // emitting immediately sends join-room with userId=undefined.
        const emitJoinRoom = () => {
          hasJoinedRoom = true;
          socketRx.emit("join-room", roomId, socketRx.id, token);
        };
        if (socketRx.connected) {
          emitJoinRoom();
        } else {
          socketRx.once("connect", emitJoinRoom);
        }

        socketRx.on("error", (msg) => {
          // Best effort: if the server had already admitted this socket, its rejoin ticket should not outlive the page.
          if (!leftRoomRef.current && socketRx.connected) {
            leftRoomRef.current = true;
            socketRx.emit("leave-room");
          }
          alert(msg);
          window.location.assign(NESTWORKS_EXIT_URL);
        });

        socketRx.on(
          "user-connected",
          (userId: string, remoteUserName: string) => {
            // Check for duplicate
            if (peersRef.current.some((p) => p.peerId === userId)) return;

            const peer = createPeer(userId, socketRx.id!, currentStream);
            peersRef.current.push({
              peerId: userId,
              peer,
              userName: remoteUserName,
            });
            setPeers((prev) => {
              // Check in state as well just in case
              if (prev.some((p) => p.peerId === userId)) return prev;
              return [
                ...prev,
                { peerId: userId, peer, userName: remoteUserName },
              ];
            });
          },
        );

        socketRx.on("user-disconnected", (userId: string) => {
          const peerObj = peersRef.current.find((p) => p.peerId === userId);
          if (peerObj) peerObj.peer.destroy();
          const peers = peersRef.current.filter((p) => p.peerId !== userId);
          peersRef.current = peers;
          setPeers((prev) => prev.filter((p) => p.peerId !== userId));
        });

        socketRx.on(
          "offer",
          (payload: { offer: SignalData; from: string; userName?: string }) => {
            // Check for duplicate
            if (peersRef.current.some((p) => p.peerId === payload.from)) return;

            const peer = addPeer(payload.offer, payload.from, currentStream);
            const remoteName = payload.userName || "Participant";

            peersRef.current.push({
              peerId: payload.from,
              peer,
              userName: remoteName,
            });
            setPeers((prev) => {
              if (prev.some((p) => p.peerId === payload.from)) return prev;
              return [
                ...prev,
                { peerId: payload.from, peer, userName: remoteName },
              ];
            });
          },
        );

        socketRx.on(
          "answer",
          (payload: {
            answer: SignalData;
            from: string;
            userName?: string;
          }) => {
            const item = peersRef.current.find(
              (p) => p.peerId === payload.from,
            );
            if (item) {
              item.peer.signal(payload.answer);
              // Update userName if provided
              if (payload.userName && item.userName === "Participant") {
                item.userName = payload.userName;
                setPeers((prev) =>
                  prev.map((p) =>
                    p.peerId === payload.from
                      ? { ...p, userName: payload.userName || "Participant" }
                      : p,
                  ),
                );
              }
            }
          },
        );

        socketRx.on(
          "ice-candidate",
          (payload: { candidate: SignalData; from: string }) => {
            const item = peersRef.current.find(
              (p) => p.peerId === payload.from,
            );
            if (item) {
              item.peer.signal(payload.candidate);
            }
          },
        );

        socketRx.on("receive-message", (msg: Omit<Message, "time">) => {
          // This person's own clock: the server only knows its own (UTC), hours away from everybody in the call.
          setMessages((prev) => [...prev, { ...msg, time: new Date().toLocaleTimeString() }]);
        });

        // Listen for peer state changes (mute/video toggle from others)
        socketRx.on(
          "peer-state-changed",
          (data: { userId: string; muted: boolean; videoOff: boolean }) => {
            console.log("Peer state changed:", data);

            // Update peersRef
            const peerObj = peersRef.current.find(
              (p) => p.peerId === data.userId,
            );
            if (peerObj) {
              peerObj.muted = data.muted;
              peerObj.videoOff = data.videoOff;

              // Force re-render by updating state
              setPeers((prev) =>
                prev.map((p) =>
                  p.peerId === data.userId
                    ? { ...p, muted: data.muted, videoOff: data.videoOff }
                    : p,
                ),
              );
            }
          },
        );
      })
      .catch((err) => {
        console.error("Error accessing media devices:", err);
        setError(
          "Could not access camera/microphone. Please check permissions.",
        );
      });

    return () => {
      socketRx.disconnect();
      peersRef.current.forEach((p) => p.peer.destroy());
    };
  }, [roomId, token]);

  // Closing the tab / navigating away: tell the server so it revokes this call's rejoin ticket instead of leaving it to expire.
  // Best effort and fire-and-forget (no ack wait: the page is going away); the hang-up button sets the same flag first.
  useEffect(() => {
    const onPageHide = () => {
      const socketNow = socketRef.current;
      if (leftRoomRef.current || !socketNow?.connected) return;
      leftRoomRef.current = true;
      roomTicketRef.current = null;
      socketNow.emit("leave-room");
    };
    window.addEventListener("pagehide", onPageHide);
    return () => window.removeEventListener("pagehide", onPageHide);
  }, []);

  // Audio & Video Track Health Monitor & Auto-Restart
  useEffect(() => {
    if (!stream || restartingMode) return;

    const checkMediaHealth = () => {
      if (restartingMode) return;

      // 1. Check Audio -- track health (ended, or muted by the OS/device),
      // never volume. A participant being quiet is normal: the previous
      // amplitude-based "10s of silence" heuristic treated that as broken
      // audio, stopped and re-acquired the live track, and caused a real
      // audible gap for every quiet listener, repeating every ~10s.
      if (!muted && stream) {
        const audioTrack = stream.getAudioTracks()[0];
        if (audioTrack && (audioTrack.readyState === "ended" || audioTrack.muted)) {
          console.warn(
            "Audio track ended or muted unexpectedly. Restarting audio...",
            audioTrack.readyState,
            audioTrack.muted,
          );
          restartMedia("audio");
          return;
        }
      }

      // 2. Check Video
      if (!videoOff && stream) {
        const videoTrack = stream.getVideoTracks()[0];
        if (videoTrack) {
          // Check if track is unexpectedly ended or muted
          if (videoTrack.readyState === "ended" || videoTrack.muted) {
            console.warn(
              "Video track ended or muted unexpectedly. Restarting video...",
              videoTrack.readyState,
              videoTrack.muted,
            );
            restartMedia("video");
            return;
          }
        }
      }

      requestAnimationFrame(checkMediaHealth);
    };

    const animationId = requestAnimationFrame(checkMediaHealth);

    return () => {
      cancelAnimationFrame(animationId);
    };
  }, [stream, muted, videoOff, restartingMode, restartMedia]);

  // Audio activity monitoring for peers (speaker-based reordering)
  useEffect(() => {
    if (!peers || peers.length === 0) return;

    // Copy ref values so the cleanup acts on the same Maps it started with.
    const audioContexts = audioContextsRef.current;
    const speakingTimers = speakingTimersRef.current;

    peers.forEach((peerRef) => {
      if (!peerRef.stream || audioContextsRef.current.has(peerRef.peerId))
        return;

      try {
        const audioContext = new (
          window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext })
            .webkitAudioContext
        )();
        const analyser = audioContext.createAnalyser();
        const microphone = audioContext.createMediaStreamSource(peerRef.stream);
        microphone.connect(analyser);
        analyser.fftSize = 256;

        audioContextsRef.current.set(peerRef.peerId, {
          context: audioContext,
          analyser,
        });

        const bufferLength = analyser.frequencyBinCount;
        const dataArray = new Uint8Array(bufferLength);
        const SPEAKING_THRESHOLD = 30;
        const SPEAKING_DURATION_TO_REORDER = 3000; // 3 seconds

        const checkAudioLevel = () => {
          if (!audioContextsRef.current.has(peerRef.peerId)) return;

          analyser.getByteFrequencyData(dataArray);
          let sum = 0;
          for (let i = 0; i < bufferLength; i++) sum += dataArray[i];
          const average = sum / bufferLength;

          if (average > SPEAKING_THRESHOLD) {
            // User is speaking
            if (!speakingTimersRef.current.has(peerRef.peerId)) {
              const timer = setTimeout(() => {
                // After 3 seconds of speaking, update speaking activity
                setSpeakingActivity((prev) => {
                  const newMap = new Map(prev);
                  newMap.set(peerRef.peerId, Date.now());
                  return newMap;
                });
              }, SPEAKING_DURATION_TO_REORDER);
              speakingTimersRef.current.set(peerRef.peerId, timer);
            }
          } else {
            // User stopped speaking
            const timer = speakingTimersRef.current.get(peerRef.peerId);
            if (timer) {
              clearTimeout(timer);
              speakingTimersRef.current.delete(peerRef.peerId);
            }
          }

          requestAnimationFrame(checkAudioLevel);
        };

        checkAudioLevel();
      } catch (e) {
        console.error(`Failed to monitor audio for peer ${peerRef.peerId}`, e);
      }
    });

    return () => {
      // Cleanup audio contexts when peers change
      audioContexts.forEach(({ context }) => {
        if (context.state !== "closed") context.close();
      });
      speakingTimers.forEach((timer) => clearTimeout(timer));
      audioContexts.clear();
      speakingTimers.clear();
    };
  }, [peers]);

  const sendMessage = (e: React.FormEvent) => {
    e.preventDefault();
    if (!inputMsg) return;

    socketRef.current?.emit("send-message", roomId, inputMsg, userName);
    setMessages((prev) => [
      ...prev,
      {
        userName: "You",
        message: inputMsg,
        time: new Date().toLocaleTimeString(),
      },
    ]);
    setInputMsg("");
  };

  const toggleMute = () => {
    if (streamRef.current) {
      streamRef.current
        .getAudioTracks()
        .forEach((track) => (track.enabled = !track.enabled));
      const newMutedState = !muted;
      setMuted(newMutedState);

      // Emit state change to other peers
      if (socketRef.current) {
        socketRef.current.emit("peer-state-changed", {
          roomId,
          userId: socketRef.current.id,
          muted: newMutedState,
          videoOff,
        });
      }
    }
  };

  const toggleVideo = () => {
    if (streamRef.current) {
      streamRef.current
        .getVideoTracks()
        .forEach((track) => (track.enabled = !track.enabled));
      const newVideoOffState = !videoOff;
      setVideoOff(newVideoOffState);

      // Emit state change to other peers
      if (socketRef.current) {
        socketRef.current.emit("peer-state-changed", {
          roomId,
          userId: socketRef.current.id,
          muted,
          videoOff: newVideoOffState,
        });
      }
    }
  };

  // Hanging up returns to NestWorks itself (its /authorize sends a signed-in person to their own dashboard and anyone else
  // to the login), not to this service's landing page, which has nothing to do after a call.
  // Tells the server first so it revokes this call's rejoin ticket (it is a credential and must not outlive the call); waits for the
  // ack, but never longer than a moment, so a dead connection cannot trap the person in the room.
  const leaveRoom = () => {
    const destination = NESTWORKS_EXIT_URL;
    const socketNow = socketRef.current;
    roomTicketRef.current = null;
    if (!socketNow?.connected) {
      window.location.assign(destination);
      return;
    }
    leftRoomRef.current = true; // pagehide fires on the navigation below: it must not send a second leave-room
    let navigated = false;
    const go = () => {
      if (navigated) return;
      navigated = true;
      window.location.assign(destination);
    };
    socketNow.emit("leave-room", go);
    setTimeout(go, 800);
  };

  if (error) {
    return (
      <div className="flex items-center justify-center h-dvh bg-[#202124] text-white p-8 text-center">
        <div className="bg-red-900/50 p-8 rounded-2xl border border-red-500/50 max-w-2xl">
          <h1 className="text-2xl font-bold mb-4 text-red-400">
            Connection Error
          </h1>
          <p className="mb-6 text-lg">{error}</p>
          {typeof window !== "undefined" && window.location.protocol !== "https:" ? (
          <div className="bg-black/40 p-4 rounded text-left text-sm font-mono text-gray-300">
            <p className="mb-2 font-bold text-gray-400">
              To fix this in Opera/Chrome:
            </p>
            <ol className="list-decimal pl-5 space-y-2">
              <li>
                Go to{" "}
                <code>
                  chrome://flags/#unsafely-treat-insecure-origin-as-secure
                </code>{" "}
                (or opera://...)
              </li>
              <li>
                Enable the &quot;Insecure origins treated as secure&quot; flag.
              </li>
              <li>
                Add your IP address to the text box (e.g.,{" "}
                <code>http://192.168.1.5:3000</code>).
              </li>
              <li>Relaunch the browser.</li>
            </ol>
          </div>
          ) : (
            <p className="text-sm text-gray-300">
              Check that your camera and microphone are allowed for this site, then reload the page. If it keeps
              happening, go back to NestWorks and join again from your booking.
            </p>
          )}
          <button
            onClick={() => window.location.assign(NESTWORKS_EXIT_URL)}
            className="mt-8 px-6 py-3 bg-gray-700 hover:bg-gray-600 rounded-full transition-colors"
          >
            Back to NestWorks
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-dvh bg-[#202124] overflow-hidden text-white font-sans">
      <h1 className="sr-only">NestWorks video call</h1>
      {restartingMode && (
        <div className="absolute top-4 left-1/2 -translate-x-1/2 z-50 bg-yellow-500/90 text-black px-4 py-2 rounded-full font-bold shadow-lg flex items-center gap-2 animate-pulse">
          {restartingMode === "audio" ? (
            <MicOff size={18} />
          ) : (
            <VideoOff size={18} />
          )}
          <span>
            Restarting {restartingMode === "audio" ? "Audio" : "Video"}{" "}
            Service...
          </span>
        </div>
      )}
      {/* Main Content Area */}
      <div className="flex-1 flex flex-col p-4 min-h-0">
        {/* Video Grid Container */}
        <div className="relative flex-1 flex gap-4 min-h-0">
          {/* Main Grid - Other Participants */}
          <div className="flex-1 flex items-center justify-center min-h-0">
            {(() => {
              // Sort peers by speaking activity (most recent speakers first)
              const sortedPeers = [...peers].sort((a, b) => {
                const aActivity = speakingActivity.get(a.peerId) || 0;
                const bActivity = speakingActivity.get(b.peerId) || 0;
                return bActivity - aActivity;
              });

              // Split peers into grid (max 16) and overflow
              const gridPeers = sortedPeers.slice(0, 16);
              const overflowPeers = sortedPeers.slice(16);

              // Calculate grid layout based on participant count
              const getGridLayout = (count: number) => {
                if (count === 0) return { cols: 1, rows: 1 };
                if (count === 1) return { cols: 1, rows: 1 };
                if (count === 2) return { cols: 2, rows: 1 };
                if (count === 3) return { cols: 2, rows: 2 };
                if (count === 4) return { cols: 2, rows: 2 };
                if (count <= 6) return { cols: 3, rows: 2 };
                if (count <= 9) return { cols: 4, rows: 3 };
                return { cols: 4, rows: 4 };
              };

              const layout = getGridLayout(gridPeers.length);

              return (
                <>
                  {gridPeers.length === 0 ? (
                    <div className="text-center text-gray-400">
                      <Users size={64} className="mx-auto mb-4 opacity-30" />
                      <p className="text-xl">Waiting for others to join...</p>
                    </div>
                  ) : (
                    <div
                      className="w-full h-full grid gap-3 overflow-hidden"
                      style={{
                        gridTemplateColumns: `repeat(${layout.cols}, 1fr)`,
                        gridTemplateRows: `repeat(${layout.rows}, 1fr)`,
                      }}
                    >
                      {gridPeers.map((peerRef, index) => {
                        const needsCenter =
                          gridPeers.length === 3 && index === 2;
                        return (
                          <div
                            key={peerRef.peerId}
                            className={`overflow-hidden ${needsCenter ? "col-span-2" : ""}`}
                            style={
                              needsCenter
                                ? {
                                    gridColumn: "1 / -1",
                                    justifySelf: "center",
                                    width: `${100 / layout.cols}%`,
                                  }
                                : {}
                            }
                          >
                            <Video
                              stream={peerRef.stream}
                              userName={peerRef.userName}
                              muted={peerRef.muted}
                              videoOff={peerRef.videoOff}
                              failed={peerRef.failed}
                            />
                          </div>
                        );
                      })}
                    </div>
                  )}
                  {/* Store overflow for use in sidebar */}
                  <div
                    style={{ display: "none" }}
                    data-overflow={JSON.stringify(overflowPeers)}
                  />
                </>
              );
            })()}
          </div>

          {/* Right Sidebar - User Camera + Overflow */}
          {/* A 256px side column on a computer. On a phone it was most of the screen (the other person was left with
              ~106px, a thin strip): there your own camera is a small floating window over the call instead. */}
          <div className="w-64 flex flex-col gap-3 max-md:absolute max-md:top-2 max-md:right-2 max-md:z-10 max-md:w-28">
            {/* User's Own Camera - Fixed Position */}
            <div className="relative bg-black rounded-xl overflow-hidden shadow-lg border-2 border-blue-500/50 aspect-video">
              <video
                muted
                ref={userVideo}
                autoPlay
                playsInline
                className={`w-full h-full object-cover ${videoOff ? "hidden" : ""}`}
              />
              {videoOff && (
                <div className="absolute inset-0 flex items-center justify-center bg-[#3c4043] text-3xl font-bold">
                  {userName?.charAt(0).toUpperCase()}
                </div>
              )}
              <div className="absolute bottom-2 left-2 bg-black/70 px-2 py-1 rounded-full text-white text-xs font-medium backdrop-blur-md">
                You {muted && "(Muted)"}
              </div>
              {/* Speaking indicator */}
              <div className="absolute top-2 right-2 w-2 h-2 bg-green-500 rounded-full animate-pulse"></div>
            </div>

            {/* Overflow Participants List */}
            {(() => {
              const sortedPeers = [...peers].sort((a, b) => {
                const aActivity = speakingActivity.get(a.peerId) || 0;
                const bActivity = speakingActivity.get(b.peerId) || 0;
                return bActivity - aActivity;
              });
              const overflowPeers = sortedPeers.slice(16);

              return overflowPeers.length > 0 ? (
                <div className="flex-1 overflow-y-auto space-y-2 pr-1">
                  <p className="text-xs text-gray-400 font-medium mb-2">
                    More Participants ({overflowPeers.length})
                  </p>
                  {overflowPeers.map((peerRef) => (
                    <div key={peerRef.peerId} className="relative aspect-video">
                      <Video
                        stream={peerRef.stream}
                        userName={peerRef.userName}
                        muted={peerRef.muted}
                        videoOff={peerRef.videoOff}
                        failed={peerRef.failed}
                      />
                    </div>
                  ))}
                </div>
              ) : null;
            })()}
          </div>
        </div>

        {/* Controls Bar */}
        <div className="h-20 mt-4 flex items-center justify-center gap-4">
          <button
            onClick={toggleMute}
            aria-label={muted ? "Unmute microphone" : "Mute microphone"}
            className={`p-4 rounded-full ${muted ? "bg-red-600 text-white" : "bg-[#3c4043] text-gray-200"} hover:opacity-80 transition-all`}
          >
            {muted ? <MicOff size={24} /> : <Mic size={24} />}
          </button>
          <button
            onClick={toggleVideo}
            aria-label={videoOff ? "Turn camera on" : "Turn camera off"}
            className={`p-4 rounded-full ${videoOff ? "bg-red-600 text-white" : "bg-[#3c4043] text-gray-200"} hover:opacity-80 transition-all`}
          >
            {videoOff ? <VideoOff size={24} /> : <VideoIcon size={24} />}
          </button>
          <button
            onClick={leaveRoom}
            aria-label="Leave call"
            className="p-4 rounded-full bg-red-600 text-white hover:bg-red-700 transition-all px-8 flex items-center gap-2"
          >
            <PhoneOff size={24} />
          </button>
          <button
            onClick={() => setShowChat(!showChat)}
            aria-label={showChat ? "Close in-call chat" : "Open in-call chat"}
            className={`p-4 rounded-full ${showChat ? "bg-blue-600 text-white" : "bg-[#3c4043] text-gray-200"} hover:opacity-80 transition-all`}
          >
            <MessageSquare size={24} />
          </button>
        </div>
      </div>

      {/* Chat Sidebar */}
      {showChat && (
        // Full screen on a phone (a 320px side panel left the call ~40px); a side panel from md up.
        <div className="fixed inset-0 z-40 w-full bg-[#202124] flex flex-col md:static md:inset-auto md:z-auto md:w-80 md:border-l md:border-[#3c4043] md:shadow-2xl animate-in slide-in-from-right duration-300">
          <div className="p-4 border-b border-[#3c4043] flex items-center justify-between">
            <h2 className="font-medium text-lg">In-call messages</h2>
            <button
              onClick={() => setShowChat(false)}
              aria-label="Close chat"
              className="text-gray-400 hover:text-white p-3 -m-3 text-xl leading-none"
            >
              ×
            </button>
          </div>

          <div className="flex-1 overflow-y-auto p-4 space-y-4">
            {messages.map((msg, i) => (
              <div
                key={i}
                className={`flex flex-col ${msg.userName === "You" ? "items-end" : "items-start"}`}
              >
                <div className="text-xs text-gray-400 mb-1 flex items-center gap-2">
                  <span className="font-bold text-gray-300">
                    {msg.userName}
                  </span>
                  <span>{msg.time}</span>
                </div>
                <div
                  className={`px-4 py-2 rounded-2xl max-w-[85%] ${msg.userName === "You" ? "bg-blue-600 text-white rounded-tr-sm" : "bg-[#3c4043] text-gray-200 rounded-tl-sm"}`}
                >
                  {msg.message}
                </div>
              </div>
            ))}
          </div>

          <div className="p-4 border-t border-[#3c4043]">
            <form onSubmit={sendMessage} className="relative">
              <input
                type="text"
                value={inputMsg}
                onChange={(e) => setInputMsg(e.target.value)}
                placeholder="Send a message..."
                className="w-full bg-[#303339] text-white rounded-full pl-5 pr-12 py-3 focus:outline-none focus:ring-1 focus:ring-blue-500 placeholder-gray-500"
              />
              <button
                type="submit"
                disabled={!inputMsg}
                className="absolute right-2 top-1/2 -translate-y-1/2 p-2 bg-transparent text-blue-400 hover:text-blue-300 disabled:opacity-50 transition-colors"
              >
                <Send size={20} />
              </button>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
