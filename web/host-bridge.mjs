import { createConnection, createServer } from "node:net";
import { chmod, readFile, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== "ESRCH";
  }
}

export async function stopLegacyGateway(directory) {
  if (!directory) return;
  const gatewayPath = join(directory, "native-gateway.json");
  let gateway;
  try {
    gateway = JSON.parse(await readFile(gatewayPath, "utf8"));
  } catch (error) {
    if (error?.code !== "ENOENT") {
      await unlink(gatewayPath).catch(() => {});
    }
    return;
  }
  const pid = gateway?.pid;
  if (Number.isInteger(pid) && pid > 0 && pid !== process.pid && isPidAlive(pid)) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {}
    const deadline = Date.now() + 1500;
    while (Date.now() < deadline && isPidAlive(pid)) {
      await sleep(50);
    }
  }
  await unlink(gatewayPath).catch((error) => {
    if (error?.code !== "ENOENT") throw error;
  });
}

export function sendTerminalEnter(record) {
  if (!record?.terminalSocket) {
    return Promise.reject(new Error("Missing Host terminalSocket"));
  }
  return new Promise((resolve, reject) => {
    const socket = createConnection(record.terminalSocket);
    let buffer = "";
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolve();
    };
    const timer = setTimeout(() => {
      finish(new Error("Timed out sending terminal Enter to Host"));
    }, 5000);
    socket.on("error", finish);
    socket.on("close", () => {
      if (!settled) finish(new Error("Host terminal disconnected before snapshot"));
    });
    socket.on("connect", () => {
      socket.write(
        JSON.stringify({
          type: "attach",
          observer: true,
          instance: record.instance,
        }) + "\n",
      );
    });
    socket.on("data", (chunk) => {
      buffer += chunk.toString();
      let end;
      while ((end = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        let event;
        try {
          event = JSON.parse(line);
        } catch {
          continue;
        }
        if (event?.type === "terminal_snapshot") {
          settled = true;
          clearTimeout(timer);
          socket.end(
            JSON.stringify({
              type: "input",
              data: "\r",
              instance: record.instance,
            }) + "\n",
            () => resolve(),
          );
          return;
        }
      }
    });
  });
}

