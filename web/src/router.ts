import { createSignal } from "solid-js";

/** Screens of the browser console; each has a stable hash so it can be linked and restored. */
export type Screen = "chat" | "space" | "library" | "usage" | "automation" | "agents" | "research" | "settings";
export interface Route { screen: Screen; params: string[] }

const screens: Screen[] = ["chat", "space", "library", "usage", "automation", "agents", "research", "settings"];
/** Older links: the Tools screen became the Library, and its usage tabs moved to Usage. */
const legacy: Record<string, string[]> = { tools: ["library"], "tools/usage": ["usage"], "tools/harness": ["usage", "health"], "tools/library": ["library", "documents"] };

export function parseRoute(hash: string): Route {
  let parts = hash.replace(/^#\/?/, "").split("/").filter(Boolean).map((part) => { try { return decodeURIComponent(part); } catch { return part; } });
  const old = legacy[parts.slice(0, 2).join("/")] ?? (parts[0] === "tools" ? legacy.tools : undefined);
  if (old) parts = [...old, ...parts.slice(legacy[parts.slice(0, 2).join("/")] ? 2 : 1)];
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
