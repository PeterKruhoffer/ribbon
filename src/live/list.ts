import { Option, Schema } from "effect";
import { ListView, unreadableAnswer } from "../shared/wishlist.ts";
import { readError } from "../ui/kit.tsx";
import { connectLive, type LiveClient } from "./client.ts";
import { entityTopic } from "./protocol.ts";

// One list as this browser sees it, kept up to date by its WebSocket. It lives
// outside React, and the list page reads it with useSyncExternalStore: open
// loads the list and starts live updates, and the function it returns stops
// them.

type State = {
  list: ListView | "missing" | "deleted" | undefined;
  error: string | undefined;
  // How many claim events have arrived.
  events: number;
};

type GetToken = () => Promise<string | null>;

const decodeListView = Schema.decodeUnknownOption(ListView);

export function guestToken() {
  let token = localStorage.getItem("ribbon-guest");
  if (!token) {
    token = crypto.randomUUID();
    localStorage.setItem("ribbon-guest", token);
  }
  return token;
}

export async function authHeaders(getToken: GetToken): Promise<Record<string, string>> {
  const token = await getToken();
  return token ? { authorization: `Bearer ${token}` } : {};
}

export function createLiveList() {
  let state: State = { list: undefined, error: undefined, events: 0 };
  let opened: { listId: string; getToken: GetToken; onChange: () => void } | undefined;
  let socket: LiveClient | undefined;
  let connectedTo: string | undefined;

  const set = (change: Partial<State>) => {
    state = { ...state, ...change };
    connect();
    opened?.onChange();
  };

  const load = async () => {
    const current = opened;
    if (!current) return;
    // The guest token makes the answer count this browser's own claims.
    const response = await fetch(`/api/lists/${current.listId}`, {
      headers: { ...(await authHeaders(current.getToken)), "x-ribbon-guest": guestToken() },
    });
    const error = response.ok || response.status === 404 ? undefined : await readError(response);
    const view = response.ok ? decodeListView(await response.json()) : Option.none();
    // Someone signed in or out meanwhile, so this answer is for the wrong role.
    if (opened !== current) return;
    if (response.status === 404) set({ list: "missing" });
    else if (error !== undefined) set({ error });
    else if (Option.isSome(view)) set({ list: view.value });
    else set({ error: unreadableAnswer });
  };

  // Keeps one socket for the role and items on screen, and none without a list.
  const connect = () => {
    const list = typeof state.list === "object" ? state.list : undefined;
    const next =
      opened && list && list.items.length > 0
        ? [list.role, ...list.items.map((item) => item.id)].join(",")
        : undefined;
    if (next === connectedTo) return;
    socket?.close();
    socket = undefined;
    connectedTo = next;
    if (!next || !opened || !list) return;
    const { listId, getToken } = opened;
    const protocol = location.protocol === "https:" ? "wss:" : "ws:";
    // Session tokens last a minute, so each reconnect asks Clerk for a fresh one.
    const url = async () => {
      const token = await getToken();
      const query = token ? `?token=${encodeURIComponent(token)}` : "";
      return `${protocol}//${location.host}/api/lists/${listId}/live${query}`;
    };
    socket = connectLive(url, { onReconnect: () => void load() });
    // The owner's edits arrive on the list's topic; claims on each item's.
    void socket.subscribe({
      id: "list",
      topic: entityTopic("List", listId),
      onEvent: () => void load(),
    });
    for (const { id } of list.items) {
      void socket.subscribe({
        id,
        topic: entityTopic("Item", id),
        onEvent: () => {
          set({ events: state.events + 1 });
          void load();
        },
      });
    }
  };

  return {
    get: () => state,
    set,
    load,
    open(listId: string, getToken: GetToken, onChange: () => void) {
      opened = { listId, getToken, onChange };
      connect();
      void load();
      return () => {
        opened = undefined;
        connect();
      };
    },
  };
}
