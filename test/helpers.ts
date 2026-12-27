import {createServer as createHttpServer} from "node:http";
import type {AddressInfo} from "node:net";
import {io as connectClient, type Socket} from "socket.io-client";
import {createServer} from "../src/server";

const EVENT_TIMEOUT_MS = 2000;

type Waiter = {
    event: string;
    resolve: (args: any[]) => void;
};

/** Client that records every event, so nothing gets lost between two awaits. */
export class TestClient {
    private readonly pending: { event: string; args: any[] }[] = [];
    private readonly waiters: Waiter[] = [];

    constructor(readonly socket: Socket) {
        socket.onAny((event: string, ...args: any[]) => {
            const index = this.waiters.findIndex((waiter) => waiter.event === event);
            if (index >= 0) {
                this.waiters.splice(index, 1)[0].resolve(args);
            } else {
                this.pending.push({event, args});
            }
        });
    }

    get id(): string {
        return this.socket.id!;
    }

    emit(event: string, ...args: any[]): void {
        this.socket.emit(event, ...args);
    }

    /** Returns the arguments of the oldest event of that name which was not consumed yet. */
    next(event: string): Promise<any[]> {
        const index = this.pending.findIndex((received) => received.event === event);
        if (index >= 0) {
            return Promise.resolve(this.pending.splice(index, 1)[0].args);
        }

        return new Promise((resolve, reject) => {
            const waiter: Waiter = {
                event,
                resolve: (args) => {
                    clearTimeout(timer);
                    resolve(args);
                },
            };
            const timer = setTimeout(() => {
                this.waiters.splice(this.waiters.indexOf(waiter), 1);
                reject(new Error(`Event "${event}" was not received within ${EVENT_TIMEOUT_MS} ms`));
            }, EVENT_TIMEOUT_MS);
            this.waiters.push(waiter);
        });
    }

    /** Names of all received events which were not consumed by next(). */
    unconsumed(): string[] {
        return this.pending.map(({event}) => event);
    }

    /**
     * Does a round trip to the server. Messages of one connection keep their order, so everything the server
     * sent to this client before has arrived afterwards. This allows checking for missing events without sleeping.
     */
    async sync(): Promise<void> {
        await this.joinEmptyRoom(`sync-${this.id}-${Math.random()}`);
    }

    async joinEmptyRoom(roomID: string): Promise<void> {
        this.emit("join-room", roomID);
        await this.next("first-in-room");
        await this.next("room-user-change");
    }
}

export async function startTestServer() {
    const httpServer = createHttpServer();
    const io = createServer();
    io.attach(httpServer);
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));

    const {port} = httpServer.address() as AddressInfo;
    const clients: TestClient[] = [];

    return {
        /** Connects a client without consuming its "init-room" event. */
        async connectRaw(): Promise<TestClient> {
            const socket = connectClient(`http://127.0.0.1:${port}`, {
                autoConnect: false,
                forceNew: true,
                reconnection: false,
                transports: ["websocket"],
            });
            const client = new TestClient(socket);
            clients.push(client);

            await new Promise<void>((resolve, reject) => {
                socket.once("connect", resolve);
                socket.once("connect_error", reject);
                socket.connect();
            });

            return client;
        },

        async connect(): Promise<TestClient> {
            const client = await this.connectRaw();
            await client.next("init-room");
            return client;
        },

        /** Connects clients which are all in the given room and have no unconsumed events. */
        async connectToRoom(roomID: string, count: number): Promise<TestClient[]> {
            const members: TestClient[] = [];
            for (let i = 0; i < count; i++) {
                const client = await this.connect();
                if (i === 0) {
                    await client.joinEmptyRoom(roomID);
                } else {
                    client.emit("join-room", roomID);
                    await client.next("room-user-change");
                    for (const member of members) {
                        await member.next("new-user");
                        await member.next("room-user-change");
                    }
                }
                members.push(client);
            }
            return members;
        },

        async stop(): Promise<void> {
            clients.forEach((client) => client.socket.disconnect());
            await io.close();
        },
    };
}

export type TestServer = Awaited<ReturnType<typeof startTestServer>>;
