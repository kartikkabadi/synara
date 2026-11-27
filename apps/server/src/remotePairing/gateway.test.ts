// FILE: gateway.test.ts
// Purpose: Covers the host pairing socket's status derivation from the invite
//          and the specific device trust record.
// Layer: Remote pairing tests

import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";

import { EnvironmentId, type RemotePairingStatus, type RemoteTrustScope } from "@synara/contracts";
import { Effect } from "effect";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { describe, expect, it } from "vitest";

import { acceptRemotePairing, REMOTE_PAIRING_PROOF_TYPE } from "./gateway.ts";

const INVITE_ID = "00000000-0000-4000-8000-000000000010";
const scope: RemoteTrustScope = {
  environmentId: EnvironmentId.makeUnsafe("env_1"),
  rootFingerprint: "a".repeat(64),
  accountAuthority: "https://accounts.example.com",
  userId: "user_1",
  organizationId: "org_1",
};

type SentFrame = { type?: string; state?: string; nonce?: string };

function makeSocket() {
  const socket = Object.assign(new EventEmitter(), {
    send: (raw: string) => {
      socket.sent.push(JSON.parse(raw) as SentFrame);
    },
    close: () => {},
    terminate: () => {},
    sent: [] as SentFrame[],
  });
  return socket;
}

async function waitForStatus(socket: ReturnType<typeof makeSocket>, count: number) {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    const statuses = socket.sent.filter((frame) => frame.type === "pairing_status");
    if (statuses.length >= count) return statuses[count - 1]!;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("pairing_status was not sent");
}

async function runPairing(trust: {
  readonly authorized: boolean;
  readonly allowsConnections: boolean;
  readonly revokeAfterFirstStatus?: boolean;
}) {
  const { publicKey, privateKey } = await generateKeyPair("ES256", { extractable: true });
  const publicJwk = await exportJWK(publicKey);
  const devicePublicKey = publicJwk as NonNullable<
    RemotePairingStatus["pendingDevice"]
  >["publicKey"];
  let approved = false;
  let pendingDevice: RemotePairingStatus["pendingDevice"] = null;
  const invitation = (): RemotePairingStatus => ({
    inviteId: INVITE_ID,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    pendingDevice,
    approved,
    revoked: false,
  });
  const pairing = {
    verifyInvitation: () => Effect.succeed(invitation()),
    requestApproval: (_scope: RemoteTrustScope, _id: string, device: { deviceJkt: string }) =>
      Effect.sync(() => {
        pendingDevice = {
          deviceJkt: device.deviceJkt,
          publicKey: devicePublicKey,
          label: "Laptop",
        };
        return true;
      }),
    list: () => Effect.succeed([invitation()]),
    create: () => Effect.die("not used"),
    approve: () => Effect.succeed(true),
    enroll: () => Effect.succeed(true),
  };
  const trustRepository = {
    authorize: () =>
      Effect.succeed(
        trust.authorized
          ? {
              deviceJkt: "device",
              publicKey: devicePublicKey,
              label: "Laptop",
              generation: 1,
              approvedAt: new Date().toISOString(),
              revokedAt: null,
            }
          : undefined,
      ),
    allowsConnections: () => Effect.succeed(trust.allowsConnections),
  };
  const socket = makeSocket();
  acceptRemotePairing(socket as never, scope, pairing as never, trustRepository as never);

  socket.emit(
    "message",
    Buffer.from(
      JSON.stringify({
        v: 2,
        type: "pairing_begin",
        inviteId: INVITE_ID,
        secret: "s".repeat(43),
        publicKey: publicJwk,
        label: "Laptop",
      }),
    ),
    false,
  );
  const challengeDeadline = Date.now() + 2_000;
  while (!socket.sent.some((frame) => frame.type === "pairing_challenge")) {
    if (Date.now() > challengeDeadline) throw new Error("challenge was not sent");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const nonce = socket.sent.find((frame) => frame.type === "pairing_challenge")!.nonce!;
  const proof = await new SignJWT({ nonce, inviteId: INVITE_ID })
    .setProtectedHeader({ alg: "ES256", typ: REMOTE_PAIRING_PROOF_TYPE })
    .setIssuer("synara-device")
    .setSubject(scope.userId)
    .setAudience(`synara-host:${scope.environmentId}`)
    .setIssuedAt()
    .setExpirationTime("60s")
    .setJti(randomUUID())
    .sign(privateKey);

  socket.emit(
    "message",
    Buffer.from(JSON.stringify({ v: 2, type: "pairing_proof", proof })),
    false,
  );
  const pending = await waitForStatus(socket, 1);
  expect(pending.state).toBe("pending");

  approved = true;
  socket.emit("message", Buffer.from(JSON.stringify({ v: 2, type: "pairing_status" })), false);
  const firstApproved = await waitForStatus(socket, 2);

  if (trust.revokeAfterFirstStatus) {
    // The invitation stays approved; only the device trust record is revoked.
    trustRepository.authorize = () => Effect.succeed(undefined);
    socket.emit("message", Buffer.from(JSON.stringify({ v: 2, type: "pairing_status" })), false);
    const revoked = await waitForStatus(socket, 3);
    return { firstApproved, revoked };
  }
  return { firstApproved };
}

describe("remote pairing gateway status", () => {
  it("reports a revoked trust record instead of pending after an approval", async () => {
    const { firstApproved, revoked } = await runPairing({
      authorized: true,
      allowsConnections: true,
      revokeAfterFirstStatus: true,
    });

    expect(firstApproved.state).toBe("approved");
    expect(revoked?.state).toBe("revoked");
  });

  it("reports connections disabled separately from revoked trust", async () => {
    const { firstApproved } = await runPairing({
      authorized: false,
      allowsConnections: false,
    });

    expect(firstApproved.state).toBe("disabled");
  });
});
