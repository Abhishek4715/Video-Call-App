import { useRef, useState } from "react";
import { socket } from "../socket";

export type RemoteParticipant = {
  id: string;
  name: string;
  stream: MediaStream;
  micOn: boolean;
  cameraOn: boolean;
  screenSharing: boolean;
  connectionStatus: "connecting" | "connected";
};

type RoomParticipant = {
  id: string;
  name: string;
  micOn: boolean;
  cameraOn: boolean;
  screenSharing: boolean;
};

function getIceServers(): RTCIceServer[] {
  const configuredTurnUrls = import.meta.env.VITE_TURN_URLS;
  const turnUrls = (typeof configuredTurnUrls === "string"
    ? configuredTurnUrls.split(",")
    : []
  )
    .map((url: string) => url.trim())
    .filter(Boolean);

  const iceServers: RTCIceServer[] = [
    { urls: "stun:stun.l.google.com:19302" },
  ];

  if (!turnUrls?.length) return iceServers;

  const configuredUsername = import.meta.env.VITE_TURN_USERNAME;
  const configuredCredential = import.meta.env.VITE_TURN_CREDENTIAL;
  const username =
    typeof configuredUsername === "string" ? configuredUsername.trim() : "";
  const credential =
    typeof configuredCredential === "string" ? configuredCredential : "";

  if (!username || !credential) {
    throw new Error(
      "TURN is configured without credentials. Set VITE_TURN_USERNAME and VITE_TURN_CREDENTIAL."
    );
  }

  iceServers.push({
    urls: turnUrls,
    username,
    credential,
  });

  return iceServers;
}