export function createHostBridgePool({ stateRoot } = {}) {
  const bridges = new Map();
  const inFlight = new Map();

  async function disposeEntry(entry) {
    if (!entry || entry.disposed) return;
    entry.disposed = true;
    if (bridges.get(entry.record.id) === entry) {
      bridges.delete(entry.record.id);
    }
    for (const waiter of entry.connectWaiters) {
      clearTimeout(waiter.timer);
      waiter.resolve(false);
    }
    entry.connectWaiters.clear();
    for (const waiter of entry.pending.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error("Native bridge closed"));
    }
    entry.pending.clear();
    entry.listeners.clear();
    if (entry.socket && !entry.socket.destroyed) {
      entry.socket.destroy();
    }
    entry.socket = null;
    if (entry.server) {
      await new Promise((resolve) => entry.server.close(() => resolve()));
    }
    if (entry.record.bridgeSocket && !bridges.has(entry.record.id)) {
      await unlink(entry.record.bridgeSocket).catch((error) => {
        if (error?.code !== "ENOENT") throw error;
      });
    }
  }

  async function dispose(id) {
    const entry = bridges.get(id);
    if (entry) await disposeEntry(entry);
  }

  async function createEntry(record) {
    if (!record?.bridgeSocket) {
      throw new Error("Host access record is missing bridgeSocket");
    }
    await stopLegacyGateway(record.directory);
    await unlink(record.bridgeSocket).catch((error) => {
      if (error?.code !== "ENOENT") throw error;
    });

    const entry = {
      record,
      socket: null,
      server: null,
      state: { ready: false, cwd: record.cwd },
      createdAt: Date.now(),
      disposed: false,
      pending: new Map(),
      listeners: new Set(),
      connectWaiters: new Set(),
    };

    const emit = (event) => {
      for (const listener of entry.listeners) {
        try {
          listener(event);
        } catch {}
      }
    };

    const server = createServer((socket) => {
      if (entry.disposed) {
        socket.destroy();
        return;
      }
      if (entry.socket && entry.socket !== socket && !entry.socket.destroyed) {
        entry.socket.destroy();
      }
      entry.socket = socket;
      for (const waiter of entry.connectWaiters) {
        clearTimeout(waiter.timer);
        waiter.resolve(true);
      }
      entry.connectWaiters.clear();

      let buffer = "";
      socket.on("error", () => {});
      socket.on("data", (chunk) => {
        buffer += chunk.toString();
        let end;
        while ((end = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, end);
          buffer = buffer.slice(end + 1);
          let event;
          try {
            event = JSON.parse(line);
          } catch {
            continue;
          }
          if (event?.type === "response") {
            const waiter = entry.pending.get(event.id);
            if (waiter?.socket === socket) {
              entry.pending.delete(event.id);
              clearTimeout(waiter.timer);
              if (event.error) waiter.reject(new Error(event.error));
              else waiter.resolve(event.result);
            }
          } else if (entry.socket !== socket || event?.type === "show_link") {
            // Links are rendered by the Web Hub CLI / slash command directly.
          } else {
            if (event?.type === "state" && event.state) {
              entry.state = event.state;
            }
            emit(event);
          }
        }
      });

      socket.on("close", () => {
        for (const [id, waiter] of entry.pending) {
          if (waiter.socket !== socket) continue;
          entry.pending.delete(id);
          clearTimeout(waiter.timer);
          waiter.reject(new Error("Native bridge disconnected"));
        }
        if (entry.socket !== socket) return;
        entry.socket = null;
        entry.state = { ...entry.state, ready: false };
        emit({ type: "state", state: entry.state });
        if (!entry.disposed && !isPidAlive(entry.record.pid)) {
          void dispose(entry.record.id).catch(() => {});
        }
      });
    });

    entry.server = server;
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(record.bridgeSocket, resolve);
    });
    await chmod(record.bridgeSocket, 0o600);

    entry.waitConnected = (timeoutMs = 1800) => {
      if (entry.disposed) return Promise.resolve(false);
      if (entry.socket && !entry.socket.destroyed) return Promise.resolve(true);
      return new Promise((resolve) => {
        const waiter = {
          resolve,
          timer: setTimeout(() => {
            entry.connectWaiters.delete(waiter);
            resolve(Boolean(entry.socket && !entry.socket.destroyed));
          }, timeoutMs),
        };
        entry.connectWaiters.add(waiter);
      });
    };

    entry.command = async ({ id, sessionId, method, params = {} } = {}) => {
      if (!entry.socket || entry.socket.destroyed) {
        if (Date.now() - entry.createdAt < 3000) {
          await entry.waitConnected(1800);
        }
      }
      if (!entry.socket || entry.socket.destroyed) {
        if (method === "state") return entry.state;
        throw new Error("Native bridge is reconnecting");
      }
      // Retries share a delivery receipt at the Host, but each caller needs
      // its own socket response even when the two HTTP requests overlap.
      const deliveryId = ["prompt", "actor.send"].includes(method) ? id : undefined;
      const commandId = deliveryId ? randomUUID() : id || randomUUID();
      const socket = entry.socket;
      const result = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          entry.pending.delete(commandId);
          reject(new Error("Native bridge command timed out"));
        }, 35_000);
        entry.pending.set(commandId, { socket, resolve, reject, timer });
        socket.write(
          JSON.stringify({
            type: "command",
            id: commandId,
            deliveryId,
            sessionId,
            method,
            params,
          }) + "\n",
          (error) => {
            if (error) {
              entry.pending.delete(commandId);
              clearTimeout(timer);
              reject(new Error("Native bridge disconnected"));
            }
          },
        );
      });
      if (result?.terminalEnter) {
        await sendTerminalEnter(entry.record);
      }
      return result;
    };

    entry.getState = () => entry.command({ method: "state" });

    entry.subscribe = (listener) => {
      entry.listeners.add(listener);
      return () => {
        entry.listeners.delete(listener);
      };
    };

    entry.openTerminalSession = () => {
      const targetRecord = entry.record;
      const socket = createConnection(targetRecord.terminalSocket);
      const eventListeners = new Set();
      const closeListeners = new Set();
      let buffer = "";
      let closed = false;

      const close = () => {
        if (closed) return;
        closed = true;
        socket.destroy();
      };

      socket.on("error", () => {});
      socket.on("close", () => {
        closed = true;
        for (const fn of closeListeners) {
          try {
            fn();
          } catch {}
        }
      });
      socket.on("connect", () => {
        socket.write(
          JSON.stringify({
            type: "attach",
            observer: true,
            instance: targetRecord.instance,
          }) + "\n",
        );
      });
      socket.on("data", (chunk) => {
        buffer += chunk.toString();
        let end;
        while ((end = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, end);
          buffer = buffer.slice(end + 1);
          let event;
          try {
            event = JSON.parse(line);
          } catch {
            continue;
          }
          for (const fn of eventListeners) {
            try {
              fn(event);
            } catch {}
          }
        }
      });

      return {
        sendInput(data) {
          if (closed || socket.destroyed) return;
          socket.write(
            JSON.stringify({
              type: "input",
              data,
              instance: targetRecord.instance,
            }) + "\n",
          );
        },
        onEvent(fn) {
          eventListeners.add(fn);
          return () => eventListeners.delete(fn);
        },
        onClose(fn) {
          closeListeners.add(fn);
          return () => closeListeners.delete(fn);
        },
        close,
      };
    };

    bridges.set(record.id, entry);
    return entry;
  }

  async function ensure(record) {
    if (!record?.id) throw new Error("Missing project id");
    if (inFlight.has(record.id)) {
      return await inFlight.get(record.id);
    }
    const task = (async () => {
      const existing = bridges.get(record.id);
      if (existing && !existing.disposed) {
        if (
          existing.record.pid === record.pid &&
          existing.record.instance === record.instance
        ) {
          return existing;
        }
        if (existing.record.bridgeSocket === record.bridgeSocket) {
          if (existing.socket && !existing.socket.destroyed) {
            existing.socket.destroy();
          }
          existing.socket = null;
          for (const waiter of existing.pending.values()) {
            clearTimeout(waiter.timer);
            waiter.reject(new Error("Native bridge disconnected"));
          }
          existing.pending.clear();
          existing.record = record;
          existing.state = { ready: false, cwd: record.cwd };
          existing.createdAt = Date.now();
          return existing;
        }
        await disposeEntry(existing);
      }
      return await createEntry(record);
    })();
    inFlight.set(record.id, task);
    try {
      return await task;
    } finally {
      inFlight.delete(record.id);
    }
  }

  async function prune(liveIds) {
    const removals = [];
    for (const [id, entry] of bridges) {
      if (!liveIds.has(id)) {
        removals.push(disposeEntry(entry));
      }
    }
    await Promise.all(removals);
  }

  async function closeAll() {
    await Promise.all([...bridges.values()].map((entry) => disposeEntry(entry)));
  }

  return {
    stateRoot,
    statuses(projectStatus) { return Array.from(bridges, ([id, entry]) => [id, projectStatus(entry.state)]); },
    ensure,
    get(id) {
      return bridges.get(id) || null;
    },
    dispose,
    prune,
    closeAll,
  };
}
