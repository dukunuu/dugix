import { createSignal } from "solid-js";

/** Screens of the browser console; each has a stable hash so it can be linked and restored. */
export type Screen = "chat" | "space" | "tools" | "automation" | "agents" | "research" | "settings";
export interface Route { screen: Screen; params: string[] }

const screens: Screen[] = ["chat", "space", "tools", "automation", "agents", "research", "settings"];

export function parseRoute(hash: string): Route {
  const parts = hash.replace(/^#\/?/, "").split("/").filter(Boolean).map((part) => { try { return decodeURIComponent(part); } catch { return part; } });
  const screen = screens.find((value) => value === parts[0]) ?? "chat";
  return { screen, params: screen === parts[0] ? parts.slice(1) : [] };
}

export function routeHash(screen: Screen, ...params: (string | undefined)[]): string {
  return `#/${[screen, ...params.filter((value): value is string => Boolean(value))].map(encodeURIComponent).join("/")}`;
}

export function createRouter(canLeave: () => boolean) {
  const [route, setRoute] = createSignal<Route>(parseRoute(window.location.hash));
  let current = window.location.hash;
  const onHash = () => {
    if (window.location.hash === current) return;
    if (!canLeave()) { history.replaceState(null, "", current || "#/chat"); return; }
    current = window.location.hash;
    setRoute(parseRoute(current));
  };
  window.addEventListener("hashchange", onHash);
  return {
    route,
    /** Returns false when an unsaved editor refused to be left. */
    go(screen: Screen, ...params: (string | undefined)[]) {
      const hash = routeHash(screen, ...params);
      if (hash === current) return true;
      if (!canLeave()) return false;
      current = hash;
      history.pushState(null, "", hash);
      setRoute(parseRoute(hash));
      return true;
    },
    dispose() { window.removeEventListener("hashchange", onHash); },
  };
}

export type Router = ReturnType<typeof createRouter>;