export function useWebRTC() {
  const [localStream, setLocalStream] = useState<MediaStream | null>(null);
  const [remoteStreams, setRemoteStreams] = useState<RemoteParticipant[]>([]);
  const [connected, setConnected] = useState(false);
  const [error, setError] = useState("");

  const localRef = useRef<MediaStream | null>(null);
  const cameraStreamRef = useRef<MediaStream | null>(null);
  const screenTrackRef = useRef<MediaStreamTrack | null>(null);
  const peersRef = useRef<Map<string, RTCPeerConnection>>(new Map());
  const candidatesRef = useRef<Map<string, RTCIceCandidateInit[]>>(new Map());
  const participantNamesRef = useRef<Map<string, string>>(new Map());
  const cameraFacingModeRef = useRef<"user" | "environment">("user");
  const isSwitchingCameraRef = useRef(false);
  const isStartingScreenShareRef = useRef(false);
  const iceServersRef = useRef<RTCIceServer[]>([
    { urls: "stun:stun.l.google.com:19302" },
  ]);
  const roomRef = useRef("");
  const connectHandlerRef = useRef<(() => void) | null>(null);
  const [inRoom, setInRoom] = useState(false);
  const [isScreenSharing, setIsScreenSharing] = useState(false);
  const participantScreenShareRef = useRef<Map<string, boolean>>(new Map());

  function updateRemoteStream(id: string, stream: MediaStream) {
    setRemoteStreams((previous) => {
      const existing = previous.find((user) => user.id === id);

      if (existing) {
        return previous.map((user) =>
          user.id === id ? { ...user, stream } : user
        );
      }

      return [
        ...previous,
        {
          id,
          name: participantNamesRef.current.get(id) ?? "Guest",
          stream,
          micOn: true,
          cameraOn: true,
          screenSharing: participantScreenShareRef.current.get(id) ?? false,
          connectionStatus: "connecting",
        },
      ];
    });
  }

  function removePeer(id: string) {
    const peer = peersRef.current.get(id);

    if (peer) {
      peer.close();
      peersRef.current.delete(id);
    }

    candidatesRef.current.delete(id);

    setRemoteStreams((previous) =>
      previous.filter((user) => user.id !== id)
    );

    setConnected(
      [...peersRef.current.values()].some(
        (connection) => connection.connectionState === "connected"
      )
    );
  }

  function createPeer(id: string) {
    const existingPeer = peersRef.current.get(id);
    if (existingPeer) return existingPeer;

    const peer = new RTCPeerConnection({
      iceServers: iceServersRef.current,
    });

    peersRef.current.set(id, peer);

    localRef.current?.getTracks().forEach((track) => {
      peer.addTrack(track, localRef.current!);
    });

    peer.ontrack = (event) => {
      const stream = event.streams[0];

      if (stream) {
        updateRemoteStream(id, stream);
      }
    };

    peer.onicecandidate = (event) => {
      if (event.candidate) {
        socket.emit("ice-candidate", {
          to: id,
          candidate: event.candidate,
        });
      }
    };

    peer.onconnectionstatechange = () => {
      const isConnected = [...peersRef.current.values()].some(
        (connection) => connection.connectionState === "connected"
      );

      setConnected(isConnected);

      if (peer.connectionState === "failed") {
        removePeer(id);
      }

      if (peer.connectionState === "closed") {
        removePeer(id);
      }
    };

    return peer;
  }

  async function addPendingCandidates(id: string, peer: RTCPeerConnection) {
    const candidates = candidatesRef.current.get(id) ?? [];

    for (const candidate of candidates) {
      try {
        await peer.addIceCandidate(candidate);
      } catch (err) {
        console.error("ICE candidate error:", err);
      }
    }

    candidatesRef.current.delete(id);
  }

  async function makeOffer(id: string) {
    try {
      const peer = createPeer(id);
      const offer = await peer.createOffer();

      await peer.setLocalDescription(offer);

      socket.emit("offer", {
        to: id,
        offer,
      });
    } catch (err) {
      console.error("Offer error:", err);
      setError("Could not start a connection with a participant.");
    }
  }

  async function handleOffer({
    from,
    offer,
  }: {
    from: string;
    offer: RTCSessionDescriptionInit;
  }) {
    try {
      const peer = createPeer(from);

      await peer.setRemoteDescription(offer);
      await addPendingCandidates(from, peer);

      const answer = await peer.createAnswer();
      await peer.setLocalDescription(answer);

      socket.emit("answer", {
        to: from,
        answer,
      });
    } catch (err) {
      console.error("Offer handling error:", err);
    }
  }

  async function handleAnswer({
    from,
    answer,
  }: {
    from: string;
    answer: RTCSessionDescriptionInit;
  }) {
    try {
      const peer = peersRef.current.get(from);
      if (!peer) return;

      await peer.setRemoteDescription(answer);
      await addPendingCandidates(from, peer);
    } catch (err) {
      console.error("Answer handling error:", err);
    }
  }

  async function handleCandidate({
    from,
    candidate,
  }: {
    from: string;
    candidate: RTCIceCandidateInit;
  }) {
    const peer = peersRef.current.get(from);

    if (peer?.remoteDescription) {
      try {
        await peer.addIceCandidate(candidate);
      } catch (err) {
        console.error("ICE candidate error:", err);
      }
    } else {
      const pending = candidatesRef.current.get(from) ?? [];
      pending.push(candidate);
      candidatesRef.current.set(from, pending);
    }
  }

  function handleRoomUsers(users: RoomParticipant[]) {
    setInRoom(true);
    users.forEach(({ id, name, screenSharing }) => {
      participantNamesRef.current.set(id, name);
      participantScreenShareRef.current.set(id, screenSharing);
    });
  }

  function handleUserJoined(participant: RoomParticipant) {
    participantNamesRef.current.set(participant.id, participant.name);
    participantScreenShareRef.current.set(
      participant.id,
      participant.screenSharing
    );
    makeOffer(participant.id);
  }

  function handleParticipantUpdate({
    id,
    screenSharing,
  }: {
    id: string;
    screenSharing: boolean;
  }) {
    participantScreenShareRef.current.set(id, screenSharing);
    setRemoteStreams((previous) =>
      previous.map((participant) =>
        participant.id === id ? { ...participant, screenSharing } : participant
      )
    );
  }

  function handleUserLeft(id: string) {
    removePeer(id);
    participantNamesRef.current.delete(id);
    participantScreenShareRef.current.delete(id);
  }

  function handleRoomFull() {
    setError("This room is full.");
    leaveCall();
  }

  function handleRoomError(message: string) {
    setError(message);
    leaveCall();
  }

  function handleSocketDisconnect() {
    setConnected(false);

    peersRef.current.forEach((peer) => peer.close());
    peersRef.current.clear();

    candidatesRef.current.clear();
    setRemoteStreams([]);
  }

  function handleSocketConnectError(err: Error) {
    console.error("Could not connect to the signaling server:", err);
    setError(
      "Could not reach the call server. Check your internet connection and try again."
    );
  }

  async function startCall(
    roomId: string,
    name: string,
    createRoom = false
  ) {
    try {
      iceServersRef.current = getIceServers();
    } catch (err) {
      const message =
        err instanceof Error ? err.message : "Invalid TURN configuration.";
      setError(message);
      return false;
    }

    try {
      setError("");
      roomRef.current = roomId;

      if (
        !window.isSecureContext ||
        typeof navigator.mediaDevices?.getUserMedia !== "function"
      ) {
        setError(
          "Camera and microphone access requires a secure HTTPS connection. Open this call using its HTTPS address."
        );
        return false;
      }

      const stream = await navigator.mediaDevices.getUserMedia({
        video: true,
        audio: true,
      });

      cameraStreamRef.current = stream;
      const initialFacingMode = stream.getVideoTracks()[0]?.getSettings()
        .facingMode;
      if (initialFacingMode === "environment" || initialFacingMode === "user") {
        cameraFacingModeRef.current = initialFacingMode;
      }

      socket.on("disconnect", handleSocketDisconnect);
      socket.on("connect_error", handleSocketConnectError);
      localRef.current = stream;
      setLocalStream(stream);

      socket.on("room-users", handleRoomUsers);
      socket.on("user-joined", handleUserJoined);
      socket.on("user-left", handleUserLeft);
      socket.on("participant-update", handleParticipantUpdate);
      socket.on("offer", handleOffer);
      socket.on("answer", handleAnswer);
      socket.on("ice-candidate", handleCandidate);
      socket.on("room-full", handleRoomFull);
      socket.on("room-error", handleRoomError);

      const joinRoom = () => {
        socket.emit("join-room", {
          roomId,
          name: name.trim(),
          createRoom,
        });
      };

      connectHandlerRef.current = joinRoom;

      socket.on("connect", joinRoom);

      if (socket.connected) {
        joinRoom();
      } else {
        socket.connect();
      }

      return true;
    } catch (err) {
      console.error("Could not start call:", err);
      const errorName = err instanceof DOMException ? err.name : "";
      if (errorName === "NotAllowedError" || errorName === "SecurityError") {
        setError(
          "Camera or microphone access was denied. Allow access in your browser settings and reload the call."
        );
      } else if (errorName === "NotFoundError") {
        setError("No camera or microphone was found on this device.");
      } else if (errorName === "NotReadableError") {
        setError(
          "The camera or microphone is already in use by another app."
        );
      } else {
        setError("Could not access the camera or microphone.");
      }
      leaveCall();
      return false;
    }
  }

  function toggleCamera(enabled: boolean) {
    cameraStreamRef.current?.getVideoTracks().forEach((track) => {
      track.enabled = enabled;
    });
  }

  async function switchCamera() {
    const currentStream = cameraStreamRef.current;
    if (!currentStream || isSwitchingCameraRef.current) return;

    isSwitchingCameraRef.current = true;
    setError("");

    const nextFacingMode =
      cameraFacingModeRef.current === "user" ? "environment" : "user";
    let replacementStream: MediaStream | null = null;

    try {
      replacementStream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { exact: nextFacingMode } },
        audio: false,
      });

      const replacementTrack = replacementStream.getVideoTracks()[0];
      if (!replacementTrack) {
        throw new Error("No video track was returned for the requested camera.");
      }

      const currentVideoTrack = currentStream.getVideoTracks()[0];
      if (currentVideoTrack) {
        replacementTrack.enabled = currentVideoTrack.enabled;
      }

      const videoSenders = [...peersRef.current.values()]
        .flatMap((peer) => peer.getSenders())
        .filter((sender) => sender.track?.kind === "video");

      await Promise.all(
        videoSenders.map((sender) => sender.replaceTrack(replacementTrack))
      );

      const updatedStream = new MediaStream([
        ...currentStream.getAudioTracks(),
        replacementTrack,
      ]);

      currentVideoTrack?.stop();
      replacementStream = null;
      cameraFacingModeRef.current = nextFacingMode;
      cameraStreamRef.current = updatedStream;
      if (!screenTrackRef.current) {
        localRef.current = updatedStream;
        setLocalStream(updatedStream);
      }
    } catch (err) {
      replacementStream?.getTracks().forEach((track) => track.stop());
      console.error("Could not switch camera:", err);
      setError("Could not switch camera. Check camera permissions and try again.");
    } finally {
      isSwitchingCameraRef.current = false;
    }
  }

  async function startScreenShare() {
    if (screenTrackRef.current || isStartingScreenShareRef.current) return;
    if (!cameraStreamRef.current) return;

    if (typeof navigator.mediaDevices.getDisplayMedia !== "function") {
      setError("Screen sharing is not supported by this browser.");
      return;
    }

    isStartingScreenShareRef.current = true;
    let displayStream: MediaStream | null = null;

    try {
      displayStream = await navigator.mediaDevices.getDisplayMedia({
        video: true,
        audio: false,
      });

      const screenTrack = displayStream.getVideoTracks()[0];
      if (!screenTrack) {
        throw new Error("Screen capture did not provide a video track.");
      }

      const videoSenders = [...peersRef.current.values()]
        .flatMap((peer) => peer.getSenders())
        .filter((sender) => sender.track?.kind === "video");

      try {
        await Promise.all(
          videoSenders.map((sender) => sender.replaceTrack(screenTrack))
        );
      } catch (err) {
        const cameraTrack =
          cameraStreamRef.current.getVideoTracks()[0] ?? null;
        await Promise.all(
          videoSenders.map((sender) => sender.replaceTrack(cameraTrack))
        );
        throw err;
      }

      screenTrack.onended = () => {
        void stopScreenShare();
      };
      screenTrackRef.current = screenTrack;
      const activeStream = new MediaStream([
        ...cameraStreamRef.current.getAudioTracks(),
        screenTrack,
      ]);
      localRef.current = activeStream;
      setLocalStream(activeStream);
      setIsScreenSharing(true);
      socket.emit("participant-update", { screenSharing: true });
      displayStream = null;
    } catch (err) {
      displayStream?.getTracks().forEach((track) => track.stop());
      console.error("Could not start screen sharing:", err);
      setError(
        "Could not start screen sharing. Check browser permissions and try again."
      );
    } finally {
      isStartingScreenShareRef.current = false;
    }
  }

  async function stopScreenShare() {
    const screenTrack = screenTrackRef.current;
    const cameraStream = cameraStreamRef.current;
    if (!screenTrack || !cameraStream) return;

    screenTrack.onended = null;
    const cameraTrack = cameraStream.getVideoTracks()[0] ?? null;
    const videoSenders = [...peersRef.current.values()]
      .flatMap((peer) => peer.getSenders())
      .filter((sender) => sender.track?.kind === "video");

    try {
      await Promise.all(
        videoSenders.map((sender) => sender.replaceTrack(cameraTrack))
      );
    } catch (err) {
      console.error("Could not restore the camera after screen sharing:", err);
      setError("Could not restore the camera after screen sharing.");
    }

    screenTrackRef.current = null;
    localRef.current = cameraStream;
    setLocalStream(cameraStream);
    setIsScreenSharing(false);
    socket.emit("participant-update", { screenSharing: false });

    if (screenTrack.readyState !== "ended") {
      screenTrack.stop();
    }
  }

  function toggleMic(enabled: boolean) {
    localRef.current?.getAudioTracks().forEach((track) => {
      track.enabled = enabled;
    });
  }

  function leaveCall() {
    if (connectHandlerRef.current) {
      socket.off("connect", connectHandlerRef.current);
      connectHandlerRef.current = null;
    }

    socket.off("disconnect", handleSocketDisconnect);
    socket.off("connect_error", handleSocketConnectError);

    socket.off("room-users", handleRoomUsers);
    socket.off("user-joined", handleUserJoined);
    socket.off("user-left", handleUserLeft);
    socket.off("participant-update", handleParticipantUpdate);
    socket.off("offer", handleOffer);
    socket.off("answer", handleAnswer);
    socket.off("ice-candidate", handleCandidate);
    socket.off("room-full", handleRoomFull);
    socket.off("room-error", handleRoomError);

    peersRef.current.forEach((peer) => peer.close());
    peersRef.current.clear();
    candidatesRef.current.clear();
    participantNamesRef.current.clear();
    participantScreenShareRef.current.clear();

    if (screenTrackRef.current) {
      screenTrackRef.current.onended = null;
      screenTrackRef.current.stop();
    }
    screenTrackRef.current = null;
    isStartingScreenShareRef.current = false;
    localRef.current?.getTracks().forEach((track) => track.stop());
    cameraStreamRef.current?.getTracks().forEach((track) => track.stop());
    localRef.current = null;
    cameraStreamRef.current = null;
    cameraFacingModeRef.current = "user";
    isSwitchingCameraRef.current = false;

    setLocalStream(null);
    setRemoteStreams([]);
    setConnected(false);
    setInRoom(false);
    setIsScreenSharing(false);

    roomRef.current = "";
    socket.disconnect();
  }

  return {
    localStream,
    remoteStreams,
    connected,
    inRoom,
    error,
    startCall,
    switchCamera,
    startScreenShare,
    stopScreenShare,
    isScreenSharing,
    toggleCamera,
    toggleMic,
    leaveCall,
  };
}
