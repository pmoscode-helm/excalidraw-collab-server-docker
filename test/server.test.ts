import assert from "node:assert/strict";
import {afterEach, beforeEach, describe, it, mock} from "node:test";
import logger from "../src/logger";
import {startTestServer, type TestClient, type TestServer} from "./helpers";

logger.silent = true;

const ROOM = "room-1";

const sorted = (ids: string[]) => [...ids].sort();
const idsOf = (...clients: TestClient[]) => sorted(clients.map((client) => client.id));

describe("collaboration server", () => {
    let server: TestServer;

    beforeEach(async () => {
        server = await startTestServer();
    });

    afterEach(async () => {
        mock.restoreAll();
        await server.stop();
    });

    describe("connection", () => {
        it("sends init-room to a new client", async () => {
            const client = await server.connectRaw();

            assert.deepEqual(await client.next("init-room"), []);
        });
    });

    describe("join-room", () => {
        it("tells the first client that it is alone", async () => {
            const alice = await server.connect();

            alice.emit("join-room", ROOM);

            await alice.next("first-in-room");
            assert.deepEqual(await alice.next("room-user-change"), [[alice.id]]);
        });

        it("announces the second client to the room", async () => {
            const [alice] = await server.connectToRoom(ROOM, 1);
            const bob = await server.connect();

            bob.emit("join-room", ROOM);

            assert.deepEqual(await alice.next("new-user"), [bob.id]);
            for (const client of [alice, bob]) {
                const [users] = await client.next("room-user-change");
                assert.deepEqual(sorted(users), idsOf(alice, bob));
            }
            await bob.sync();
            assert.deepEqual(bob.unconsumed(), []);
        });

        it("does not notify other rooms", async () => {
            const [outsider] = await server.connectToRoom("room-2", 1);

            await server.connectToRoom(ROOM, 2);

            await outsider.sync();
            assert.deepEqual(outsider.unconsumed(), []);
        });
    });

    for (const event of ["server-broadcast", "server-volatile-broadcast"]) {
        describe(event, () => {
            it("reaches only the other clients of the room", async () => {
                const [alice, bob, carol] = await server.connectToRoom(ROOM, 3);
                const [outsider] = await server.connectToRoom("room-2", 1);
                const data = new Uint8Array([1, 2, 3, 255]);
                const iv = new Uint8Array([9, 8, 7]);

                alice.emit(event, ROOM, data.buffer, iv);

                for (const client of [bob, carol]) {
                    const [receivedData, receivedIv] = await client.next("client-broadcast");
                    assert.deepEqual(new Uint8Array(receivedData), data);
                    assert.deepEqual(new Uint8Array(receivedIv), iv);
                }
                for (const client of [alice, outsider]) {
                    await client.sync();
                    assert.deepEqual(client.unconsumed(), []);
                }
            });
        });
    }

    describe("user-follow", () => {
        const follow = (follower: TestClient, target: TestClient, action: "FOLLOW" | "UNFOLLOW") =>
            follower.emit("user-follow", {
                userToFollow: {socketId: target.id, username: "target"},
                action,
            });

        it("sends the current followers to the followed user", async () => {
            const target = await server.connect();
            const alice = await server.connect();
            const bob = await server.connect();

            follow(alice, target, "FOLLOW");
            assert.deepEqual(await target.next("user-follow-room-change"), [[alice.id]]);

            follow(bob, target, "FOLLOW");
            const [followers] = await target.next("user-follow-room-change");
            assert.deepEqual(sorted(followers), idsOf(alice, bob));

            follow(alice, target, "UNFOLLOW");
            assert.deepEqual(await target.next("user-follow-room-change"), [[bob.id]]);

            follow(bob, target, "UNFOLLOW");
            assert.deepEqual(await target.next("user-follow-room-change"), [[]]);
        });

        it("sends broadcast-unfollow only when the last follower disconnects", async () => {
            const [target, alice, bob] = await server.connectToRoom(ROOM, 3);
            for (const follower of [alice, bob]) {
                follow(follower, target, "FOLLOW");
                await target.next("user-follow-room-change");
            }

            alice.socket.disconnect();
            await target.next("room-user-change"); // the server has noticed the disconnect
            await target.sync();
            assert.deepEqual(target.unconsumed(), []);

            bob.socket.disconnect();
            await target.next("broadcast-unfollow");
        });
    });

    describe("disconnect", () => {
        it("sends the remaining users to the room", async () => {
            const [alice, bob, carol] = await server.connectToRoom(ROOM, 3);

            carol.socket.disconnect();

            for (const client of [alice, bob]) {
                const [users] = await client.next("room-user-change");
                assert.deepEqual(sorted(users), idsOf(alice, bob));
            }
        });
    });

    describe("error handling", () => {
        for (const [name, payload] of [
            ["missing", undefined],
            ["null", null],
            ["incomplete", {action: "FOLLOW"}],
        ] as const) {
            it(`survives a user-follow with ${name} payload`, async () => {
                const logError = mock.method(logger, "error", () => logger);
                const client = await server.connect();

                client.emit("user-follow", payload);
                await client.sync();

                assert.equal(logError.mock.callCount(), 1);
                await server.connect();
            });
        }
    });
});
